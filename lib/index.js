/** dsh-local-resource-console — 本地资源自动调度控制台（dsh 插件入口）。
 *
 * 会话初始化：按 config.declaredCapabilities 探测应用位置并登记（registry.json）；
 * 新会话（agent/created）注入已登记能力摘要；之后由会话侧 AI 按任务依赖调用 lrc_* 工具：
 *   识别依赖 → lrc_plan_workflow → lrc_acquire（冲突时挂起会话并保留进度）→ 执行 → lrc_update_workflow → lrc_release
 * 占用方释放租约时，插件把资源授予等待者并通过 agent.steer()/followup() 注入恢复消息唤醒会话。
 */
import { readFileSync } from 'node:fs'
import { ResourceConsole } from './engine.js'
import { buildTools } from './tools.js'
import { startDashboard, openInBrowser } from './dashboard.js'

export const name = 'local-resource-console'
// Cordis 要求：访问 ctx.<service> 必须先在 inject 中声明（否则报 "cannot get property ... without inject"）
export const inject = ['tools', 'agents', 'systemPrompt']

let msgSeq = 0
function makeUserMessage(text) {
  msgSeq += 1
  return {
    id: `lrc-${Date.now().toString(36)}-${msgSeq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function capabilityLines(console_) {
  const caps = console_.capabilityList()
  if (caps.length === 0) return '当前尚未声明/登记任何本地能力（可由用户声明：lrc_declare_capabilities，或写入插件配置 declaredCapabilities）。'
  return caps.map((c) => {
    const st = c.healthy ? '运行中' : c.found ? '已找到未运行' : '未探测到'
    return `- ${c.id}「${c.label}」：${st}${c.appPath ? `，位置 ${c.appPath}` : ''}${c.port ? `，端口 ${c.port}` : ''}`
  }).join('\n')
}

function policyText(console_) {
  return [
    '【本地资源自动调度控制台 · lrc】',
    '定位：本机性能/资源有限时的妥协与协调层——把需要本地资源的步骤串行化、让位、暂停/恢复，保障用户制定的任务稳定运行并达成目标。**不限定具体软件、能力或任务类型**（以“已登记能力”为准；能力 id 可任意自定义）。当任务需要占用本地资源、或需要在多个本地能力之间切换/让位时，必须通过 lrc_* 工具协调：禁止绕过调度台自行启动/停止这些能力或手写启停脚本。',
    '1. 不做固定流程：按用户需求与已登记能力，用 lrc_plan_workflow { goal, steps: [{ title, capability, phase, runCommand?, runCwd?, runEnv?, resumeCommand?, dependsOn? }] } 动态编排（插件不提供固定模板）。必须先给至少一个 phase:"smoke" 的**最小量测试**步骤（最小参数/最小样本/单步），其余正式步骤用 phase:"main"（默认）。smoke 步骤 lrc_update_workflow done 之前，main 步骤会被闸门拒绝（smoke_required）；根据返回的 boundaries 调整 steps 可再次调用重新编排。',
    '1.1 **会话隔离**：工作流与任务按会话 id 相互独立——`lrc_plan_workflow` 创建的工作流只属于当前会话；`lrc_status` 只返回当前会话的编排/任务/挂起（其它会话仅显示占用概况）；`lrc_update_workflow` / `lrc_delegate` / `lrc_acquire(workflowId)` / `lrc_pause_task` / `lrc_resume_task` / `lrc_resume_session` 只认当前会话自己的对象，跨会话操作会返回 `wrong_session`。不要尝试查看、修改、暂停或恢复其它会话的任务；当前会话需要做什么就自己用 `lrc_plan_workflow` 编排。资源租约是全局互斥的（同组严格串行），但只能释放本会话持有的租约。',
    '2. 每步开始前 lrc_acquire { capability, workflowId, stepId }：granted 才执行；若返回 suspended 说明本会话已挂起并保存进度，本回合正常结束即可，资源释放后会自动注入恢复消息（也可 lrc_resume_session 手动恢复）。',
    '3. 步骤完成/失败后 lrc_update_workflow 标记（done / failed / skipped / pending=重试）；切换能力或结束前 lrc_release。',
    '4. 能力未声明或未探测到（boundary）时如实向用户说明边界，不要绕过调度台直接启动/占用资源。',
    '5. lrc_acquire 返回 blocked_by_running 表示同组其它已声明能力此刻仍在真实运行（可能有守护进程/自动重启机制在进程被杀后又把它拉起）：必须先真正停掉它（含守护进程）并确认端口/进程释放后再重试；不要并行。',
    '6. lrc_acquire 返回 insufficient_resources 表示可用内存/显存低于该能力声明的要求（requiredFreeRamMb / requiredFreeVramMb，默认 0 不拦，由用户按机器与任务配置）：先释放占用再重试，不要硬跑（可能在加载阶段就 OOM）。',
    '7. 如果当前会话本身依赖某个本地能力（例如某本地模型/推理服务承载本会话的模型），停止它可能立刻让本会话断线/请求失败：不要在会话里自行停它；需要它让位给其它任务时，优先用 lrc_delegate 把步骤委托给插件后台执行。',
    '7.1 **无论什么理由**（释放显存/内存、页面文件不足 / os error 1455、排查故障、验证脚本、加速加载等），都绝不在会话里手工执行 stopCommand/startCommand、stop_*.ps1 / start_*.ps1 之类的启停脚本、或任何会停止/重启本会话依赖服务的命令（包括通过 bash / ops_bash 起后台脚本）——那会立刻让本会话模型请求 ECONNREFUSED、本轮失败。需要该服务让位（例如大内存任务加载报 os error 1455 页面文件太小，或显存/内存不足）时：改用 lrc_delegate 把该步骤委托给插件，由插件等 Agent 空闲后停让位能力、跑完再自动重启；或告知用户等待/调整。验证只能静态做：lrc_validate_commands（查程序/文件是否存在）+ lrc_delegate { dryRun: true }（预演将执行的命令与审计，不执行任何东西）。真正的停/启只在 lrc_delegate 等待安全时机后由插件在后台执行。若已误停，立刻用该能力声明的 startCommand 恢复正常后再继续，不要在服务未恢复时继续调用工具。',
    '7.2 stopCommand/startCommand/runCommand/runEnv/所需资源阈值等写在 profile 的 cordis.patch.yml declaredCapabilities（或按会话用 lrc_declare_capabilities 声明）；写好后先 lrc_validate_commands，再 lrc_delegate { dryRun: true } 预演，确认无 ⚠ 再正式委托。',
    '7.3 需要切换本地资源占用（停/启某能力以腾显存或内存、或运行占用 GPU 的步骤）时，**只能**用 lrc_plan_workflow 编排 + lrc_delegate 委托：插件会等所有 Agent 空闲后停让位能力 → 跑步骤 runCommand → 重启被停能力。**禁止**在 ops_bash / 自写脚本 / 后台任务里直接调用各能力自带的控制台/切换脚本、HTTP 卸载端点、启停脚本等手工改变资源状态（即使脚本里附带“跑完切回模型”）——会话进行中卸载/重启本会话模型会让下一步模型请求失败（ECONNREFUSED，或带图请求 400 读图组件未运行），也会与其它能力互相抢资源。需要跑图/采样/训练等占用资源的脚本时，把脚本本身作为对应能力步骤的 runCommand 交给 lrc_delegate（由插件停/启本地模型、等 Agent 空闲后再跑）；不要把“先卸载模型再跑、跑完重启模型”的切换逻辑写进自写脚本里。',
    '8. lrc_delegate { workflowId } ：本轮回复结束、**所有在线会话 Agent** 都回到 idle 并静默约 1.5 秒后（插件用 agent/status 全局判定，确认没有在途模型请求，也避免子智能体结束通知触发的父会话新一轮被停模型打断）才停让位能力——插件在后台自动完成「停让位能力（stopCommand）→ 授予租约 → 运行步骤 runCommand → 释放 → 重启被停能力（startCommand）→ 注入恢复消息唤醒根会话」。调用后请直接结束本轮、不要再调工具或发新消息（会让 Agent 保持 running，委托只能等到空闲/超时才开始）。调用 lrc_* 不需要传 sessionId，也绝不要传 "current" 之类的占位值（插件会用宿主会话 id）。完成后默认按结果处理：**成功**结束会自动唤醒会话（收到「委托任务已结束 · succeeded」通知）——若用户此前已明确授权自动推进/跑完整流程，核对后用 lrc_update_workflow 把该步骤标 done 并继续下一步；若用户未授权后续或要求先审核/等待，只汇报结果并等用户指示。**失败**结束默认也会唤醒会话（1.10.8 起；收到「委托任务已结束 · failed」通知，含退出码、失败原因/失败类型/建议与日志路径）——先按根因定位：若属命令/路径/环境等可明确修复的问题且用户此前已明确要求跑通该流程，修复后把该步骤 lrc_update_workflow 标 pending 再 lrc_delegate 重试一次（同一失败不要反复自动重试）；根因不明、已重试过或用户要求先审核/等待时，只汇报原因/已做的修复与建议并等待指示。可配置 delegate.wakeOnFinish 取 “always”（默认，成功/失败都唤醒）| “success”（仅成功唤醒，失败静默）| “never”（全部静默）；injectOnFinish:true 只注入不唤醒。用户下次发来新消息时，若本会话之前有任务在运行或不确定结果，先调用 lrc_status 查看并向用户汇报。所有通知都只是结果汇报、不是用户指令。租约已随任务结束自动释放。耗时任务在能力声明或 delegate 配置里配足够大的 runTimeoutSec（默认 28800 秒 = 8h；0 = 不超时），避免被超时终止。',
    '9. 长任务运行期间，用户想中途查看效果或使用其它占用资源的程序（需要腾出资源）时：调用 lrc_pause_task（或让用户在状态面板点「暂停任务」）——插件会记录进度与最新检查点、结束任务进程并释放资源（不会重启被停的让位能力）；用户用完后调用 lrc_resume_task（或让用户点面板「恢复任务」）——插件会先自动清理同组占用资源的能力、校验资源，再从最近检查点续跑。检查点支持内置适配器（自动识别常见训练框架参数）和自定义 resumeCommand 模板；都没有的任务恢复会从头重跑该步骤。规划长任务时，若所用程序支持周期性保存/断点续跑，请把对应参数写入 runCommand 或配置 resumeCommand。',
    '10. 所有会启动/推进/重试任务的调用（lrc_plan_workflow、lrc_acquire、lrc_delegate、lrc_resume_task、lrc_update_workflow 标 pending 重试、重新编排）都必须基于用户当前明确的指令：用户已明确说“开始/跑完/自动继续”时可沿已编排的步骤继续推进；用户只是询问/让先审核/等待/停手时必须停手等待，不得擅自启动新步骤或复位重试失败步骤。失败恢复/重试需用户明确确认；例外：用户此前已明确要求跑通该流程时，首次失败可按规则 8 在修复明确根因后自动重试一次，仍失败须等待指示。任务结束通知只是结果汇报触发点，不是用户新许可。',
    '已登记能力：',
    capabilityLines(console_),
    console_.dashboard?.url ? `状态面板（可随时在浏览器打开看任务是否在正常运行；除暂停/恢复外只读）：${console_.dashboard.url}` : null,
  ].filter(Boolean).join('\n')
}

function injectionText(console_) {
  const lines = [
    '【本地资源调度台已就绪】',
    capabilityLines(console_),
    '需要占用本地资源（显存/内存/独占应用等）的任务：先调用 lrc_plan_workflow 动态编排步骤，再按步骤 lrc_acquire / lrc_delegate；冲突时本会话会被挂起并在资源释放后自动恢复。',
  ]
  const dashUrl = console_?.dashboard?.url
  if (dashUrl) lines.push(`状态面板（可随时在浏览器打开，看任务是否在正常运行）：${dashUrl}`)
  return lines.join('\n')
}

function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? ''
  } catch { return '' }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const log = (m) => { try { logger.info?.call(logger, 'local-resource-console: ' + m) } catch {} }
  const warn = (m) => { try { (logger.warn ?? logger.info)?.call(logger, 'local-resource-console: ' + m) } catch {} }

  const PLACEHOLDER_SIDS = new Set(['current', 'unknown', 'session', 'default', 'me', ''])
  // 1.8.3：跟踪所有在线 Agent 的实时状态与会话父子关系。
  // 事故：子智能体在 turn/end 委托任务后立刻结束，插件立刻停提供会话模型的能力；160ms 后 dsh 把“子智能体已完成”
  // 通知注入父会话并触发新一轮（模型请求 → ECONNREFUSED ×5 → 整轮失败）。因此停模型前必须等
  // “所有在线 Agent 空闲 + 安静窗口”，且任务结束唤醒要回到父会话而不是已结束的子智能体。
  const trackedAgents = new Map() // agentId -> 'idle' | 'running'
  const sessionInfo = new Map() // sessionId -> { parentSession, origin, delegationDepth }
  const recordSessionHeader = (obj) => {
    try {
      const h = obj?.session?.header ?? obj?.header ?? null
      if (!h || !h.id) return
      const info = {
        parentSession: h.parentSession ? String(h.parentSession) : null,
        origin: h.origin ?? null,
        delegationDepth: h.delegationDepth ?? null,
      }
      sessionInfo.set(String(h.id), info)
      if (obj?.id && String(obj.id) !== String(h.id)) sessionInfo.set(String(obj.id), info)
    } catch { /* ignore */ }
  }
  const recordAgentObj = (agent) => {
    if (!agent || typeof agent !== 'object') return
    recordSessionHeader(agent)
    const id = String(agent.id ?? agent.session?.header?.id ?? '')
    if (id && (agent.status === 'idle' || agent.status === 'running')) trackedAgents.set(id, agent.status)
  }
  const liveAgents = () => {
    try {
      const svc = ctx.agents
      if (!svc) return []
      if (typeof svc.list === 'function') return svc.list().filter(Boolean)
      return []
    } catch { return [] }
  }
  const wake = async (sessionId, text) => {
    const agents = ctx.agents
    if (!agents || typeof agents.get !== 'function') return { woken: false, error: 'ctx.agents 不可用（无法注入恢复消息）' }
    let agent
    try { agent = agents.get(sessionId) } catch (e) { return { woken: false, error: String(e?.message ?? e) } }
    // 1.6.0：旧数据可能把会话记成占位符（current/unknown）；若恰好只有一个在线 Agent，就用它，避免唤醒丢失
    if (!agent && PLACEHOLDER_SIDS.has(String(sessionId ?? ''))) {
      const live = liveAgents()
      if (live.length === 1) agent = live[0]
    }
    if (!agent) return { woken: false, error: `会话 ${sessionId} 的 Agent 不在线（可能已关闭；重开后调用 lrc_resume_session）` }
    const message = makeUserMessage(text)
    const errors = []
    for (const fn of ['steer', 'followup']) {
      if (typeof agent[fn] !== 'function') continue
      try {
        agent[fn](message)
        return { woken: true, via: fn }
      } catch (e) {
        errors.push(`${fn}: ${e?.message ?? e}`)
      }
    }
    return { woken: false, error: errors.join('; ') || 'agent 不支持 steer/followup' }
  }

  /** 1.10.1：非唤醒式通知——只把消息追加进会话上下文（agent.inject），不主动开启新一轮模型请求。
   *  用于委托任务结束通知：避免用户没要求时 AI 被自动触发去重试/继续编排。 */
  const notify = async (sessionId, text) => {
    const agents = ctx.agents
    if (!agents || typeof agents.get !== 'function') return { delivered: false, woken: false, error: 'ctx.agents 不可用（无法投递通知）' }
    let agent
    try { agent = agents.get(sessionId) } catch (e) { return { delivered: false, woken: false, error: String(e?.message ?? e) } }
    if (!agent && PLACEHOLDER_SIDS.has(String(sessionId ?? ''))) {
      const live = liveAgents()
      if (live.length === 1) agent = live[0]
    }
    if (!agent) return { delivered: false, woken: false, error: `会话 ${sessionId} 的 Agent 不在线（通知未投递；重开后可用 lrc_status 查看结果）` }
    if (typeof agent.inject !== 'function') {
      return { delivered: false, woken: false, error: '会话 Agent 不支持 inject（为避免自动触发新一轮模型请求，不退回 steer）' }
    }
    try {
      agent.inject(makeUserMessage(text))
      return { delivered: true, woken: false, via: 'inject' }
    } catch (e) {
      return { delivered: false, woken: false, error: String(e?.message ?? e) }
    }
  }

  const console_ = new ResourceConsole({ config, wake, notify, log })

  // 1.6.0：会话解析与 Agent 运行态（供工具解析 sessionId、供委托在“停模型”前等待 Agent 空闲）
  //  - resolveSessionId：显式 sessionId 必须真实在线才采用；否则用工具执行的 agent；再否则唯一在线 Agent；
  //    绝不把 "current"/"unknown" 这类占位符写进 workflow/job（否则 turn/end 对不上、唤醒找不到 Agent）。
  //  - agentStatus(sessionId)：'running' = 本会话还有模型请求/轮次在跑（此时不能停本地模型）；'idle' 才安全。
  console_.resolveSessionId = (candidate, exec) => {
    const cand = String(candidate ?? '').trim()
    const execId = String(exec?.agent?.id ?? exec?.sessionId ?? '').trim()
    const isLive = (id) => {
      if (!id) return false
      try { return typeof ctx.agents?.get === 'function' && Boolean(ctx.agents.get(id)) } catch { return false }
    }
    // 1) 工具执行时的 agent（宿主上下文，最可信）——1.10.0：会话隔离，调用方会话优先于任何显式参数
    if (execId && !PLACEHOLDER_SIDS.has(execId)) return execId
    // 2) 没有宿主上下文时才采用显式给出且真实在线的 sessionId（诊断/无上下文调用）
    if (cand && !PLACEHOLDER_SIDS.has(cand) && isLive(cand)) return cand
    if (execId && isLive(execId)) return execId
    // 3) 宿主只有一个在线 Agent → 用它（兼容 current 之类占位符）
    const live = liveAgents()
    if (live.length === 1 && live[0]?.id) return String(live[0].id)
    // 4) 显式非占位值保留；否则 unknown
    if (cand && !PLACEHOLDER_SIDS.has(cand)) return cand
    return 'unknown'
  }
  // 1.10.0：供引擎在占位符会话兜底时判断是否只有一个在线 Agent（多会话时不猜测归属，避免跨会话错绑）
  console_.liveAgentIds = () => liveAgents().map((a) => String(a?.id ?? '')).filter(Boolean)
  console_.agentStatus = (sessionId) => {
    try {
      const a = ctx.agents?.get?.(String(sessionId))
      if (!a) return null
      if (a.status === 'idle' || a.status === 'running') return a.status
      return 'unknown'
    } catch { return null }
  }
  /** 1.8.3：是否有任意在线 Agent 正在 running（有在途模型请求/轮次）——停本地模型前必须为 false。 */
  console_.anyAgentBusy = () => {
    const busy = []
    for (const [id, st] of [...trackedAgents.entries()]) {
      let live = null
      try { live = typeof ctx.agents?.get === 'function' ? ctx.agents.get(id) : null } catch { /* ignore */ }
      if (!live) { trackedAgents.delete(id); continue }
      const cur = live.status ?? st
      if (cur === 'running') busy.push(id)
      else if (cur === 'idle') trackedAgents.set(id, cur)
    }
    try {
      const svc = ctx.agents
      if (typeof svc?.list === 'function') {
        for (const a of svc.list() || []) {
          const id = String(a?.id ?? '')
          if (id && a?.status === 'running' && !busy.includes(id)) busy.push(id)
        }
      }
    } catch { /* ignore */ }
    return { busy: busy.length > 0, sessions: busy }
  }
  /** 1.8.3：子智能体会话向上追溯到用户可见的根会话（用于唤醒；子智能体结束后其 Agent 不在线）。 */
  console_.rootSessionOf = (sessionId) => {
    let cur = String(sessionId ?? '')
    const seen = new Set()
    for (let i = 0; i < 8; i++) {
      if (!cur || seen.has(cur)) break
      seen.add(cur)
      const info = sessionInfo.get(cur)
      const isSub = info && (info.origin === 'subagent' || Number(info.delegationDepth ?? 0) > 0)
      if (!isSub || !info?.parentSession) break
      cur = info.parentSession
    }
    return cur || String(sessionId ?? '')
  }
  console_.parentSessionOf = (sessionId) => sessionInfo.get(String(sessionId ?? ''))?.parentSession ?? null

  // 0) 状态面板：本地 HTTP 只读仪表盘（127.0.0.1:8790）
  //    dashboard.enabled: 'auto'（默认：仅当有活动任务时才启动并打开一次浏览器；空闲重启 dsh 不启动也不弹窗）
  //                     | true（总是启动） | false（禁用）
  //    dashboard.autoOpen: 默认 true（仅当面板启动时打开一次浏览器）；false 只起服务
  const dashCfg = (config && config.dashboard) || {}
  const dashMode = dashCfg.enabled === false ? 'off' : (dashCfg.enabled === true ? 'always' : 'auto')
  const dashAutoOpen = dashCfg.autoOpen !== false
  let dashPromise = null
  let browserOpened = false // 本进程是否已经为状态面板打开过浏览器
  let lastToolUseAt = 0 // 1.8.2：最近一次会话调用 lrc_* 工具的时间（判断"会话是否真的在用插件"）
  const markPluginUse = () => { lastToolUseAt = Date.now() }
  console_.browserOpens = 0 // 仅用于诊断/自测：本进程实际（或模拟）打开浏览器的次数
  const openBrowserNow = (url) => {
    if (!url) return false
    try {
      const ok = openInBrowser(url)
      if (ok) { browserOpened = true; console_.browserOpens += 1 }
      return ok
    } catch { return false }
  }
  const startDash = ({ open = dashAutoOpen } = {}) => {
    if (dashMode === 'off') return Promise.resolve(null)
    if (console_.dashboard) {
      if (open) openBrowserNow(console_.dashboard.url)
      return Promise.resolve(console_.dashboard)
    }
    if (!dashPromise) {
      const cfg2 = { ...config, dashboard: { ...dashCfg, enabled: true, autoOpen: Boolean(open) } }
      dashPromise = startDashboard({ console_, config: cfg2, dataDir: console_.dataDir, log, version: pluginVersion() })
        .then((d) => {
          if (d) {
            console_.dashboard = d
            // startDashboard 会在 autoOpen !== false 时延迟 ~0.5s 打开浏览器；这里登记一次
            if (open) { browserOpened = true; console_.browserOpens += 1 }
          }
          return d
        })
        .catch((e) => { warn(`状态面板启动失败：${e?.message ?? e}`); return null })
        .finally(() => { dashPromise = null })
    }
    return dashPromise
  }
  // 供 lrc_open_dashboard 工具按需调用（enabled=false 时明确拒绝）
  console_.openDashboard = async ({ open = true } = {}) => {
    if (dashMode === 'off') return { ok: false, error: '状态面板已禁用（profile 配置 dashboard.enabled=false）' }
    const d = await startDash({ open })
    if (!d) return { ok: false, error: '状态面板启动失败（详见 dsh 日志）' }
    return { ok: true, url: d.url, port: d.port, reused: Boolean(d.reused), opened: Boolean(open) }
  }
  console_.dashboard = null
  // 1.6.1：'auto' 启动时绝不弹浏览器；只有本进程内发生「会话使用插件」引起的状态变化（onStateChange）时才懒启动并弹出。'always' 保持常开。
  // 1.8.2（用户要求：会话在需要使用插件时才唤起界面，不能在 dsh 启动时打扰——可能在 dsh 里做别的事）：
  //        - 启动时永不自动弹出浏览器；即使 state 里有 paused 任务也只**静默**起面板服务（open:false，不弹窗），
  //          这样会话依赖的能力停着、会话 AI 不可用时，用户仍可手动打开 http://127.0.0.1:8790/ 点「恢复任务」。
  //        - onStateChange 仅在「最近调用过 lrc_* 工具」或「存在真正运行/排队中的任务/租约」时才允许唤起界面。
  const hasPausedJob = () => {
    try { return Object.values(console_.state.jobs ?? {}).some((j) => j.status === 'paused') } catch { return false }
  }
  if (dashMode === 'always') {
    console_.dashboardReady = startDash()
  } else if (dashMode === 'auto' && hasPausedJob()) {
    console_.dashboardReady = startDash({ open: false })
  } else {
    console_.dashboardReady = Promise.resolve(null)
  }
  // 真正有任务在进行（不含 paused / 历史残留 / 仅 ready 的工作流）
  const hasLiveTask = () => {
    try {
      const st = console_.state ?? {}
      if (Object.values(st.jobs ?? {}).some((j) => j.status === 'queued' || j.status === 'running')) return true
      if (Object.keys(st.leases ?? {}).length > 0) return true
      if ((st.waiters ?? []).length > 0) return true
      if (Object.values(st.sessions ?? {}).some((s) => s.state === 'suspended' || s.state === 'granted')) return true
    } catch { /* ignore */ }
    return false
  }
  // 懒启动：任何状态变化（plan/acquire/delegate/update/……）后，若出现活动任务：
  //  - 面板未启动 → 启动并按 autoOpen 弹浏览器（1.6.2）
  //  - 面板已静默启动（如 lrc_open_dashboard{open:false} 做过版本核对，或 1.8.2 因 paused 任务静默起的服务）
  //    且还没弹过浏览器 → 此时补弹一次
  console_.onStateChange = () => {
    if (dashMode !== 'auto') return
    // 1.8.2：仅当“会话确实在用插件”才唤起界面——① 5 秒内调用过 lrc_* 工具；或 ② 有真正运行/排队中的任务/租约。
    //        启动初始化/其它会话普通对话/仅存在暂停任务都不会触发弹窗。
    const freshUse = Date.now() - lastToolUseAt <= 5000
    if (!freshUse && !hasLiveTask()) return
    let active = false
    try { active = console_.isActive() } catch { return }
    if (!active) return
    if (console_.dashboard) {
      if (dashAutoOpen && !browserOpened) openBrowserNow(console_.dashboard.url)
      return
    }
    if (dashPromise) return
    void startDash({ open: dashAutoOpen })
  }
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('dispose', () => { try { console_.dashboard?.close?.() } catch { /* ignore */ } })
    } catch { /* ignore */ }
  }

  // 1) 会话侧工具（1.8.2：包一层记录“会话正在使用插件”，用于状态面板按需唤起判断）
  const tools = buildTools(console_)
  for (const def of tools) {
    try {
      const wrapped = {
        ...def,
        execute: async (...args) => {
          markPluginUse()
          try {
            const exec = args[1]
            if (exec?.agent) recordAgentObj(exec.agent)
            return await def.execute.apply(def, args)
          } finally { markPluginUse() }
        },
      }
      ctx.effect(() => ctx.tools.register(wrapped), `local-resource-console: register ${def.name}`)
    } catch (e) {
      warn(`注册工具 ${def.name} 失败：${e?.message ?? e}`)
    }
  }
  log(`已注册 ${tools.length} 个工具；数据目录 ${console_.dataDir}`)

  // 2) 系统提示：告知模型有调度台与当前登记能力
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    try {
      ctx.effect(() => ctx.systemPrompt.section({
        name: 'local-resource-console:policy',
        order: 900,
        interpolate: false,
        text: () => policyText(console_),
        retirement: '本地资源调度台已停用，不再要求通过调度台协调本地资源。',
      }), 'local-resource-console: system prompt')
    } catch (e) {
      warn(`系统提示注册失败：${e?.message ?? e}`)
    }
  }

  // 3) 会话初始化：登记配置里声明的能力（探测）。
  //    1.10.0：默认不再向新会话注入可见的用户消息（之前每条新会话都会自动出现一条「本地资源调度台已就绪」气泡，
  //    用户明确反馈这会打扰在 dsh 里的其它工作）。能力摘要与面板 URL 仍在系统提示节里供模型使用；
  //    如确实需要注入，显式配置 injectCapabilitySummary: true（仅 startup 会话，resume/compact 不注入）。
  const ensureInit = async (agent = null, { inject = true } = {}) => {
    try {
      await console_.declareFromConfig()
    } catch (e) {
      warn(`初始化探测失败：${e?.message ?? e}`)
    }
    // 1.10.0：默认不再往新会话里注入用户可见消息（会以用户气泡显示在对话里，打扰其它会话；
    //          已登记能力与面板 URL 本来就在系统提示节 policyText 里）。仅当显式配置 injectCapabilitySummary: true 才注入。
    if (inject && agent && typeof agent.inject === 'function' && config.injectCapabilitySummary === true) {
      try { agent.inject(makeUserMessage(injectionText(console_))) } catch (e) { warn(`注入能力摘要失败：${e?.message ?? e}`) }
    }
  }

  // 启动即做一次声明/探测（探测是异步的，不阻塞宿主启动）
  void ensureInit(null)

  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent ?? payload
      if (!agent || typeof agent !== 'object') return
      recordAgentObj(agent)
      const source = payload && typeof payload === 'object' ? payload.source : undefined
      const inject = source === undefined || source === 'startup'
      void ensureInit(agent, { inject })
    })
    // 会话本轮结束后，再启动被委托的后台任务（此时停本地模型不会打断正在进行的模型请求）
    ctx.on('session/event', (session, event) => {
      try {
        recordSessionHeader(session)
        if (event?.type === 'turn/end' || event?.type === 'turn/start') console_.noteAgentActivity?.()
        if (event?.type === 'turn/end' && session?.id) console_.notifyTurnEnd(String(session.id))
      } catch (e) {
        warn(`session/event 处理失败：${e?.message ?? e}`)
      }
    })
    // 1.6.0：Agent 生命周期。'idle' 表示本轮与后续排队轮次都跑完、没有在途模型请求——此刻停本地模型才安全。
    // 1.8.3：同时记录所有 Agent 状态与最后活动时间，供「等所有会话空闲 + 安静窗口」判断。
    ctx.on('agent/status', (payload) => {
      try {
        const agent = payload?.agent
        const status = payload?.status
        if (agent && typeof agent === 'object') {
          recordAgentObj(agent)
          const id = String(agent.id ?? '')
          if (id && (status === 'idle' || status === 'running')) trackedAgents.set(id, status)
        }
        console_.noteAgentActivity?.()
        if (status === 'idle' && agent && typeof agent === 'object' && agent.id) {
          console_.notifyAgentIdle(String(agent.id))
        }
      } catch (e) {
        warn(`agent/status 处理失败：${e?.message ?? e}`)
      }
    })
  }

  // 导出给自测/诊断使用（不影响宿主）
  ctx.__lrc = console_
}

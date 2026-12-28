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
    '当任务涉及本地模型推理 / Strata、ComfyUI 出图或高清修复、LoRA 训练，或需要在这些本地资源之间切换时，必须通过 lrc_* 工具协调，禁止自行启动/停止这些应用或绕过调度台写启动脚本：',
    '1. 不做固定流程：按用户需求把任务拆成步骤，用 lrc_plan_workflow { goal, steps: [{ title, capability, phase, ... }] } 动态编排（步骤可带 runCommand/runEnv 覆盖能力默认命令）。必须先给至少一个 phase:"smoke" 的**最小量测试**步骤（最小参数/最小样本/单步），其余正式步骤用 phase:"main"（默认）。smoke 步骤 lrc_update_workflow done 之前，main 步骤会被闸门拒绝（smoke_required）；根据返回的 boundaries 调整 steps 可再次调用重新编排。',
    '2. 每步开始前 lrc_acquire { capability, workflowId, stepId }：granted 才执行；若返回 suspended 说明本会话已挂起并保存进度，本回合正常结束即可，资源释放后会自动注入恢复消息（也可 lrc_resume_session 手动恢复）；',
    '3. 步骤完成/失败后 lrc_update_workflow 标记（done / failed / skipped / pending=重试）；切换能力或结束前 lrc_release；',
    '4. 能力未声明或未探测到（boundary）时如实向用户说明边界，不要绕过调度台直接启动。',
    '5. lrc_acquire 返回 blocked_by_running 表示同组其它能力此刻仍在真实运行（例如 Strata 的 supervisor serve.server 在引擎被杀后几秒又把它拉起）：必须先真正停掉它（连同 supervisor）并确认端口关闭，再重试；不要并行。',
    '6. lrc_acquire 返回 insufficient_resources 表示可用内存/显存低于该能力要求（如 LoRA 训练需约 26 GiB 空闲内存）：先释放占用再重试，不要硬跑（会在训练中途 OOM）。',
    '7. 如果当前会话的模型本身就是 local_llm（Strata 1234），停止它会立刻让本会话断线（ECONNREFUSED）：不要在会话里自行停它；需要停本地模型让位给训练时，优先用 lrc_delegate 把步骤委托给插件后台执行。',
    '7.1 绝不要为了“验证脚本”而在会话里手工执行 stopCommand/startCommand（如 stop_strata.ps1）或任何会停止 local_llm 的命令——那会立刻让本会话 ECONNREFUSED 断线，导致任务中断。验证只能静态做：lrc_validate_commands（查程序/文件是否存在）+ lrc_delegate { dryRun: true }（预演将执行的命令与审计，不执行任何东西）。真正的停/启只在 lrc_delegate 的 turn/end 之后由插件在后台执行。',
    '7.2 stopCommand/startCommand/runCommand/runEnv 写在 profile cordis.patch.yml 的 declaredCapabilities 里（保存后需重启 dsh 会话/进程才加载）；写好后先 lrc_validate_commands，再 lrc_delegate { dryRun: true } 预演，确认无 ⚠ 再正式委托。',
    '8. lrc_delegate { workflowId } ：本轮回复结束后，插件在后台自动完成「停让位能力（stopCommand）→ 授予租约 → 运行步骤 runCommand → 释放 → 重启被停能力（startCommand）→ 注入恢复消息唤醒本会话」。调用后请直接结束本轮、不要再调工具；完成后会收到「委托任务已结束」消息（job 终态在重启与唤醒都完成后才写入），再用 lrc_status 查看、lrc_update_workflow 标记、lrc_release。耗时的训练步骤（如 1000 步 LoRA，可能 2~4 小时）在 steps 或能力声明里配足够大的 runTimeoutSec（默认 28800 秒 = 8h；0 = 不超时），避免训练被超时终止。',
    '已登记能力：',
    capabilityLines(console_),
    console_.dashboard?.url ? `状态面板（只读，可随时在浏览器打开看任务是否在正常运行）：${console_.dashboard.url}` : null,
  ].filter(Boolean).join('\n')
}

function injectionText(console_) {
  const lines = [
    '【本地资源调度台已就绪】',
    capabilityLines(console_),
    '涉及本地模型 / ComfyUI / LoRA 的任务：先调用 lrc_plan_workflow，再按步骤 lrc_acquire；冲突时本会话会被挂起并在资源释放后自动恢复。',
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

  const wake = async (sessionId, text) => {
    const agents = ctx.agents
    if (!agents || typeof agents.get !== 'function') return { woken: false, error: 'ctx.agents 不可用（无法注入恢复消息）' }
    let agent
    try { agent = agents.get(sessionId) } catch (e) { return { woken: false, error: String(e?.message ?? e) } }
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

  const console_ = new ResourceConsole({ config, wake, log })

  // 0) 状态面板：本地 HTTP 只读仪表盘（127.0.0.1:8790）
  //    dashboard.enabled: 'auto'（默认：仅当有活动任务时才启动并打开一次浏览器；空闲重启 dsh 不启动也不弹窗）
  //                     | true（总是启动） | false（禁用）
  //    dashboard.autoOpen: 默认 true（仅当面板启动时打开一次浏览器）；false 只起服务
  const dashCfg = (config && config.dashboard) || {}
  const dashMode = dashCfg.enabled === false ? 'off' : (dashCfg.enabled === true ? 'always' : 'auto')
  const dashAutoOpen = dashCfg.autoOpen !== false
  let dashPromise = null
  const startDash = ({ open = dashAutoOpen } = {}) => {
    if (dashMode === 'off') return Promise.resolve(null)
    if (console_.dashboard) {
      if (open && console_.dashboard.url) { try { openInBrowser(console_.dashboard.url) } catch { /* ignore */ } }
      return Promise.resolve(console_.dashboard)
    }
    if (!dashPromise) {
      const cfg2 = { ...config, dashboard: { ...dashCfg, enabled: true, autoOpen: Boolean(open) } }
      dashPromise = startDashboard({ console_, config: cfg2, dataDir: console_.dataDir, log, version: pluginVersion() })
        .then((d) => { if (d) console_.dashboard = d; return d })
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
  if (dashMode === 'always' || (dashMode === 'auto' && console_.isActive())) {
    console_.dashboardReady = startDash()
  } else {
    console_.dashboardReady = Promise.resolve(null)
  }
  // 懒启动：任何状态变化（plan/acquire/delegate/update/……）后，若出现活动任务且面板尚未启动 → 启动并弹一次
  console_.onStateChange = () => {
    if (dashMode !== 'auto' || console_.dashboard || dashPromise) return
    try { if (console_.isActive()) void startDash() } catch { /* ignore */ }
  }
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('dispose', () => { try { console_.dashboard?.close?.() } catch { /* ignore */ } })
    } catch { /* ignore */ }
  }

  // 1) 会话侧工具
  const tools = buildTools(console_)
  for (const def of tools) {
    try {
      ctx.effect(() => ctx.tools.register(def), `local-resource-console: register ${def.name}`)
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

  // 3) 会话初始化：登记配置里声明的能力 + 给「新会话」注入能力摘要
  //    agent/created 的 source 区分会话为何开始：startup=新会话；resume=重启后恢复/打开历史会话；
  //    compact=上下文压缩；clear=清空。只对 startup（或宿主未提供 source）注入，避免旧会话被塞进消息。
  const ensureInit = async (agent = null, { inject = true } = {}) => {
    try {
      await console_.declareFromConfig()
    } catch (e) {
      warn(`初始化探测失败：${e?.message ?? e}`)
    }
    if (inject && agent && typeof agent.inject === 'function' && config.injectCapabilitySummary !== false) {
      try { agent.inject(makeUserMessage(injectionText(console_))) } catch (e) { warn(`注入能力摘要失败：${e?.message ?? e}`) }
    }
  }

  // 启动即做一次声明/探测（探测是异步的，不阻塞宿主启动）
  void ensureInit(null)

  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent ?? payload
      if (!agent || typeof agent !== 'object') return
      const source = payload && typeof payload === 'object' ? payload.source : undefined
      const inject = source === undefined || source === 'startup'
      void ensureInit(agent, { inject })
    })
    // 会话本轮结束后，再启动被委托的后台任务（此时停本地模型不会打断正在进行的模型请求）
    ctx.on('session/event', (session, event) => {
      try {
        if (event?.type === 'turn/end' && session?.id) console_.notifyTurnEnd(String(session.id))
      } catch (e) {
        warn(`session/event 处理失败：${e?.message ?? e}`)
      }
    })
  }

  // 导出给自测/诊断使用（不影响宿主）
  ctx.__lrc = console_
}

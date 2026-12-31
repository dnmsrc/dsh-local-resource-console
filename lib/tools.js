/** 会话侧 AI 使用的 lrc_* 工具定义（原始 JSON Schema，零依赖）。 */

const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: {
    text: { type: 'string' },
    data: { type: 'object' },
  },
}

const render = (_args, value) => [{ type: 'text', text: value.text }]

function callerSessionOf(exec, console_) {
  const raw = String(exec?.agent?.id ?? exec?.sessionId ?? '').trim()
  if (!raw) return null
  if (raw !== 'current' && raw !== 'unknown') return raw
  try { return console_?.resolveSessionId?.(raw, exec) ?? raw } catch { return raw }
}

function sidOf(args, exec, console_) {
  // 1.10.0：工具调用始终绑定到“调用方会话”（宿主 exec.agent 上下文）。显式 args.sessionId 只在
  // 没有宿主上下文时兜底，不能借它跨会话操作别人的工作流/任务（会话之间编排互相独立）。
  const caller = callerSessionOf(exec, console_)
  if (caller) return caller
  try {
    if (console_ && typeof console_.resolveSessionId === 'function') {
      return console_.resolveSessionId(args?.sessionId, exec)
    }
  } catch { /* ignore */ }
  return String(args?.sessionId || exec?.sessionId || 'unknown')
}

export function buildTools(console) {
  return [
    {
      name: 'lrc_declare_capabilities',
      description:
        '用户主动声明本地能力（任意自定义 id：本机软件/服务/脚本均可，例如 local_llm、comfyui、lora_training 只是可选示例模板，不限于这些）。' +
        '插件会按声明自动探测应用位置（路径/端口/健康检查）并登记到插件配置（registry.json）。' +
        '当用户说“登记本地应用/能力”时调用。capabilities 可写能力 id 字符串，或对象 { id, appPath?, port?, paths?, ports?, healthUrls?, label?, group?, kind?, runCommand?, smokeCommand?, stopCommand?, startCommand?, requiredFreeRamMb?, requiredFreeVramMb?, freedRamMb?, freedVramMb?, resumeCommand?, supervisorHint? }。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['capabilities'],
        properties: {
          capabilities: {
            type: 'array',
            description: '要声明的能力列表：字符串 id 或 { id, appPath?, port?, command?, label? } 对象。',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    appPath: { type: 'string' },
                    port: { type: 'integer' },
                    command: { type: 'string' },
                    label: { type: 'string' },
                  },
                },
              ],
            },
          },
          probe: { type: 'boolean', description: '是否立即探测（默认 true）。' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args) {
        const items = Array.isArray(args?.capabilities) ? args.capabilities : args?.capabilities ? [args.capabilities] : []
        if (items.length === 0) return { text: '未提供 capabilities。示例：{ capabilities: ["local_llm", "comfyui", "lora_training"] }（id 可任意自定义）' }
        const res = await console.declareCapabilities(items, { source: 'session' })
        const lines = ['【能力声明与登记】']
        for (const c of res.capabilities) {
          if (c.ok === false) { lines.push(`  ✗ ${c.id}：${c.error}`); continue }
          const st = c.healthy ? '运行中' : c.found ? '已找到未运行' : '未探测到'
          lines.push(`  ✓ ${c.id}「${c.label}」：${st}${c.appPath ? ` · 位置 ${c.appPath}` : ''}${c.port ? ` · 端口 ${c.port}` : ''}`)
          if (c.evidence?.length) lines.push(`      ${c.evidence.join('; ')}`)
        }
        lines.push('已写入插件登记表 registry.json。接下来可用 lrc_plan_workflow 生成工作流。')
        return { text: lines.join('\n'), data: { capabilities: res.capabilities } }
      },
    },

    {
      name: 'lrc_status',
      description:
        '查看本地资源调度台状态：已声明/登记的能力及应用位置、健康状态、互斥租约、等待队列、挂起会话与工作流。' +
        '会先刷新一次实时健康探测，并提示“在线但未被租约持有”的漂移（例如有守护进程把能力重新拉起）。' +
        '**只显示当前会话自己的编排/任务/挂起记录**；其它会话的任务只显示占用概况、不暴露细节也不能操作（1.10.0 会话隔离）。' +
        '在决定使用哪个本地能力、或排查“任务为什么没继续”时调用。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: OUTPUT, render },
      async execute(_args, exec) {
        const refreshed = await console.refreshHealth()
        const sessionId = sidOf({}, exec, console)
        const scoped = Boolean(sessionId && sessionId !== 'unknown' && sessionId !== 'current')
        const text = scoped ? console.statusText({ sessionId }) : console.statusText()
        const allJobs = Object.values(console.state.jobs ?? {})
        const allWaiters = console.state.waiters ?? []
        const allLeases = console.leaseList()
        const allWfs = Object.values(console.state.workflows ?? {})
        const jobs = scoped ? allJobs.filter((j) => console.ownsJob?.(j, sessionId)) : allJobs
        const waiters = scoped ? allWaiters.filter((w) => console.ownsSession?.(sessionId, w.sessionId)) : allWaiters
        const leases = scoped ? allLeases.filter((l) => console.ownsSession?.(sessionId, l.sessionId)) : allLeases
        const otherLeases = scoped ? allLeases.filter((l) => !console.ownsSession?.(sessionId, l.sessionId)).map((l) => ({ group: l.group, capability: l.capability })) : []
        const workflows = scoped
          ? allWfs.filter((w) => console.ownsWorkflow?.(w, sessionId)).map((w) => ({ id: w.id, status: w.status, nextStepId: w.nextStepId }))
          : allWfs.map((w) => ({ id: w.id, status: w.status, nextStepId: w.nextStepId, sessionId: w.sessionId ?? null }))
        return {
          text,
          data: {
            sessionId: scoped ? sessionId : null, scoped,
            capabilities: refreshed, leases, otherLeases, waiters, jobs, workflows,
            otherSessions: scoped ? { jobs: allJobs.length - jobs.length, workflows: allWfs.length - workflows.length } : null,
          },
        }
      },
    },

    {
      name: 'lrc_open_dashboard',
      description:
        '打开/获取本地资源状态面板的地址：默认在需要时启动面板并打开默认浏览器；open:false 只返回 URL 不弹浏览器。' +
        '用户说“打开状态面板 / 看板 / 看看任务进度”时调用；面板默认只在有活动任务时自动启动，空闲重启不会自动起。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          open: { type: 'boolean', description: '默认 true：打开默认浏览器；false：只返回 URL 不打开浏览器。' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args) {
        const wantOpen = args?.open !== false
        const res = await console.openDashboard?.({ open: wantOpen })
        if (!res || !res.ok) {
          return { text: `【无法打开状态面板】${res?.error ?? '当前版本不支持'}`, data: res ?? {} }
        }
        const lines = [
          `【状态面板】${res.url}`,
          '状态面板：顶部一句话结论 + 进度条；下面是任务进度步骤卡、实时日志、执行记录、资源/应用状态（每 1.5 秒自动刷新）；除「暂停任务/恢复任务」两个控制外其余只读。',
          wantOpen ? '已尝试用默认浏览器打开；没弹出就手动访问上面的地址。' : '（未打开浏览器；把地址复制到浏览器即可）',
        ]
        return { text: lines.join('\n'), data: res }
      },
    },

    {
      name: 'lrc_plan_workflow',
      description:
        '提交/校验一个由你（会话侧 AI）根据用户需求与已登记能力动态编排的工作流；**插件不内置固定流程/固定软件模板**，必须由你给出 steps。' +
        'steps 为步骤数组（[{ title, capability, phase: "smoke"|"main", runCommand?, runCwd?, runEnv?, resumeCommand?, dependsOn? }]）：' +
        '先给至少一个 phase:"smoke" 的**最小量测试**步骤（最小参数/最小样本/单步），其余为 phase:"main" 正式步骤；' +
        'smoke 全部 done 之前 main 步骤会被闸门拦住（lrc_acquire/lrc_delegate 返回 smoke_required）。' +
        'capability 可以是任意已声明/登记的能力 id（不限于内置示例）。' +
        '返回可行性、边界（未声明能力/未探测到应用/缺 smoke 步骤/依赖问题）——按返回的边界调整 steps 后再次调用本工具即可重新编排。' +
        '**工作流自动绑定当前会话**（每个会话各自独立编排，互不可见、互不干扰；不需要也不应传 sessionId）。' +
        '不带 steps 时不会套用固定模板，会返回空工作流与“请动态编排”的边界。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['goal'],
        properties: {
          goal: { type: 'string', description: '一句话任务目标（用户需求）。' },
          steps: {
            type: 'array',
            description: '动态编排的步骤（顺序执行；dependsOn 不写则依赖上一步）。建议先 smoke 步骤，再 main 步骤。',
            items: {
              type: 'object',
              required: ['capability'],
              properties: {
                title: { type: 'string' },
                capability: { type: 'string', description: '能力 id（任意已声明 id，如 local_llm / comfyui / lora_training 或自定义 id）。' },
                phase: { type: 'string', enum: ['smoke', 'main'], description: 'smoke = 最小量测试（先做）；main = 正式步骤（smoke 通过后才解锁）。默认 main。' },
                action: { type: 'string' },
                runCommand: { type: 'array', items: { type: 'string' }, description: '可选：覆盖该步骤执行的命令（数组，不经 shell）。' },
                runCwd: { type: 'string' },
                runEnv: { type: 'object', description: '可选：覆盖环境变量（如 STEPS: "2"）。' },
                resumeCommand: { type: 'array', items: { type: 'string' }, description: '可选：暂停/恢复时使用的自定义续跑命令模板，支持占位符 {checkpoint} {step} {epoch} {totalSteps} {remainingSteps}；不填则使用内置适配器或从头重跑。' },
                dependsOn: { type: 'array', items: { type: 'string' } },
                note: { type: 'string' },
              },
            },
          },
          skipSmoke: { type: 'boolean', description: '显式跳过最小量测试闸门（默认 false：必须要有 smoke 步骤并通过后才解锁 main）。' },
          sessionId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const goal = String(args?.goal ?? '').trim()
        if (!goal) return { text: '请提供 goal（任务目标）。' }
        const sessionId = sidOf(args, exec, console)
        const steps = Array.isArray(args?.steps) ? args.steps : null
        const wf = console.planWorkflow(goal, { sessionId, steps, requireSmoke: args?.skipSmoke !== true })
        const g = wf.gate ?? null
        const next = wf.steps.find((s) => s.id === wf.nextStepId)
        const gateLine = g
          ? (g.required
            ? `最小量测试闸门：${g.status}（smoke ${g.done}/${g.total}）${g.status === 'pending' ? ' —— 通过前 main 步骤不可执行' : g.status === 'missing_smoke' ? ' —— 缺少 phase:"smoke" 步骤，请加入最小量测试步骤后重新提交' : ''}`
            : '最小量测试闸门：已跳过（skipSmoke）')
          : null
        const text = [
          `【工作流已${steps ? '按你的编排' : '通用'}生成】${wf.id}（session=${sessionId}${wf.dynamic ? '，动态编排' : ''}）`,
          '本工作流属于当前会话，其它会话的编排互相独立（不可见、不可操作）。',
          gateLine,
          '',
          renderWorkflowText(wf),
          '',
          wf.nextStepId
            ? `下一步：${next?.phase === 'smoke' ? '（最小量测试步骤）' : ''}调用 lrc_acquire 或 lrc_delegate { workflowId: "${wf.id}", stepId: "${wf.nextStepId}" }（capability: "${next?.capability}"）`
            : wf.boundaries.length > 0
              ? '当前没有可执行步骤：按上方边界补齐（能力声明 / appPath / smoke 步骤 / 依赖）后可再次调用 lrc_plan_workflow 重新编排。'
              : '没有可执行步骤。',
        ].filter((x) => x !== null).join('\n')
        return {
          text,
          data: { workflowId: wf.id, status: wf.status, dynamic: Boolean(wf.dynamic), feasible: wf.boundaries.length === 0 && wf.steps.length > 0, nextStepId: wf.nextStepId, boundaries: wf.boundaries, gate: g },
        }
      },
    },

    {
      name: 'lrc_acquire',
      description:
        '为当前步骤申请独占本地资源（同一互斥组同一时刻只有一个能力持有；默认组名 gpu，可在能力声明里用 group 自定义）。若资源空闲则 grant（可直接执行该步骤）；' +
        '若被其他会话/能力占用则挂起本会话并保存进度（返回 suspended），占用方 lrc_release 后自动注入恢复消息唤醒本会话。' +
        '授予前还会做两件事：① 同组运行态审计——若其它已声明能力此刻仍在真实运行（例如有守护进程在进程被杀后又把它拉起），返回 blocked_by_running 并拒绝授予；' +
        '② 资源预检——可用内存/显存低于该能力声明的要求（requiredFreeRamMb / requiredFreeVramMb，默认 0 不拦）时返回 insufficient_resources，避免任务跑到中途才 OOM。' +
        '开始任何需要独占本地资源的步骤前必须调用；不要绕过它直接启动/占用这些资源。' +
        '若返回 blocked_by_running 且阻塞者是本会话依赖的本地模型（停它会断线），改用 lrc_delegate 交给插件后台执行。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['capability'],
        properties: {
          capability: { type: 'string', description: '能力 id（任意已声明 id，如 local_llm / comfyui / lora_training 或自定义 id）。' },
          workflowId: { type: 'string' },
          stepId: { type: 'string' },
          waitMs: { type: 'integer', description: '可选：短暂等待毫秒（默认 0 = 立即挂起，不阻塞会话）。' },
          reason: { type: 'string' },
          sessionId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const sessionId = sidOf(args, exec, console)
        const cap = String(args?.capability ?? '').trim()
        if (!cap) return { text: '请提供 capability（任意已声明能力 id）。' }
        const res = await console.acquire(cap, {
          sessionId,
          workflowId: args?.workflowId ?? null,
          stepId: args?.stepId ?? null,
          waitMs: args?.waitMs ?? 0,
          reason: args?.reason ?? '',
        })
        return renderAcquire(res, sessionId)
      },
    },

    {
      name: 'lrc_delegate',
      description:
        '把工作流当前步骤委托给插件在后台执行，解决“会话依赖的服务/模型正好是要让出的资源”的死结：本轮回复结束、且所有在线会话 Agent 空闲并静默约 1.5 秒后，插件自动执行——' +
        '停掉同组仍在运行的让位能力（用声明的 stopCommand）→ 授予租约 → 运行该步骤能力的 runCommand → 释放 → 重启被停能力（startCommand）→ 注入恢复消息唤醒根会话。' +
        '当 lrc_acquire 返回 blocked_by_running 且阻塞者正是本会话依赖的能力时，绝不要自己停它（会让会话请求失败/断线），改用本工具。' +
        '不要为了“验证脚本”在会话里手工实跑 stopCommand/startCommand：用本工具 dryRun:true 预演（只做前置检查与命令静态校验，不执行）；正式委托由插件在 turn/end 后执行。' +
        '前置：步骤能力在 declaredCapabilities 配了 runCommand（可带 runCwd/runEnv）；被停能力配了 stopCommand/startCommand。' +
        '只能委托当前会话自己的工作流；其它会话的 workflowId 会被拒绝（wrong_session）。' +
        '**只有用户当前明确要求执行/重试该步骤时才调用**：任务结束通知只是结果汇报，不要据此自动重试失败步骤或自动进入下一步（除非用户已明确要求自动推进）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['workflowId'],
        properties: {
          workflowId: { type: 'string' },
          stepId: { type: 'string', description: '可选，默认工作流下一步。' },
          sessionId: { type: 'string' },
          dryRun: { type: 'boolean', description: '可选：只预演。返回将执行的命令、静态校验、将停让位的能力与审计结果；不创建任务、不改租约、不执行任何命令。' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const sessionId = sidOf(args, exec, console)
        const res = await console.delegate({ workflowId: String(args?.workflowId ?? ''), stepId: args?.stepId ?? null, sessionId, dryRun: Boolean(args?.dryRun) })
        if (!res.ok) {
          const lines = [`【无法委托】${res.error}`]
          if (res.blockers?.length) lines.push(`运行中的同组能力：${res.blockers.map((b) => `${b.capability}${b.port ? `(端口 ${b.port})` : ''}`).join('、')}`)
          if (res.boundary) lines.push(`边界：${res.boundary}`)
          if (res.status === 'needs_stop_command') lines.push('提示：在 profile 的 cordis.patch.yml 给该能力补 stopCommand/startCommand（启停该应用的命令），或改由不依赖它的会话/用户侧执行。')
          return { text: lines.join('\n'), data: { status: res.status, boundary: res.boundary ?? null, blockers: res.blockers ?? [], jobId: res.jobId ?? null, stepId: res.stepId ?? null } }
        }
        if (res.status === 'dry_run') {
          const lines = [
            `【预演 dryRun】将委托 工作流 ${res.workflowId} · 步骤 ${res.stepId} [${res.capability}]（${res.phase}）`,
            `将先停让位：${res.willStop.length ? res.willStop.join('、') : '无'}（随后用 startCommand 重启）`,
          ]
          for (const b of res.blockers ?? []) {
            const sc = b.stopCheck
            const stc = b.startCheck
            lines.push(`  - ${b.capability}${b.port ? `(端口 ${b.port})` : ''}：stopCommand ${b.stopConfigured ? (sc?.issues?.length ? `⚠ 静态校验问题：${sc.issues.join('；')}` : '✓ 可解析') : '✗ 未配置'}；startCommand ${b.startConfigured ? (stc?.issues?.length ? `⚠ 静态校验问题：${stc.issues.join('；')}` : '✓ 可解析') : '✗ 未配置'}`)
          }
          lines.push(`将执行：${(res.runCheck?.command ?? res.runCommand ?? []).join(' ')}${res.runCwd ? `（cwd=${res.runCwd}）` : ''}`)
          if (res.runCheck?.issues?.length) lines.push(`  ⚠ 命令静态校验问题：${res.runCheck.issues.join('；')}`)
          if (res.missingStopCommand?.length) lines.push(`⚠ 缺少 stopCommand：${res.missingStopCommand.join('、')}——正式委托会被拒绝，请先在 declaredCapabilities 配置。`)
          if (res.missingStartCommand?.length) lines.push(`⚠ 缺少 startCommand：${res.missingStartCommand.join('、')}——停掉后将无法自动重启（会话可能无法唤醒）。`)
          lines.push(res.note)
          return { text: lines.join('\n'), data: res }
        }
        return {
          text: [
            `【已委托】job ${res.jobId} → 工作流 ${res.workflowId} · 步骤 ${res.stepId} [${res.capability}]`,
            res.willStop?.length ? `将先停让位：${res.willStop.join('、')}（随后用 startCommand 重启）` : '无需停其它能力',
            res.note,
            '现在请结束本轮回复（不要再调用工具）；插件会在本轮结束后在后台执行，做完后自动唤醒本会话。',
          ].join('\n'),
          data: { status: 'accepted', jobId: res.jobId, workflowId: res.workflowId, stepId: res.stepId, capability: res.capability, willStop: res.willStop },
        }
      },
    },

    {
      name: 'lrc_validate_commands',
      description:
        '静态校验已声明能力的命令（stopCommand / startCommand / runCommand / smokeCommand）是否可解析：程序能否在 PATH/路径中找到、参数里的脚本/文件是否存在。' +
        '**不执行任何命令**——在会话里手工实跑 stop/start 脚本可能停掉本会话依赖的服务/模型，让会话立即失败/断线；写完/改完命令后改用本工具校验，再用 lrc_delegate { dryRun: true } 预演。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          capabilities: { type: 'array', items: { type: 'string' }, description: '可选：只校验这些能力 id；默认全部已声明能力。' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args) {
        const ids = Array.isArray(args?.capabilities) ? args.capabilities.map(String) : null
        const res = console.validateCommands(ids)
        const lines = ['【命令静态校验】未执行任何命令（只检查程序/文件是否存在）']
        if (res.capabilities.length === 0) lines.push('（没有已声明能力包含可校验命令；先在 declaredCapabilities 配置 stopCommand/startCommand/runCommand/smokeCommand）')
        for (const c of res.capabilities) {
          lines.push(`- ${c.capability}：${c.ok ? '✓ 全部可解析' : `✗ ${c.issues.length} 个问题`}`)
          const fields = Object.entries(c.checks)
          if (fields.length === 0) lines.push('    （未配置任何命令）')
          for (const [field, ck] of fields) {
            const files = ck.files?.length ? `；文件 ${ck.files.map((f) => `${f.path}:${f.exists ? '✓' : '✗'}`).join('，')}` : ''
            lines.push(`    ${field}: ${ck.command.join(' ')} → 程序 ${ck.resolved ?? '✗ 未找到'}${files}${ck.issues.length ? `；⚠ ${ck.issues.join('；')}` : ''}`)
          }
        }
        lines.push('提示：校验通过后，正式停/启动作由 lrc_delegate 在 turn/end 之后在后台执行（可先 dryRun:true 预演）；不要在会话里手工运行 stop/start 脚本。')
        return { text: lines.join('\n'), data: res }
      },
    },

    {
      name: 'lrc_release',
      description:
        '释放本地资源租约（结束某能力的使用，或切换给下一个等待会话）。完成一个步骤/任务、或要切换本地能力前必须调用。' +
        '释放后若有等待会话，会自动把资源授予并唤醒它；同时复检该能力是否真的停了（端口是否关闭），仍在线会返回 stillRunning 警告（supervisor 自动拉起）。' +
        '注意：若当前会话本身依赖被释放的能力（例如某本地模型服务为当前会话提供模型），停止它可能让本会话断线/失败——应先用 lrc_suspend_session 并交给不依赖它的会话/用户继续，或改用 lrc_delegate 后台执行。' +
        '至少给出 capability 或 sessionId 之一。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          capability: { type: 'string' },
          sessionId: { type: 'string' },
          workflowId: { type: 'string' },
          stepId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        // 1.10.0：始终以调用方会话为作用域释放，不能跨会话释放别人的租约（无宿主上下文时才回退旧行为）
        const caller = callerSessionOf(exec, console)
        const sessionId = caller || (args?.capability || args?.workflowId ? null : sidOf(args, exec, console))
        const res = await console.release({
          sessionId: sessionId ?? null,
          capability: args?.capability ?? null,
          workflowId: args?.workflowId ?? null,
          stepId: args?.stepId ?? null,
        })
        if (!res.ok) return { text: `【释放失败】${res.error}`, data: { status: res.status } }
        const lines = ['【已释放】']
        for (const r of res.released) lines.push(`  - [${r.group}] 会话 ${r.sessionId} 的能力 ${r.capability}${r.workflowId ? `（工作流 ${r.workflowId}）` : ''}`)
        if (res.grants.length === 0 && (res.stillRunning?.length ?? 0) === 0) lines.push('等待队列：无其他等待会话，该互斥组已空闲。')
        for (const g of res.grants) {
          if (!g.granted) { lines.push(`等待者 ${g.waiter.sessionId}（${g.waiter.capability}）：未授予 — ${g.reason}`); continue }
          lines.push(`已将 [${g.waiter.group}] 授予等待者 会话 ${g.waiter.sessionId}（${g.waiter.capability}）：${g.woken ? '已注入恢复消息自动唤醒' : `自动唤醒失败（${g.wakeError ?? '未知'}），请其手动 lrc_resume_session 或用用户消息继续`}`)
        }
        if (res.stillRunning?.length) {
          for (const s of res.stillRunning) {
            lines.push(`⚠ 释放后复检：能力 ${s.capability}${s.port ? `（端口 ${s.port} 仍开放）` : ''} 仍在运行 —— ${s.supervisorHint ?? '可能有 supervisor 自动拉起或外部进程未停；请真正停掉并确认端口关闭后再切换/开始下一个任务。'}`)
          }
        }
        const dependsOnSession = (res.released ?? []).some((r) => {
          const cap = console.registry?.capabilities?.[r.capability]
          return cap?.sessionDependency === true || cap?.kind === 'llm'
        })
        if (dependsOnSession) {
          lines.push('提醒：若当前会话依赖被释放的能力（例如本地模型服务承载当前会话的模型），停止它会使本会话断线/失败；应先用 lrc_suspend_session 并在不依赖它的会话/用户侧继续，结束后再恢复该能力。')
        }
        return { text: lines.join('\n'), data: { status: 'released', released: res.released, grants: res.grants, stillRunning: res.stillRunning ?? [] } }
      },
    },

    {
      name: 'lrc_update_workflow',
      description:
        '更新工作流步骤进度并动态调整后续计划：done（完成，解锁下一步）、failed（失败，依赖步骤自动标为阻塞并写入边界）、' +
        'skipped（跳过，视为满足依赖）、pending（重试：把该步及被它阻塞的下游复位）。每个步骤执行结束后调用。' +
        '只能更新当前会话自己的工作流（其它会话的 workflowId 会被拒绝 wrong_session）。' +
        '不要擅自把失败步骤改回 pending 重试或把 smoke 标 done 推进 main——需等用户明确确认。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['workflowId', 'stepId', 'status'],
        properties: {
          workflowId: { type: 'string' },
          stepId: { type: 'string' },
          status: { type: 'string', enum: ['done', 'failed', 'skipped', 'pending'] },
          note: { type: 'string', description: '结果摘要/失败原因/产物路径。' },
          sessionId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const sessionId = sidOf(args, exec, console)
        const res = console.updateWorkflow(String(args?.workflowId ?? ''), String(args?.stepId ?? ''), String(args?.status ?? ''), { note: args?.note ?? null, sessionId })
        if (!res.ok) return { text: `【更新失败】${res.error}`, data: { status: res.status ?? 'error' } }
        const wf = res.workflow
        const lines = [`【步骤 ${args.stepId} → ${args.status}】工作流 ${wf.id} 现状态：${wf.status}`]
        lines.push('')
        lines.push(res.text)
        if (wf.nextStepId) {
          const nx = wf.steps.find((s) => s.id === wf.nextStepId)
          lines.push('')
          lines.push(`下一步：先 lrc_release（如要切换能力），再 lrc_acquire { capability: "${nx?.capability}", workflowId: "${wf.id}", stepId: "${wf.nextStepId}" }`)
        } else if (wf.status === 'completed') {
          lines.push('')
          lines.push('全部步骤完成：请调用 lrc_release 释放资源（传 sessionId 或 capability）。')
        } else {
          lines.push('')
          lines.push('没有可执行的下一步：见上方边界，向用户如实说明并在补齐后重试。')
        }
        const gNow = res.gate ?? wf.gate ?? null
        if (gNow?.required && gNow.status === 'passed') lines.push('最小量测试闸门已通过：现在可以 lrc_acquire / lrc_delegate 执行正式（main）步骤。')
        return { text: lines.join('\n'), data: { workflowId: wf.id, status: wf.status, nextStepId: wf.nextStepId, boundaries: wf.boundaries, failureKind: res.failureKind ?? null, advice: res.advice ?? null, gate: gNow } }
      },
    },

    {
      name: 'lrc_suspend_session',
      description:
        '主动挂起当前会话并保存进度（检查点：工作流/当前步骤/已完成步骤）。用于“要先让出资源、稍后继续”的场景：' +
        '挂起后可以 lrc_release 释放租约，等资源空闲后用 lrc_resume_session 或占用方释放时自动唤醒继续。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reason: { type: 'string' },
          workflowId: { type: 'string' },
          stepId: { type: 'string' },
          sessionId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const sessionId = sidOf(args, exec, console)
        const res = console.suspendSession(sessionId, { reason: args?.reason ?? 'user_or_agent_requested', workflowId: args?.workflowId ?? null, stepId: args?.stepId ?? null })
        if (res.ok === false) return { text: `【无法挂起】${res.error ?? '该工作流不属于当前会话'}`, data: res }
        const cp = res.checkpoint
        return {
          text: `【会话已挂起】${sessionId}\n已保存检查点：工作流 ${cp.workflowId ?? '（无）'} · 当前步骤 ${cp.currentStepId ?? '（无）'} · 已完成 ${cp.completedSteps.join(', ') || '（无）'}\n如需让出资源，调用 lrc_release；资源空闲后调用 lrc_resume_session，或等占用方释放时自动唤醒。`,
          data: { status: 'suspended', sessionId, checkpoint: cp },
        }
      },
    },

    {
      name: 'lrc_resume_session',
      description:
        '恢复挂起的会话：若阻塞它的资源已释放/空闲则清除挂起并向会话注入“继续执行”消息（需宿主 Agent 在线），否则返回仍被谁占用。' +
        '不传参数时自动定位**当前会话**唯一的挂起会话；不能恢复其它会话的挂起记录（1.10.0 会话隔离）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { sessionId: { type: 'string' }, workflowId: { type: 'string' } },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const caller = callerSessionOf(exec, console)
        const sidWanted = args?.sessionId ? (caller || sidOf(args, exec, console)) : null
        const res = await console.resume({ sessionId: sidWanted, workflowId: args?.workflowId ?? null, scopeSessionId: caller })
        if (!res.ok) {
          const lines = [`【无法恢复】${res.error}`]
          if (res.blockedBy) lines.push(`当前占用：会话 ${res.blockedBy.sessionId} 的能力 ${res.blockedBy.capability}（自 ${res.blockedBy.acquiredAt}）`)
          return { text: lines.join('\n'), data: { status: res.status ?? 'error' } }
        }
        const lines = [`【已恢复】会话 ${res.sessionId}：${res.status}`]
        if (res.grantedCapability) lines.push(`已重新授予能力：${res.grantedCapability}`)
        if (res.woken) lines.push('已向会话注入恢复消息。')
        else lines.push(`注入恢复消息失败：${res.wakeError ?? '未知'}（会话可能已关闭；重开会话后从上方检查点继续）`)
        if (res.checkpoint) lines.push(`检查点：工作流 ${res.checkpoint.workflowId ?? '（无）'} · 当前步骤 ${res.checkpoint.currentStepId ?? '（无）'}`)
        return { text: lines.join('\n'), data: { status: res.status, sessionId: res.sessionId, woken: res.woken } }
      },
    },

    {
      name: 'lrc_pause_task',
      description:
        '暂停**当前会话**正在执行/排队的委托长任务：记录进度与最新检查点、结束任务进程树并释放它占用的资源（暂停后不重启被停的让位能力，空出资源供用户查看效果或使用其它程序）。' +
        '不传 jobId 时只会暂停当前会话自己的任务，不会影响其它会话。' +
        '暂停后可用 lrc_resume_task（或让用户点状态面板「暂停任务/恢复任务」按钮）恢复：恢复时会先自动清理同组占用资源的能力，再从最近检查点/自定义 resumeCommand 续跑。' +
        '注意：没有检查点或未配置 resumeCommand 的任务恢复时会从头重跑该步骤；长任务建议在 runCommand 里带周期保存检查点的参数（或在能力/步骤上配置 resumeCommand 模板）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobId: { type: 'string', description: '可选：指定要暂停的 job；默认暂停当前运行中任务' },
          workflowId: { type: 'string' },
          stepId: { type: 'string' },
          reason: { type: 'string', description: '可选：暂停原因，记入暂停记录' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const res = await console.pauseJob({
          jobId: args?.jobId ?? null, workflowId: args?.workflowId ?? null, stepId: args?.stepId ?? null,
          reason: args?.reason ?? 'session_ai',
          sessionId: callerSessionOf(exec, console),
        })
        if (!res.ok) return { text: `【暂停未执行】${res.message || res.error || res.status}`, data: res }
        const lines = [`【已暂停】job ${res.jobId}（工作流 ${res.workflowId ?? '—'} · 步骤 ${res.stepId ?? '—'}）`]
        if (res.progress && res.progress.current != null) lines.push(`- 已记录进度：${res.progress.current}/${res.progress.total ?? '?'} 步`)
        const ck = res.checkpoint ?? {}
        if (ck.kind && ck.kind !== 'none' && ck.path) lines.push(`- 已保存检查点：${ck.path}（第 ${ck.steps ?? '?'} 步，${ck.kind === 'state' ? 'state 状态' : '权重'}）`)
        else lines.push('- 检查点：未找到可用检查点（恢复会从头重跑该步骤；可在命令里带定期检查点参数，或配置 resumeCommand 模板）')
        lines.push(res.message || '任务进程已结束，占用的资源已释放；查看完效果后调用 lrc_resume_task（或点状态面板「恢复任务」）继续。')
        return { text: lines.join('\n'), data: res }
      },
    },

    {
      name: 'lrc_resume_task',
      description:
        '恢复**当前会话**已暂停的委托任务：先自动停止同组仍在占用资源的能力（有 stopCommand 用 stopCommand，否则按声明端口结束进程树），校验内存/显存，再从暂停时保存的最近检查点，或使用能力/步骤上的 resumeCommand 模板续跑；无检查点且无模板时从头重跑并明确标注。' +
        '不传 jobId 时只会恢复当前会话自己的暂停任务，不会碰其它会话的任务。' +
        '也可由用户在状态面板点「恢复任务」按钮触发。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobId: { type: 'string', description: '可选：指定暂停的 job；默认恢复最近一个暂停任务' },
          workflowId: { type: 'string' },
          stepId: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      output: { schema: OUTPUT, render },
      async execute(args, exec) {
        const res = await console.resumePausedJob({
          jobId: args?.jobId ?? null, workflowId: args?.workflowId ?? null, stepId: args?.stepId ?? null,
          reason: args?.reason ?? 'session_ai',
          sessionId: callerSessionOf(exec, console),
        })
        if (!res.ok) return { text: `【恢复未执行】${res.message || res.error || res.status}`, data: res }
        const lines = [`【已恢复】job ${res.jobId}（步骤 ${res.stepId ?? '—'}）`]
        if (res.cleaned?.length) lines.push(`- 已自动清理占用资源的同组能力：${res.cleaned.map((c) => `${c.capability}(${c.method})`).join('、')}`)
        if (res.strategy === 'native') {
          const fromStep = res.resumedFromStep ?? res.progressBase ?? 0
          lines.push(`- 原生断点续跑：从第 ${fromStep}${res.totalSteps ? `/${res.totalSteps}` : ''} 步继续（config/输出目录不变，启动时自动加载最新检查点与 optimizer.pt）`)
        } else if (res.progressBase != null) {
          lines.push(`- 进度基准：已完成 ${res.progressBase}${res.totalSteps ? `/${res.totalSteps}` : ''} 步；续跑方式 ${res.strategy}`)
        }
        if (res.message) lines.push(`- ${res.message}`)
        lines.push('恢复任务已在后台运行；完成后会唤醒会话。若要再次查看效果或使用其它占用资源的程序，可再次调用 lrc_pause_task。')
        return { text: lines.join('\n'), data: res }
      },
    },
  ]
}

function renderWorkflowText(wf) {
  const mark = (s) => s.status === 'done' ? '✓' : s.status === 'failed' ? '✗' : s.status === 'blocked' ? '⛔' : s.status === 'paused' ? '⏸' : s.status === 'skipped' ? '↷' : '○'
  const g = wf.gate
  const lines = [`工作流 ${wf.id}${wf.dynamic ? '（动态编排）' : ''} · 目标：${wf.goal}`, `状态：${wf.status}${wf.nextStepId ? ` · 下一步：${wf.nextStepId}` : ''}${g?.required ? ` · 闸门：${g.status}（smoke ${g.done}/${g.total}）` : ''}`, '步骤：']
  for (const s of wf.steps) {
    const ph = s.phase === 'smoke' ? '〔smoke 最小量〕' : ''
    lines.push(`  ${mark(s)} ${s.id} [${s.capability}] ${ph}${s.title}（${s.status}${s.feasible ? '' : '，不可行'}）${s.note ? ` — ${s.note}` : ''}`)
    if (s.boundary) lines.push(`      边界：${s.boundary}`)
  }
  if (wf.boundaries.length) {
    lines.push('不可行边界：')
    for (const b of wf.boundaries) lines.push(`  - ${b}`)
  } else if (wf.steps.length) lines.push('边界：所有步骤均已声明且探测到应用。')
  return lines.join('\n')
}

function renderAcquire(res, sessionId) {
  const st = res.status
  if (st === 'granted') {
    return {
      text: `【资源已授予】[${res.group}] → 能力 ${res.capability}（会话 ${sessionId}${res.workflowId ? `，工作流 ${res.workflowId}` : ''}${res.stepId ? `，步骤 ${res.stepId}` : ''}）\n现在可以执行该步骤；完成后调用 lrc_update_workflow 标记 done；切换/结束前调用 lrc_release。`,
      data: { status: 'granted', capability: res.capability, group: res.group, acquiredAt: res.acquiredAt },
    }
  }
  if (st === 'suspended') {
    const b = res.blockedBy ?? {}
    const cp = res.checkpoint ?? {}
    return {
      text: [
        `【已挂起会话】gpu 互斥组正被 会话 ${b.sessionId} 的能力 ${b.capability} 占用（自 ${b.since ?? '未知'}）。`,
        `已保存检查点：工作流 ${cp.workflowId ?? '（无）'} · 继续步骤 ${cp.currentStepId ?? '（无）'} · 已完成 ${cp.completedSteps?.join(', ') || '（无）'}`,
        '已加入等待队列：占用方 lrc_release 后插件会自动注入恢复消息唤醒本会话（或稍后调用 lrc_resume_session）。',
        '当前回合可以正常结束；不要自行启动/停止任何本地应用或绕过调度台。',
      ].join('\n'),
      data: { status: 'suspended', capability: res.capability, group: res.group, blockedBy: b, checkpoint: cp, queued: true },
    }
  }
  if (st === 'busy') {
    return {
      text: `【资源被占用】[${res.group}] → ${res.blockedBy?.capability}（会话 ${res.blockedBy?.sessionId}）。未挂起（配置 suspendOnConflict=false）。等待释放后重试，或让用户决定。`,
      data: { status: 'busy', capability: res.capability, blockedBy: res.blockedBy },
    }
  }
  if (st === 'wrong_session') {
    return {
      text: [
        `【会话不匹配】${res.boundary ?? `工作流 ${res.workflowId ?? '—'} 不属于当前会话`}`,
        '每个会话的编排/任务互相独立：不能查看、修改、委托或恢复其它会话的工作流。',
        '请在当前会话用 lrc_plan_workflow 按当前需求重新编排步骤。',
      ].join('\n'),
      data: { status: 'wrong_session', capability: res.capability ?? null, workflowId: res.workflowId ?? null },
    }
  }
  if (st === 'no_workflow') {
    return {
      text: `【工作流不存在】${res.boundary ?? `${res.workflowId ?? '—'} 不存在`}`,
      data: { status: 'no_workflow', workflowId: res.workflowId ?? null },
    }
  }
  if (st === 'smoke_required') {
    const g = res.gate ?? {}
    return {
      text: [
        `【最小量测试未通过】无法授予 ${res.capability}（步骤 ${res.stepId ?? '?'}）：${res.boundary}`,
        `闸门：${g.status ?? 'pending'}（smoke ${g.done ?? 0}/${g.total ?? 0}）`,
        '先执行并完成 phase:"smoke" 的最小量测试步骤（lrc_delegate 或 lrc_acquire 后执行，再 lrc_update_workflow 标 done）通过闸门；若还没有 smoke 步骤，用 lrc_plan_workflow { goal, steps } 重新编排。',
      ].join('\n'),
      data: { status: 'smoke_required', capability: res.capability, workflowId: res.workflowId, stepId: res.stepId, gate: g },
    }
  }
  if (st === 'blocked_by_running') {
    const items = (res.blockers ?? []).map((b) => `  - ${b.capability}${b.port ? `（端口 ${b.port} 开放）` : ''}：${b.evidence ?? ''}`).join('\n')
    const hint = (res.blockers ?? []).find((b) => b.supervisorHint)?.supervisorHint
    return {
      text: [
        `【被运行中的能力阻断】无法把 ${res.capability} 授予独占：同组（gpu）能力此刻仍在真实运行（租约表为空不代表进程已停）：`,
        items,
        hint ? `提示：${hint}` : null,
        `边界：${res.boundary}`,
        '请不要并行启动；先真正停止它（含 supervisor），确认端口关闭后再 lrc_acquire。',
        '如果阻塞者正是本会话依赖的服务/模型，不要自己停它（会让会话请求失败/断线）；若已给阻塞能力配置 stopCommand/startCommand、且本步骤能力配置了 runCommand，改用 lrc_delegate { workflowId } 由插件后台「停让位 → 执行 → 重启 → 唤醒」。',
      ].filter(Boolean).join('\n'),
      data: { status: 'blocked_by_running', capability: res.capability, group: res.group, blockers: res.blockers, boundary: res.boundary },
    }
  }
  if (st === 'insufficient_resources') {
    const h = res.have ?? {}
    return {
      text: [
        `【资源不足】无法授予 ${res.capability}：${res.boundary}`,
        `当前：可用内存 ${h.freeRamMb != null ? `${(h.freeRamMb / 1024).toFixed(1)} GiB` : '未探测'}${h.gpuFreeMb != null ? `，空闲显存 ${h.gpuFreeMb} MiB` : ''}`,
        '请先释放占用（停止同组其它能力/程序，并确认守护进程不会把它重新拉起）后重试；不要绕过调度台硬跑，否则可能在加载阶段就 OOM。',
      ].join('\n'),
      data: { status: 'insufficient_resources', capability: res.capability, need: res.need, have: res.have, boundary: res.boundary },
    }
  }
  return {
    text: `【能力不可用】${res.capability}：${res.reason}\n边界：${res.boundary}\n请向用户如实说明并补齐声明/应用位置后重试；不要绕过调度台直接启动。`,
    data: { status: 'unavailable', capability: res.capability, reason: res.reason, boundary: res.boundary },
  }
}

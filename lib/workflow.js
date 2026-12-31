/** 可执行工作流：不内置固定流程/固定软件假设——步骤由会话侧 AI 按用户目标与已登记能力动态编排；
 *  本模块只负责可行性/边界、smoke→main 闸门、下一步与失败分类等通用规则。 */

function feasibilityOf(capId, registry) {
  const cap = registry?.capabilities?.[capId]
  if (!cap || !cap.declared) {
    return { feasible: false, boundary: `未声明能力 ${capId}：请用户声明（lrc_declare_capabilities）或将其加入插件配置 declaredCapabilities` }
  }
  const probe = cap.probe
  if (!probe || probe.found === false) {
    return { feasible: false, boundary: `能力 ${capId} 已声明但未探测到应用位置：检查 appPath / 安装目录 / 端口，再重新探测` }
  }
  return { feasible: true, boundary: null }
}

/** 生成工作流（通用）：只接受调用方给出的步骤/能力列表，不根据目标文本硬猜软件或固定流程。 */
export function buildWorkflow({ goal, registry, sessionId = null, preferred = [], now = new Date() }) {
  const text = String(goal ?? '').trim()
  const bp = (Array.isArray(preferred) ? preferred : []).map((c) => ({
    capability: typeof c === 'string' ? c : c.capability,
    action: typeof c === 'string' ? 'run' : (c.action ?? 'run'),
    title: typeof c === 'string' ? `${c} 执行` : (c.title ?? `${c.capability} 执行`),
    phase: typeof c === 'string' ? undefined : c.phase,
  })).filter((s) => s.capability)
  const steps = []
  const boundaries = []
  let prev = null
  for (let i = 0; i < bp.length; i++) {
    const s = bp[i]
    const f = feasibilityOf(s.capability, registry)
    const step = {
      id: `s${i + 1}`,
      title: s.title,
      capability: s.capability,
      action: s.action,
      phase: s.phase === 'smoke' ? 'smoke' : undefined,
      dependsOn: prev ? [prev] : [],
      status: f.feasible ? 'pending' : 'blocked',
      feasible: f.feasible,
      boundary: f.boundary,
      note: null,
      updatedAt: now.toISOString(),
    }
    steps.push(step)
    if (!f.feasible) boundaries.push(`步骤 ${step.id}「${step.title}」：${f.boundary}`)
    prev = step.id
  }
  if (steps.length === 0) {
    boundaries.push('未提供 steps：本插件不内置固定流程，请由会话侧 AI 按用户目标与已登记能力动态编排 steps（[{ title, capability, phase: "smoke" | "main", runCommand? }]）后重新调用 lrc_plan_workflow')
  }
  const wf = {
    id: `wf-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    goal: text,
    sessionId,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    status: steps.length === 0 ? 'empty' : boundaries.length === 0 ? 'ready' : 'blocked',
    steps,
    boundaries,
    nextStepId: steps.find((s) => s.status === 'pending' && s.feasible)?.id ?? null,
  }
  return wf
}

/** 最小量测试闸门：smoke 步骤全部 done/skipped 且无 failed 才 open，main 步骤才允许执行。 */
export function computeGate(wf) {
  const smoke = (wf.steps ?? []).filter((s) => s.phase === 'smoke')
  if (!wf.smokeRequired) return { required: false, status: 'not_required', done: smoke.filter((s) => s.status === 'done' || s.status === 'skipped').length, total: smoke.length }
  if (smoke.length === 0) return { required: true, status: 'missing_smoke', done: 0, total: 0 }
  const done = smoke.filter((s) => s.status === 'done' || s.status === 'skipped').length
  const failed = smoke.some((s) => s.status === 'failed')
  return { required: true, status: failed ? 'blocked' : done === smoke.length ? 'passed' : 'pending', done, total: smoke.length }
}

export function gateOpen(wf) {
  const g = computeGate(wf)
  return !g.required || g.status === 'passed'
}

/** 下一步可执行步骤（依赖均 done/skipped、自身 pending 且可行；闸门未过时只放行 smoke 步骤）。 */
export function nextStep(workflow) {
  const g = computeGate(workflow)
  const open = !g.required || g.status === 'passed'
  for (const s of workflow.steps ?? []) {
    if (s.status !== 'pending' || !s.feasible) continue
    if (s.phase !== 'smoke' && !open) continue
    const depsOk = (s.dependsOn ?? []).every((d) => {
      const dep = workflow.steps.find((x) => x.id === d)
      return !dep || dep.status === 'done' || dep.status === 'skipped'
    })
    if (depsOk) return s
  }
  return null
}

/** 动态编排：由会话侧 AI 根据用户需求与已登记能力给出 steps（不是固定模板）。
 *  steps[]: { id?, title?, capability, phase?: 'smoke'|'main', action?, dependsOn?, note?, runCommand?, runCwd?, runEnv? }
 *  默认要求至少一个 phase:'smoke' 的最小量测试步骤；通过后才放行 main 步骤（skipSmoke/requireSmoke:false 可关闭）。 */
export function buildDynamicWorkflow({ goal, registry, sessionId = null, steps = [], requireSmoke = true, now = new Date() }) {
  const input = Array.isArray(steps) ? steps.filter((s) => s && s.capability) : []
  const out = []
  const boundaries = []
  const seen = new Set()
  for (let i = 0; i < input.length; i++) {
    const raw = input[i]
    let id = String(raw.id || `s${i + 1}`)
    while (seen.has(id)) id = `${id}_`
    seen.add(id)
    const capId = String(raw.capability).trim()
    const phase = raw.phase === 'smoke' ? 'smoke' : 'main'
    const f = feasibilityOf(capId, registry)
    const prevId = i > 0 ? out[i - 1].id : null
    const deps = Array.isArray(raw.dependsOn) ? raw.dependsOn.map(String) : (prevId ? [prevId] : [])
    const step = {
      id, title: raw.title || `${capId} ${raw.action || (phase === 'smoke' ? '最小量测试' : '执行')}`,
      capability: capId, action: raw.action || (phase === 'smoke' ? 'smoke' : 'run'), phase,
      dependsOn: deps, status: f.feasible ? 'pending' : 'blocked', feasible: f.feasible,
      boundary: f.boundary, note: raw.note ?? null, updatedAt: now.toISOString(),
    }
    if (raw.runCommand) step.runCommand = Array.isArray(raw.runCommand) ? raw.runCommand.map(String) : String(raw.runCommand)
    if (raw.runCwd) step.runCwd = String(raw.runCwd)
    if (raw.runEnv && typeof raw.runEnv === 'object') step.runEnv = raw.runEnv
    out.push(step)
    if (!f.feasible) boundaries.push(`步骤 ${step.id}「${step.title}」：${f.boundary}`)
  }
  if (out.length === 0) boundaries.push('没有可执行步骤：请在 lrc_plan_workflow 的 steps 里给出至少一个步骤（{ capability, phase }）')
  const wf = {
    id: `wf-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    goal: String(goal ?? '').trim(), sessionId, dynamic: true,
    smokeRequired: requireSmoke !== false,
    createdAt: now.toISOString(), updatedAt: now.toISOString(),
    status: 'ready', steps: out, boundaries: [],
  }
  wf.gate = computeGate(wf)
  if (wf.gate.status === 'missing_smoke') boundaries.push('缺少最小量测试步骤（phase: "smoke"）：先给一个最小量/最小参数的 smoke 步骤，通过后 main 步骤才会解锁（确无需最小量测试时才传 skipSmoke: true）')
  else if (wf.gate.status === 'pending') boundaries.push(`最小量测试待执行：smoke 步骤 ${wf.gate.done}/${wf.gate.total}；通过前 main 步骤不会解锁`)
  wf.boundaries = boundaries
  const first = nextStep(wf)
  wf.nextStepId = first ? first.id : null
  if (out.length > 0) wf.status = first ? 'ready' : (boundaries.some((b) => /不可行|未声明|未探测/.test(b)) ? 'blocked' : boundaries.length > 0 ? 'blocked' : 'ready')
  return wf
}


/** 从失败日志尾提取最可能说明根因的一行（跳过 tqdm 进度条、Traceback 边框与包装层 CalledProcessError 命令清单）。 */
export function extractFailureCause(text) {
  const src = String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '\n')
  const lines = src.split('\n').map((l) => l.trim()).filter(Boolean)
  const noise = (l) => /[0-9]+%\|/.test(l)
    || /\[\d+:\d+(?::\d+)?<[0-9:?]+,\s*(?:[0-9.]+|\?)\s*(?:s\/it|it\/s|s\/step)/.test(l)
    || /^\d+it \[/.test(l)
  const short = (l) => (l.length > 220 ? `${l.slice(0, 217)}…` : l)
  const errRe = /^(?:[A-Za-z_][\w.]*Error|[A-Za-z_][\w.]*Exception|Error)\s*:\s*\S/
  let wrapped = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (noise(l) || /^(?:File "|Traceback|During handling|\^+)/.test(l)) continue
    if (/^subprocess\.CalledProcessError/.test(l)) { if (!wrapped) wrapped = l; continue }
    if (errRe.test(l)) return short(l)
  }
  if (wrapped) return short(wrapped)
  // 没有标准异常行：回退到带错误关键词的最后一条非进度输出
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (noise(l) || /^(?:File "|Traceback|During handling|\^+)/.test(l)) continue
    if (/(找不到|错误|失败|error|not found|cannot|no such|must be specified|requires --)/i.test(l)) return short(l)
  }
  return null
}

/** 从失败备注识别常见类别并给出通用处置建议（不绑定具体软件/项目）。 */
export function classifyFailure(note) {
  const t = String(note ?? '')
  if (/(ArrayMemoryError|MemoryError|OutOfMemory|OOM|Cannot allocate|Unable to allocate|内存不足|显存不足|\bRAM\b)/i.test(t)) {
    return { kind: 'oom', advice: '内存/显存不足：确认同一互斥组里的其它能力已真正停止（端口/进程已释放，含可能自动拉起它的守护进程），并用 lrc_acquire 的资源预检确认可用量后重试；不要并行运行互斥能力。资源预检阈值可在能力声明里配置（requiredFreeRamMb / requiredFreeVramMb）。' }
  }
  if (/(ECONNREFUSED|Connection error|AggregateError|connection refused|连接被拒绝)/i.test(t)) {
    return { kind: 'connection', advice: '连接被拒：检查任务依赖的本地服务/端点是否仍在运行；若刚停掉提供当前会话模型（本地模型等）的同组能力，先恢复它或换用不依赖它的会话继续，再重试。' }
  }
  if (/(PermissionError|WinError 5|拒绝访问|Access is denied)/i.test(t)) {
    return { kind: 'permission', advice: '权限不足：改用已存在且当前用户可写的目录/文件，避免在受保护位置现场创建；确认安全软件未拦截该进程。' }
  }
  if (/(FileNotFoundError|No such file|找不到|not found|cannot find)/i.test(t)) {
    return { kind: 'missing_path', advice: '文件/目录不存在：核对步骤命令与能力声明中的应用位置/工作目录/数据路径，并用 lrc_status 确认登记结果后再重试。' }
  }
  if (/(prompt_outputs_failed_validation|Prompt outputs failed validation|value_not_in_list|Value not in list)/i.test(t)) {
    return { kind: 'config', advice: '应用拒绝了输入/工作流参数（例如引用的模型文件名、节点或参数不在当前可用列表）：按该应用实际可用的资源清单修正脚本/节点参数后再重试，不要重复盲跑。' }
  }
  if (/(must be specified|requires --|unrecognized arguments|expected one argument|invalid choice|缺少.*参数|请.*指定)/i.test(t)) {
    return { kind: 'config', advice: '启动参数不完整或不合法：按报错补齐步骤 runCommand 的必选参数，必要时先 lrc_delegate { dryRun: true } 预演后再重试。' }
  }
  if (/(checkpoint did not match|unexpected=\[|missing=\[|state_dict|state dict.*(?:mismatch|match)|权重.*不匹配)/i.test(t)) {
    return { kind: 'checkpoint_mismatch', advice: '权重/检查点格式与当前加载器不匹配：改用与脚本/模型结构兼容的权重或配置后，再重试该步骤。' }
  }
  if (/(中断残留|interrupted|插件启动自愈|宿主进程已退出)/i.test(t)) {
    return { kind: 'interrupted', advice: '上次会话/插件进程中断（不是脚本本身报错）：确认没有残留进程占用资源后，用 lrc_update_workflow 把步骤标回 pending 重试，或重新编排。' }
  }
  return { kind: 'unknown', advice: null }
}

/** 动态调整：更新步骤状态并重算依赖阻塞/边界/可行性与下一步。 */
export function applyStepUpdate(workflow, stepId, status, { note = null, registry = null, now = new Date() } = {}) {
  const step = workflow.steps.find((s) => s.id === stepId)
  if (!step) return { ok: false, error: `步骤 ${stepId} 不存在（可用：${workflow.steps.map((s) => s.id).join(', ') || '无'}）` }
  if (registry) {
    const f = feasibilityOf(step.capability, registry)
    step.feasible = f.feasible
    step.boundary = f.boundary
  }
  if (status === 'pending') {
    // 重试：把因它阻塞的下游恢复为 pending（仍受各自可行性约束）
    step.status = step.feasible ? 'pending' : 'blocked'
    step.note = note ?? null
    const failedSet = new Set([stepId])
    for (const s of workflow.steps) {
      if (s.status === 'blocked' && (s.dependsOn ?? []).some((d) => failedSet.has(d))) {
        s.status = s.feasible ? 'pending' : 'blocked'
        s.boundary = s.feasible ? null : (s.boundary ?? `能力 ${s.capability} 不可用`)
      }
    }
  } else {
    if (!['done', 'failed', 'skipped'].includes(status)) {
      return { ok: false, error: `非法状态 ${status}；允许 done | failed | skipped | pending(重试)` }
    }
    if (status !== 'failed' && !step.feasible) {
      return { ok: false, error: `步骤 ${stepId} 当前不可行（${step.boundary}），不能标记为 ${status}` }
    }
    step.status = status
    step.note = note ?? null
    step.failureKind = null
    step.advice = null
    if (status === 'failed') {
      const cls = classifyFailure(note)
      step.failureKind = cls.kind
      step.advice = cls.advice
      // 依赖它的所有下游标 blocked
      const blocked = new Set([stepId])
      let changed = true
      while (changed) {
        changed = false
        for (const s of workflow.steps) {
          if (s.status !== 'blocked' && (s.dependsOn ?? []).some((d) => blocked.has(d))) {
            s.status = 'blocked'
            s.boundary = `依赖步骤 ${stepId} 失败，已阻塞`
            blocked.add(s.id)
            changed = true
          }
        }
      }
    }
  }
  step.updatedAt = now.toISOString()
  workflow.updatedAt = now.toISOString()
  // 重算边界
  const bounds = []
  for (const s of workflow.steps) {
    if (!s.feasible) bounds.push(`步骤 ${s.id}「${s.title}」：${s.boundary ?? '能力不可用'}`)
    else if (s.status === 'failed') bounds.push(`步骤 ${s.id}「${s.title}」：执行失败${s.note ? ` — ${s.note}` : ''}${s.advice ? `｜建议：${s.advice}` : ''}`)
    else if (s.status === 'blocked' && s.boundary) bounds.push(`步骤 ${s.id}「${s.title}」：${s.boundary}`)
  }
  workflow.boundaries = bounds
  workflow.gate = computeGate(workflow)
  if (workflow.gate.required && workflow.gate.status !== 'passed') {
    if (workflow.gate.status === 'missing_smoke') workflow.boundaries.push('缺少最小量测试步骤（phase: "smoke"）：先提供并完成一个最小量步骤后才解锁 main')
    else if (workflow.gate.status === 'pending') workflow.boundaries.push(`最小量测试未通过（已通过 ${workflow.gate.done}/${workflow.gate.total}）：main 步骤暂不可执行`)
    else if (workflow.gate.status === 'blocked') workflow.boundaries.push('最小量测试步骤失败：main 步骤被闸门阻塞；修正后把 smoke 步骤重试为 done 或重新编排')
  }
  const nx = nextStep(workflow)
  workflow.nextStepId = nx ? nx.id : null
  if (workflow.steps.some((s) => s.status === 'pending' || s.status === 'blocked')) {
    workflow.status = nx ? 'ready' : 'blocked'
  } else if (workflow.steps.every((s) => s.status === 'done' || s.status === 'skipped')) {
    workflow.status = 'completed'
  }
  if (workflow.steps.some((s) => s.status === 'failed')) workflow.status = 'blocked'
  return { ok: true, step, nextStepId: workflow.nextStepId, workflowStatus: workflow.status, boundaries: workflow.boundaries, failureKind: step.failureKind ?? null, advice: step.advice ?? null, gate: workflow.gate }
}

/** 渲染为模型可读 Markdown。 */
export function renderWorkflow(wf) {
  const mark = (s) => s.status === 'done' ? '✓' : s.status === 'failed' ? '✗' : s.status === 'blocked' ? '⛔' : s.status === 'paused' ? '⏸' : s.status === 'skipped' ? '↷' : '○'
  const lines = [
    `工作流 ${wf.id} · 目标：${wf.goal || '（未填写）'}`,
    `状态：${wf.status}${wf.nextStepId ? ` · 下一步：${wf.nextStepId}` : ''}`,
    '步骤：',
  ]
  for (const s of wf.steps) {
    const cap = s.capability
    lines.push(`  ${mark(s)} ${s.id} [${cap}] ${s.title}（${s.status}${s.feasible ? '' : '，不可行'}）${s.note ? ` — ${s.note}` : ''}`)
    if (!s.feasible && s.boundary) lines.push(`      边界：${s.boundary}`)
    else if (s.status === 'blocked' && s.boundary) lines.push(`      边界：${s.boundary}`)
  }
  if (wf.boundaries.length > 0) {
    lines.push('不可行边界：')
    for (const b of wf.boundaries) lines.push(`  - ${b}`)
  } else if (wf.steps.length > 0) {
    lines.push('边界：无明显阻塞；所有步骤均已声明且探测到应用。')
  }
  return lines.join('\n')
}

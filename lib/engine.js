/** 调度核心：能力登记 + 互斥租约 + 工作流 + 会话挂起/恢复。纯 Node（不依赖 dsh），便于单测。 */
import { join, dirname, delimiter, basename } from 'node:path'
import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, openSync, fstatSync, readSync, closeSync } from 'node:fs'
import { JsonStore, resolveDataDir } from './store.js'
import {
  BUILTIN, candidateFor, defaultProber, normalizeCapabilityId, normalizeDeclaration, probeCapability, upsertCapability,
} from './registry.js'
import { applyStepUpdate, buildDynamicWorkflow, buildWorkflow, classifyFailure, computeGate, extractFailureCause, gateOpen, nextStep, renderWorkflow } from './workflow.js'
import { adjustInitialResumeCommand, augmentCheckpointArgs, buildResumePlan, discoverCheckpoint, parseLastProgress } from './resume.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nowIso = () => new Date().toISOString()

/** 只读文件末尾 maxBytes 字节（读日志尾用，避免整文件载入）。 */
function readTailFile(file, maxBytes = 16000) {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const st = fstatSync(fd)
    const len = Math.min(maxBytes, st.size)
    if (len <= 0) return { text: '', mtimeMs: st.mtimeMs, size: st.size }
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, st.size - len)
    let text = buf.toString('utf8')
    if (st.size > len) text = text.replace(/^\uFFFD+/, '')
    return { text, mtimeMs: st.mtimeMs, size: st.size }
  } catch { return null } finally { if (fd != null) { try { closeSync(fd) } catch { /* ignore */ } } }
}

export class ResourceConsole {
  constructor({ config = {}, dataDir = null, prober = null, wake = null, notify = null, log = () => {} } = {}) {
    this.config = config
    this.prober = prober || config.__prober || defaultProber
    this.resourcesProvider = typeof config.__resourcesProvider === 'function' ? config.__resourcesProvider : null
    this.wakeFn = wake
    this.notifyFn = notify
    this.log = log
    this.dataDir = dataDir || resolveDataDir(config)
    this.registryStore = new JsonStore(join(this.dataDir, 'registry.json'), { capabilities: {}, updatedAt: null })
    this.stateStore = new JsonStore(join(this.dataDir, 'state.json'), {
      leases: {}, waiters: [], workflows: {}, sessions: {}, updatedAt: null,
    })
    this.registry = this.registryStore.read()
    this.state = this.stateStore.read()
    this.registry.capabilities = this.registry.capabilities ?? {}
    this.state.leases = this.state.leases ?? {}
    this.state.waiters = this.state.waiters ?? []
    this.state.workflows = this.state.workflows ?? {}
    this.state.sessions = this.state.sessions ?? {}
    this.state.jobs = this.state.jobs ?? {}
    /** 会话 → { jobId, timer, armedAt, quietSince }：等待该会话本轮 turn/end 且所有 Agent 空闲后启动委托任务 */
    this.afterTurn = new Map()
    /** 1.8.3：最近一次任意 Agent 状态变化/turn 事件时间（安静窗口判断，避免紧接着的后续轮次被停模型打断） */
    this.lastAgentActivityAt = 0
    /** 运行中的委托子进程：jobId → { child, pid, startedAt }（暂停/超时用于结束整个进程树） */
    this.activeProcs = new Map()
    // 1.7.0 启动自愈：上次宿主/插件进程异常退出遗留的委托任务与孤儿 running 步骤
    try { this._recoverInterruptedOnLoad() } catch { /* ignore */ }
  }

  /** 结束整个进程树（Windows: taskkill /T /F；POSIX: SIGTERM→SIGKILL）。 */
  _killProcessTree(pid) {
    const n = Number(pid)
    if (!Number.isFinite(n) || n <= 0) return Promise.resolve(false)
    return new Promise((resolve) => {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(n), '/T', '/F'], { timeout: 15000, windowsHide: true }, (err) => {
          if (err) { try { process.kill(n, 'SIGKILL') } catch { /* ignore */ } }
          resolve(true)
        })
        return
      }
      try { process.kill(n, 'SIGTERM') } catch { /* ignore */ }
      setTimeout(() => { try { process.kill(n, 'SIGKILL') } catch { /* ignore */ } }, 1500)
      resolve(true)
    })
  }

  _isProcessAlive(pid) {
    const n = Number(pid)
    if (!Number.isFinite(n) || n <= 0) return false
    try { process.kill(n, 0); return true } catch (e) { return e?.code === 'EPERM' }
  }

  /** 上次宿主进程已退出的委托任务（job 记录了 ownerPid）→ 标 failed、释放其租约、步骤标 failed（中断）。 */
  _recoverInterruptedJobs() {
    const now = nowIso()
    let changed = false
    for (const job of Object.values(this.state.jobs)) {
      if (job.status !== 'queued' && job.status !== 'running') continue
      const owner = Number(job.ownerPid || 0)
      if (!owner || owner === process.pid || this._isProcessAlive(owner)) continue
      const msg = '宿主进程已退出，委托任务中断（未确认完成，可能残留子进程；请先确认没有残留的任务进程）'
      job.status = 'failed'
      job.stage = 'done'
      job.error = msg
      job.rootCause = msg
      job.failureKind = 'interrupted'
      job.advice = classifyFailure('中断残留').advice
      job.finishedAt = now
      job.wakeOk = false
      job.wakeError = '宿主进程重启，未能唤醒会话'
      for (const [g, l] of Object.entries(this.state.leases ?? {})) {
        if (l && l.delegatedJobId === job.id) delete this.state.leases[g]
      }
      const wf = this.state.workflows[job.workflowId]
      const step = wf?.steps?.find((s) => s.id === job.stepId)
      if (wf && step && step.status === 'running') {
        applyStepUpdate(wf, job.stepId, 'failed', { note: `${msg} — 中断残留（插件启动自愈）`, registry: this.registry })
        const st = wf.steps?.find((s) => s.id === job.stepId)
        if (st) { st.failureKind = 'interrupted'; st.advice = job.advice }
      }
      changed = true
    }
    if (changed) this._saveState()
  }

  /** 停在 running 但既无租约也无排队/运行中委托任务的步骤（历史遗留）→ 标 failed（保留原 updatedAt，避免旧工作流变成“最新活动”）。 */
  _healOrphanStepsOnLoad() {
    let changed = false
    for (const wf of Object.values(this.state.workflows)) {
      const ids = this._orphanRunningSteps(wf)
      if (ids.length === 0) continue
      const prevUpdatedAt = wf.updatedAt
      for (const stepId of ids) {
        const prevStepAt = wf.steps?.find((s) => s.id === stepId)?.updatedAt
        const r = applyStepUpdate(wf, stepId, 'failed', { note: '上次会话中断残留：步骤停在 running，但既无租约也无进行中的委托任务（插件启动自愈）', registry: this.registry })
        if (!r?.ok) continue
        const step = wf.steps?.find((s) => s.id === stepId)
        if (step) {
          step.failureKind = 'interrupted'
          step.advice = classifyFailure('中断残留').advice
          if (prevStepAt) step.updatedAt = prevStepAt
        }
        changed = true
      }
      if (prevUpdatedAt) wf.updatedAt = prevUpdatedAt
    }
    if (changed) this._saveState()
  }

  _recoverInterruptedOnLoad() {
    this._recoverInterruptedJobs()
    this._healOrphanStepsOnLoad()
  }

  _saveRegistry() { this.registry.updatedAt = nowIso(); this.registryStore.write(this.registry) }
  _saveState() {
    this.state.updatedAt = nowIso()
    this.stateStore.write(this.state)
    // 状态变化钩子（1.5.0）：供宿主按“有无活动任务”懒启动状态面板
    try { this.onStateChange?.() } catch { /* ignore */ }
  }

  /**
   * 是否有“正在活动”的任务：运行/排队中的委托 job、被持有的租约、等待队列、挂起会话，
   * 或**近期**处于 ready 且下一步 pending 的工作流（1.6.1：陈旧的未完成工作流、步骤停在 running
   * 却没有 job/租约的残留都不算活动——避免上次失败/放弃的 workflow 让重启 dsh 就弹面板）。
   * 窗口由 dashboard.activeWindowMin 控制（默认 30 分钟；0 = 不按时间过滤）。
   */
  isActive() {
    const st = this.state ?? {}
    const jobs = Object.values(st.jobs ?? {})
    if (jobs.some((j) => j.status === 'queued' || j.status === 'running')) return true
    if (jobs.some((j) => j.status === 'paused')) return true
    if (Object.keys(st.leases ?? {}).length > 0) return true
    if ((st.waiters ?? []).length > 0) return true
    if (Object.values(st.sessions ?? {}).some((s) => s.state === 'suspended' || s.state === 'granted')) return true
    const winMin = Number(this.config?.dashboard?.activeWindowMin ?? 30)
    const winMs = Number.isFinite(winMin) && winMin > 0 ? winMin * 60000 : 0
    const now = Date.now()
    return Object.values(st.workflows ?? {}).some((w) => {
      if (w.status !== 'ready' || !w.nextStepId) return false
      const next = (w.steps ?? []).find((s) => s.id === w.nextStepId)
      if (!next || next.status !== 'pending') return false
      if (winMs <= 0) return true
      const t = Date.parse(w.updatedAt ?? w.createdAt ?? 0) || 0
      return now - t <= winMs
    })
  }

  // ------------------------------------------------------------------ 声明 / 探测 / 登记
  /** 合并配置覆盖 + 声明项 → 能力规范对象（探测前）。 */
  _composeDecl(item) {
    const decl = typeof item === 'string' ? normalizeDeclaration(item) : normalizeDeclaration({ ...item })
    if (!decl) return null
    const cand = candidateFor(decl.id, this.config.candidates?.[decl.id])
    // 声明里显式给出的字段优先于候选默认
    const merged = {
      ...cand,
      ...decl,
      paths: decl.appPath ? [decl.appPath] : (decl.paths?.length ? decl.paths : cand.paths),
      ports: decl.ports?.length ? decl.ports : cand.ports,
      healthUrls: decl.healthUrls?.length ? decl.healthUrls : cand.healthUrls,
      bins: decl.bins?.length ? decl.bins : cand.bins,
      command: decl.command ?? cand.command ?? null,
      group: decl.group ?? cand.group ?? 'gpu',
    }
    return merged
  }

  /** 声明并探测一组能力，登记进 registry.json。 */
  async declareCapabilities(items, { source = 'tool' } = {}) {
    const list = (Array.isArray(items) ? items : [items]).filter(Boolean)
    const results = []
    const timeout = Number(this.config.probeTimeoutMs) || 1200
    for (const raw of list) {
      const decl = this._composeDecl(raw)
      if (!decl) { results.push({ id: String(raw?.id ?? raw), ok: false, error: '无法识别的能力 id' }); continue }
      decl.source = source
      const prev = this.registry.capabilities[decl.id]
      // 合并旧声明（用户可能分次声明同一能力的路径/端口）
      const probeTarget = {
        ...decl,
        paths: [...new Set([...(decl.paths ?? []), ...(prev?.appPath ? [prev.appPath] : []), ...(prev?.paths ?? [])])],
        ports: [...new Set([...(decl.ports ?? []), ...(prev?.port ? [Number(prev.port)] : [])])],
      }
      const probe = await probeCapability(probeTarget, { timeoutMs: timeout, prober: this.prober })
      const saved = upsertCapability(this.registry, decl, probe)
      results.push({
        id: saved.id,
        label: saved.label,
        declared: true,
        found: probe.found,
        healthy: probe.healthy,
        appPath: saved.appPath,
        port: saved.port,
        healthUrl: saved.healthUrl,
        evidence: probe.evidence,
      })
    }
    this._saveRegistry()
    return { ok: results.every((r) => r.ok !== false), capabilities: results }
  }

  /** 读取配置里的 declaredCapabilities 并登记（会话初始化调用；已登记过则默认不重复探测）。 */
  async declareFromConfig({ force = false } = {}) {
    const items = Array.isArray(this.config.declaredCapabilities) ? this.config.declaredCapabilities : []
    if (items.length === 0) return { ok: true, skipped: true, reason: 'config.declaredCapabilities 为空', capabilities: [] }
    if (!force && this.config.autoProbe === false) {
      // 不发探测，但仍登记声明（found 未知）
      for (const it of items) {
        const decl = this._composeDecl(it)
        if (!decl) continue
        if (this.registry.capabilities[decl.id]) continue
        upsertCapability(this.registry, decl, { found: false, healthy: false, appPath: decl.appPath ?? null, port: decl.port ?? null, healthUrl: decl.healthUrl ?? null, evidence: ['probe disabled'], checkedAt: nowIso() })
      }
      this._saveRegistry()
      return { ok: true, probed: false, capabilities: this.capabilityList() }
    }
    const res = await this.declareCapabilities(items, { source: 'config' })
    return { ...res, probed: true }
  }

  capabilityList() {
    return Object.values(this.registry.capabilities).map((c) => ({
      id: c.id, label: c.label, kind: c.kind, group: c.group, declared: c.declared,
      appPath: c.appPath ?? null, port: c.port ?? null, healthUrl: c.healthUrl ?? null,
      found: Boolean(c.probe?.found), healthy: Boolean(c.probe?.healthy),
      evidence: c.probe?.evidence ?? [], checkedAt: c.probe?.checkedAt ?? null,
    }))
  }

  leaseList() {
    return Object.entries(this.state.leases).map(([group, l]) => ({ group, ...l }))
  }

  // ------------------------------------------------------------------ 会话隔离（1.10.0）
  //  每个会话（及其子智能体，共享同一根会话）的编排互相独立：只能看到/操作自己会话的工作流、任务与挂起记录；
  //  资源租约/等待队列是全局的（同一互斥组仍严格串行），但只能释放本会话持有的租约。
  /** 会话作用域根：子智能体向上追溯根会话；占位符原样返回。 */
  sessionRoot(sessionId) {
    const id = String(sessionId ?? '').trim()
    if (!id) return ''
    if (id === 'current' || id === 'unknown') return id
    try { return String(this.rootSessionOf?.(id) || id) } catch { return id }
  }

  /** a、b 是否属于同一会话任务范围（根会话相同，且不是占位符）。 */
  ownsSession(a, b) {
    const ra = this.sessionRoot(a)
    const rb = this.sessionRoot(b)
    if (!ra || !rb || ra === 'current' || ra === 'unknown' || rb === 'current' || rb === 'unknown') return false
    return ra === rb
  }

  _ownsWorkflow(wf, sessionId) {
    if (!wf || !sessionId) return false
    return this.ownsSession(sessionId, wf.rootSessionId || wf.sessionId)
  }

  _ownsJob(job, sessionId) {
    if (!job || !sessionId) return false
    if (this.ownsSession(sessionId, job.sessionId)) return true
    if (job.rootSessionId && this.ownsSession(sessionId, job.rootSessionId)) return true
    return this._ownsWorkflow(this.state.workflows?.[job.workflowId], sessionId)
  }

  ownsWorkflow(workflowIdOrObj, sessionId) {
    const wf = typeof workflowIdOrObj === 'string' ? this.state.workflows?.[workflowIdOrObj] : workflowIdOrObj
    return this._ownsWorkflow(wf, sessionId)
  }

  ownsJob(job, sessionId) { return this._ownsJob(job, sessionId) }

  // ------------------------------------------------------------------ 工作流
  planWorkflow(goal, { sessionId = null, preferred = [], steps = null, requireSmoke = true } = {}) {
    const dynamic = Array.isArray(steps) && steps.length > 0
    const wf = dynamic
      ? buildDynamicWorkflow({ goal, registry: this.registry, sessionId, steps, requireSmoke })
      : buildWorkflow({ goal, registry: this.registry, sessionId, preferred })
    // 1.10.0：工作流记录根会话，供会话隔离判定（子智能体与父会话共享，其它会话互不可见/不可操作）
    if (sessionId && sessionId !== 'current' && sessionId !== 'unknown') {
      wf.rootSessionId = this.sessionRoot(sessionId)
    }
    this.state.workflows[wf.id] = wf
    this._saveState()
    return wf
  }

  updateWorkflow(workflowId, stepId, status, { note = null, sessionId = null } = {}) {
    const wf = this.state.workflows[workflowId]
    if (!wf) return { ok: false, error: `工作流 ${workflowId} 不存在` }
    if (sessionId && !this._ownsWorkflow(wf, sessionId)) {
      return { ok: false, status: 'wrong_session', error: `工作流 ${workflowId} 不属于当前会话（每个会话的编排互相独立；请在当前会话用 lrc_plan_workflow 新建/重新编排）` }
    }
    const r = applyStepUpdate(wf, stepId, status, { note, registry: this.registry })
    if (!r.ok) return r
    this._saveState()
    return { ...r, workflow: wf, text: renderWorkflow(wf) }
  }

  // ------------------------------------------------------------------ 运行态审计 / 资源预检
  /** 采样当前可用内存（可选 GPU，config.probeGpu=true 时调 nvidia-smi）；测试可注入 config.__resourcesProvider。 */
  async _sampleResources() {
    if (this.resourcesProvider) {
      try { return await this.resourcesProvider() } catch { /* 回退到真实采样 */ }
    }
    const totalRamMb = Math.round(os.totalmem() / 1048576)
    const freeRamMb = Math.round(os.freemem() / 1048576)
    let gpuFreeMb = null
    let gpuTotalMb = null
    if (this.config.probeGpu === true) {
      const g = await this._queryGpuMemory()
      gpuFreeMb = g.gpuFreeMb
      gpuTotalMb = g.gpuTotalMb
    }
    return { totalRamMb, freeRamMb, gpuFreeMb, gpuTotalMb }
  }

  /** 只读采样 nvidia-smi 空闲显存（用于恢复前确认显存已释放；失败返回 null 不拦）。 */
  async _queryGpuMemory() {
    try {
      const out = await new Promise((resolve, reject) => {
        execFile('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'],
          { timeout: 1500, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
      })
      const first = out.trim().split(/\r?\n/)[0]?.split(',').map((x) => Number(x.trim()))
      return {
        gpuFreeMb: first && Number.isFinite(first[0]) ? first[0] : null,
        gpuTotalMb: first && Number.isFinite(first[1]) ? first[1] : null,
      }
    } catch { return { gpuFreeMb: null, gpuTotalMb: null } }
  }

  /** 某个已登记能力此刻是否真的在运行（端口开放或健康检查通过）。 */
  async _probeRunning(cap) {
    const timeout = Math.min(Number(this.config.probeTimeoutMs) || 1200, 800)
    const ports = [...(cap.ports ?? [])]
    if (cap.port && !ports.includes(Number(cap.port))) ports.unshift(Number(cap.port))
    for (const p of ports) {
      if (await this.prober.tcp(p, timeout)) return { running: true, port: p, evidence: `tcp open 127.0.0.1:${p}` }
    }
    if (ports.length === 0) {
      const urls = [...new Set([cap.healthUrl, ...(cap.healthUrls ?? [])].filter(Boolean))]
      for (const u of urls) {
        const r = await this.prober.http(u, timeout)
        if (r?.ok) return { running: true, port: null, evidence: `http ok ${u}` }
      }
    }
    return { running: false }
  }

  /** 同组审计：租约表是插件内的账，但真实进程可能被 supervisor（如 serve.server）复活。
   *  返回同组仍在运行的其它能力（不含自己）。 */
  async _auditGroup(group, selfId) {
    const blockers = []
    for (const cap of Object.values(this.registry.capabilities)) {
      if (cap.id === selfId || !cap.declared) continue
      if ((cap.group ?? 'gpu') !== group) continue
      const r = await this._probeRunning(cap)
      if (r.running) {
        blockers.push({ capability: cap.id, label: cap.label, port: r.port, evidence: r.evidence, supervisorHint: cap.supervisorHint ?? null })
      }
    }
    return blockers
  }

  /** 实时刷新所有已声明能力的健康探测（供 lrc_status 显示真实运行态 / 漂移）。 */
  async refreshHealth() {
    const timeout = Math.min(Number(this.config.probeTimeoutMs) || 1200, 800)
    for (const cap of Object.values(this.registry.capabilities)) {
      if (!cap.declared) continue
      const target = {
        ...cap,
        paths: cap.appPath ? [cap.appPath] : (cap.paths ?? []),
        ports: cap.port ? [Number(cap.port)] : (cap.ports ?? []),
        healthUrls: cap.healthUrl ? [cap.healthUrl] : (cap.healthUrls ?? []),
      }
      try {
        const probe = await probeCapability(target, { timeoutMs: timeout, prober: this.prober })
        cap.probe = { ...(cap.probe ?? {}), ...probe }
        if (probe.appPath) cap.appPath = probe.appPath
        if (probe.port) cap.port = probe.port
      } catch { /* 单个失败继续 */ }
    }
    this._saveRegistry()
    return this.capabilityList()
  }

  // ------------------------------------------------------------------ 租约 / 挂起 / 恢复
  _groupOf(capId) {
    const cap = this.registry.capabilities[capId]
    return cap?.group ?? 'gpu'
  }

  _workflowStep(workflowId, stepId) {
    const wf = workflowId ? this.state.workflows[workflowId] : null
    const step = wf && stepId ? wf.steps.find((s) => s.id === stepId) : null
    return { wf, step }
  }

  _checkpoint(sessionId, { workflowId = null, stepId = null, reason = '', blockedBy = null } = {}) {
    const wf = workflowId ? this.state.workflows[workflowId] : null
    return {
      sessionId,
      workflowId: workflowId ?? wf?.id ?? null,
      currentStepId: stepId ?? wf?.nextStepId ?? null,
      goal: wf?.goal ?? null,
      completedSteps: (wf?.steps ?? []).filter((s) => s.status === 'done' || s.status === 'skipped').map((s) => s.id),
      pendingSteps: (wf?.steps ?? []).filter((s) => s.status === 'pending').map((s) => s.id),
      reason,
      blockedBy,
      savedAt: nowIso(),
    }
  }

  _wakeText(sessionId) {
    const s = this.state.sessions[sessionId]
    const wf = s?.checkpoint?.workflowId ? this.state.workflows[s.checkpoint.workflowId] : null
    const prefix = this.config.resumePrompt || '【本地资源调度台】资源已释放，请从上次挂起的进度继续执行。'
    const lines = [prefix]
    if (s?.checkpoint) {
      const cp = s.checkpoint
      lines.push(`- 会话：${sessionId}`)
      if (wf) lines.push(`- 工作流：${wf.id}（目标：${wf.goal}）`)
      if (cp.currentStepId) {
        const st = wf?.steps.find((x) => x.id === cp.currentStepId)
        lines.push(`- 继续步骤：${cp.currentStepId}${st ? `「${st.title}」[${st.capability}]` : ''}`)
      }
      if (cp.completedSteps?.length) lines.push(`- 已完成：${cp.completedSteps.join(', ')}`)
      lines.push(`- 下一步动作：调用 lrc_acquire { capability, workflowId${wf ? `: "${wf.id}"` : ''}, stepId${cp.currentStepId ? `: "${cp.currentStepId}"` : ''} }；返回 granted 后执行该步骤，完成后调用 lrc_update_workflow 标记 done。`)
    }
    return lines.join('\n')
  }

  async _wake(sessionId, text) {
    if (typeof this.wakeFn !== 'function') return { woken: false, error: 'no wake hook' }
    try {
      const res = await this.wakeFn(sessionId, text)
      return res ?? { woken: true }
    } catch (error) {
      return { woken: false, error: String(error?.message ?? error) }
    }
  }

  /** 1.10.1：非唤醒式通知（只把结果追加到会话上下文，不主动开启新一轮模型请求）。 */
  async _notify(sessionId, text) {
    if (typeof this.notifyFn !== 'function') return { delivered: false, woken: false, error: 'no notify hook' }
    try {
      const res = await this.notifyFn(sessionId, text)
      return res ?? { delivered: true, woken: false }
    } catch (error) {
      return { delivered: false, woken: false, error: String(error?.message ?? error) }
    }
  }

  /** 申请能力（互斥组内唯一持有）。被占用时挂起会话并保留检查点，加入等待队列。 */
  async acquire(capability, { sessionId = 'unknown', workflowId = null, stepId = null, waitMs = 0, reason = '' } = {}) {
    const capId = normalizeCapabilityId(capability)
    const cap = this.registry.capabilities[capId]
    if (!cap) {
      return { status: 'unavailable', capability: capId, reason: `能力 ${capId} 未声明`, boundary: `先声明并探测：lrc_declare_capabilities { capabilities: ["${capId}"] }` }
    }
    if (!cap.probe?.found) {
      return { status: 'unavailable', capability: capId, reason: `能力 ${capId} 未探测到应用`, boundary: cap.probe?.evidence?.length ? `探测证据：${cap.probe.evidence.join('; ')}` : '未找到应用位置，检查 appPath/端口' }
    }
    // 1.10.0 会话隔离 + 最小量测试闸门
    if (workflowId) {
      const wfGate = this.state.workflows[workflowId]
      if (!wfGate) {
        return { status: 'no_workflow', capability: capId, workflowId, boundary: `工作流 ${workflowId} 不存在；请在当前会话用 lrc_plan_workflow 编排` }
      }
      if (sessionId && sessionId !== 'unknown' && !this._ownsWorkflow(wfGate, sessionId)) {
        return { status: 'wrong_session', capability: capId, workflowId, boundary: `工作流 ${workflowId} 不属于当前会话（每个会话的编排互相独立，不能操作其它会话的工作流）；请用 lrc_plan_workflow 为当前会话编排步骤` }
      }
      const st = wfGate?.steps?.find((s) => s.id === stepId)
      if (st && st.phase !== 'smoke' && !gateOpen(wfGate)) {
        const g = computeGate(wfGate)
        return {
          status: 'smoke_required', capability: capId, workflowId, stepId, gate: g,
          boundary: g.status === 'missing_smoke'
            ? '缺少最小量测试步骤（phase: "smoke"）：先用 lrc_plan_workflow { goal, steps } 给一个 smoke 步骤并通过'
            : `最小量测试未通过（${g.done}/${g.total}${g.status === 'blocked' ? '，失败' : ''}）：先完成 smoke 步骤并 lrc_update_workflow done，才解锁正式（main）步骤`,
        }
      }
    }
    const group = cap.group ?? 'gpu'
    if (group === 'none' || group === null) {
      return { status: 'granted', capability: capId, group, sessionId, note: '该能力不参与互斥' }
    }
    const lease = this.state.leases[group]
    if (lease && lease.sessionId !== sessionId) {
      if (this.config.suspendOnConflict === false) {
        return { status: 'busy', capability: capId, group, blockedBy: { ...lease }, reason: `${group} 正被会话 ${lease.sessionId} 的能力 ${lease.capability} 占用` }
      }
      return this._park(sessionId, { capability: capId, group, workflowId, stepId, blockedBy: { sessionId: lease.sessionId, capability: lease.capability, group, since: lease.acquiredAt }, reason: reason || 'resource_busy', waitMs })
    }
    // 运行态审计：租约只是插件内的账；同组其它能力可能被 supervisor（serve.server 等）复活仍在运行。
    if (this.config.strictGroupAudit !== false) {
      const blockers = await this._auditGroup(group, capId)
      if (blockers.length > 0) {
        const desc = blockers.map((b) => `${b.capability}${b.port ? `(端口 ${b.port})` : ''}`).join('、')
        const hint = blockers.find((b) => b.supervisorHint)?.supervisorHint
        return {
          status: 'blocked_by_running',
          capability: capId,
          group,
          blockers,
          boundary: `同组能力仍在运行：${desc}。必须先真正停止它${hint ? `（${hint}）` : '（含其 supervisor）'}，确认端口关闭后再 lrc_acquire。`,
        }
      }
    }
    // 资源预检：内存/显存不足时提前拒绝，避免任务跑到中途才 OOM。
    const needRam = Number(cap.requiredFreeRamMb || 0)
    const needVram = Number(cap.requiredFreeVramMb || 0)
    if (needRam > 0 || needVram > 0) {
      const res = await this._sampleResources()
      const lack = []
      if (needRam > 0 && Number.isFinite(res.freeRamMb) && res.freeRamMb < needRam) {
        lack.push(`可用内存 ${(res.freeRamMb / 1024).toFixed(1)} GiB < 需要 ${(needRam / 1024).toFixed(1)} GiB`)
      }
      if (needVram > 0 && Number.isFinite(res.gpuFreeMb) && res.gpuFreeMb < needVram) {
        lack.push(`空闲显存 ${res.gpuFreeMb} MiB < 需要 ${needVram} MiB`)
      }
      if (lack.length > 0) {
        return {
          status: 'insufficient_resources',
          capability: capId,
          group,
          need: { ramMb: needRam, vramMb: needVram },
          have: { totalRamMb: res.totalRamMb ?? null, freeRamMb: res.freeRamMb ?? null, gpuFreeMb: res.gpuFreeMb ?? null },
          boundary: `资源不足：${lack.join('；')}。先释放占用（停止同组其它能力/程序，并确认自动重启机制不会把它拉起）后重试。`,
        }
      }
    }
    if (lease && lease.sessionId === sessionId) {
      // 同会话切换能力：释放旧能力租约后授予新能力（避免自己占两组）
      if (lease.capability !== capId) {
        this.state.leases[group] = { capability: capId, sessionId, workflowId: workflowId ?? lease.workflowId ?? null, stepId: stepId ?? null, acquiredAt: lease.acquiredAt, switchedAt: nowIso() }
      }
    } else {
      this.state.leases[group] = { capability: capId, sessionId, workflowId: workflowId ?? null, stepId: stepId ?? null, acquiredAt: nowIso() }
    }
    const { wf, step } = this._workflowStep(workflowId, stepId)
    if (step && step.status === 'pending') step.status = 'running'
    if (wf) wf.updatedAt = nowIso()
    // 同一会话解除之前的挂起
    const s = this.state.sessions[sessionId]
    if (s && s.state === 'suspended') { s.state = 'active'; s.resumedAt = nowIso() }
    this._saveState()
    return { status: 'granted', capability: capId, group, sessionId, workflowId: workflowId ?? null, stepId: stepId ?? null, acquiredAt: this.state.leases[group].acquiredAt }
  }

  async _park(sessionId, { capability, group, workflowId = null, stepId = null, blockedBy = null, reason = 'resource_busy', waitMs = 0 }) {
    const cp = this._checkpoint(sessionId, { workflowId, stepId, reason, blockedBy })
    this.state.sessions[sessionId] = { sessionId, state: 'suspended', reason, blockedBy, checkpoint: cp, suspendedAt: nowIso() }
    const wf = workflowId ? this.state.workflows[workflowId] : null
    if (wf) { wf.status = 'paused'; wf.nextStepId = stepId ?? wf.nextStepId; wf.updatedAt = nowIso() }
    if (!this.state.waiters.some((w) => w.sessionId === sessionId && w.capability === capability)) {
      this.state.waiters.push({ id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, sessionId, capability, group, workflowId, stepId, enqueuedAt: nowIso() })
    }
    this._saveState()
    // 可选短暂等待（默认 0：立即挂起，不阻塞会话）
    let waitMsLeft = Math.max(0, Math.min(Number(waitMs) || 0, 60000))
    while (waitMsLeft > 0) {
      await sleep(Math.min(300, waitMsLeft))
      waitMsLeft -= 300
      const l = this.state.leases[group]
      if (!l || l.sessionId === sessionId) {
        this.state.waiters = this.state.waiters.filter((w) => w.sessionId !== sessionId)
        return this.acquire(capability, { sessionId, workflowId, stepId, waitMs: 0, reason })
      }
    }
    return {
      status: 'suspended',
      capability, group, sessionId, workflowId, stepId,
      blockedBy,
      checkpoint: cp,
      queued: true,
      note: '会话已挂起并保留进度；占用方释放后会自动唤醒（或调用 lrc_resume_session 手动恢复）。',
    }
  }

  /** 释放租约；按队列把资源授予下一个等待者并唤醒其会话。 */
  async release({ sessionId = null, capability = null, workflowId = null, stepId = null } = {}) {
    const capId = capability ? normalizeCapabilityId(capability) : null
    const group = capId ? this._groupOf(capId) : null
    const released = []
    const callerRoot = sessionId ? this.sessionRoot(sessionId) : null
    for (const [g, l] of Object.entries(this.state.leases)) {
      if (group && g !== group) continue
      // 1.10.0：只允许释放本会话（含其子智能体）持有的租约，不能跨会话释放
      if (callerRoot && (!callerRoot || callerRoot === 'unknown' || this.sessionRoot(l.sessionId) !== callerRoot)) continue
      if (capId && l.capability !== capId) continue
      if (workflowId && l.workflowId !== workflowId) continue
      if (stepId && l.stepId !== stepId) continue
      if (!sessionId && !capId && !workflowId && !stepId) {
        // 无参数：拒绝隐式释放全部（防止误清空）
        continue
      }
      released.push({ group: g, ...l })
      delete this.state.leases[g]
      const wf = l.workflowId ? this.state.workflows[l.workflowId] : null
      const st = wf?.steps.find((s) => s.id === l.stepId)
      if (st && st.status === 'running') st.status = 'pending'
      const owner = this.state.sessions[l.sessionId]
      if (owner && (owner.state === 'granted' || owner.state === 'suspended')) {
        owner.state = 'active'
        owner.releasedAt = nowIso()
      }
    }
    if (released.length === 0) {
      const heldByOthers = sessionId && Object.values(this.state.leases).some((l) => this.sessionRoot(l.sessionId) !== callerRoot)
      return {
        ok: false, status: 'no_lease',
        error: heldByOthers
          ? '当前会话没有持有匹配的租约（资源正被其它会话占用，不能跨会话释放；等对方释放或结束其任务）'
          : '没有匹配的租约可释放（需要 capability 或 sessionId）',
      }
    }
    this._saveState()
    // 释放后复检：能力是否真的停了（supervisor 可能几秒内把引擎重新拉起，租约上却显示已释放）
    const stillRunning = []
    for (const rel of released) {
      const cap = this.registry.capabilities[rel.capability]
      if (!cap) continue
      const r = await this._probeRunning(cap)
      if (r.running) {
        stillRunning.push({ capability: rel.capability, port: r.port, evidence: r.evidence, supervisorHint: cap.supervisorHint ?? null })
      }
    }
    // 派发给等待者
    const grants = []
    for (const rel of released) {
      const idx = this.state.waiters.findIndex((w) => w.group === rel.group)
      if (idx === -1) continue
      const [w] = this.state.waiters.splice(idx, 1)
      const wcap = this.registry.capabilities[w.capability]
      if (!wcap || !wcap.probe?.found) {
        grants.push({ waiter: w, granted: false, reason: `能力 ${w.capability} 已不可用` })
        continue
      }
      this.state.leases[rel.group] = { capability: w.capability, sessionId: w.sessionId, workflowId: w.workflowId ?? null, stepId: w.stepId ?? null, acquiredAt: nowIso(), resumedFrom: 'queue' }
      const s = this.state.sessions[w.sessionId]
      if (s) { s.state = 'granted'; s.grantedAt = nowIso(); s.leaseGroup = rel.group }
      this._saveState()
      const text = this._wakeText(w.sessionId)
      const r = await this._wake(w.sessionId, text)
      if (s) { s.wakeAttemptAt = nowIso(); s.wakeOk = Boolean(r.woken); s.wakeError = r.error ?? null }
      this._saveState()
      grants.push({ waiter: w, granted: true, woken: Boolean(r.woken), wakeError: r.error ?? null })
    }
    return { ok: true, status: 'released', released, grants, stillRunning }
  }

  // ------------------------------------------------------------------ 委托执行（delegate）：停让位 → 跑任务 → 重启 → 唤醒
  /** 是否是 WSL 的 bash 启动器（WindowsApps\bash.exe / System32\bash.exe）——未装发行版时 execvpe(/bin/bash) failed，不能当 Git Bash 用。 */
  _isWslBash(p) {
    const s = String(p ?? '').replace(/\\/g, '/').toLowerCase()
    return /\/windowsapps\/bash(?:\.exe)?$/.test(s) || /\/windows\/(?:system32|syswow64)\/bash\.exe$/.test(s)
  }

  /** 命令规范化为数组（不经 shell）；'bash' 自动解析到 Git Bash 绝对路径（跳过 WSL 启动器）。 */
  _cmdArray(cmd) {
    let arr = null
    if (Array.isArray(cmd)) arr = cmd.map(String)
    else if (typeof cmd === 'string' && cmd.trim()) arr = cmd.trim().split(/\s+/)
    if (!arr || arr.length === 0) return null
    if (arr[0] === 'bash') {
      // 解析顺序：LRC_BASH_PATH → config.bashPath →（win32）PATH 中非 WSL 的 bash.exe → 由 git.exe 推断 Git 根目录
      // → 常见 Git 安装位置（Program Files / LocalAppData\Programs / scoop / 各磁盘 Program Files\Git）→ _whichSync 非 WSL bash
      const envBash = process.env.LRC_BASH_PATH
      if (envBash && existsSync(envBash)) return [envBash, ...arr.slice(1)]
      const cfgBash = this.config?.bashPath
      if (cfgBash && existsSync(cfgBash)) return [cfgBash, ...arr.slice(1)]
      if (process.platform === 'win32') {
        const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean)
        for (const d of dirs) {
          const p = join(d, 'bash.exe')
          try { if (existsSync(p) && !this._isWslBash(p)) return [p, ...arr.slice(1)] } catch { /* ignore */ }
        }
        // PATH 里的 git.exe（<Git>/cmd/git.exe）→ <Git>/bin/bash.exe
        for (const d of dirs) {
          try {
            const g = join(d, 'git.exe')
            if (!existsSync(g)) continue
            const root = dirname(dirname(g))
            for (const rel of ['bin/bash.exe', 'usr/bin/bash.exe']) {
              const p = join(root, rel)
              if (existsSync(p)) return [p, ...arr.slice(1)]
            }
          } catch { /* ignore */ }
        }
        const roots = [
          process.env.ProgramFiles,
          process.env['ProgramFiles(x86)'],
          process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
          process.env.USERPROFILE && join(process.env.USERPROFILE, 'scoop', 'apps', 'git', 'current'),
        ].filter(Boolean)
        for (const root of roots) {
          for (const rel of ['Git/bin/bash.exe', 'Git/usr/bin/bash.exe', 'bin/bash.exe', 'usr/bin/bash.exe']) {
            const p = join(root, rel)
            try { if (existsSync(p)) return [p, ...arr.slice(1)] } catch { /* ignore */ }
          }
        }
        // 装在非系统盘的 Git for Windows（Program Files 可能在任何盘）
        for (const drv of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
          for (const rel of ['Program Files/Git/bin/bash.exe', 'Program Files/Git/usr/bin/bash.exe']) {
            const p = `${drv}:/${rel}`
            try { if (existsSync(p)) return [p, ...arr.slice(1)] } catch { /* ignore */ }
          }
        }
      }
      const onPath = this._whichSync ? this._whichSync('bash') : null
      if (onPath && !(process.platform === 'win32' && this._isWslBash(onPath))) return [onPath, ...arr.slice(1)]
      return arr
    }
    return arr
  }

  /** 在 PATH 中解析可执行程序（不执行），找不到返回 null。 */
  _whichSync(program) {
    if (!program) return null
    if (/[\\/]/.test(program)) {
      try { return existsSync(program) ? program : null } catch { return null }
    }
    const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((s) => s.trim().toLowerCase()).filter(Boolean)
    const hasExt = /\.[A-Za-z0-9]+$/.test(program)
    const names = hasExt ? [program] : [program, ...exts.map((e) => program + e)]
    const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean)
    for (const d of dirs) {
      for (const n of names) {
        try { if (existsSync(join(d, n))) return join(d, n) } catch { /* ignore */ }
      }
    }
    return null
  }

  /** 静态检查一条命令（不执行）：程序能否解析、参数里的脚本/文件是否存在。 */
  _checkCommand(cmdArr, cwd = null) {
    const arr = this._cmdArray(cmdArr)
    if (!arr) return null
    const program = arr[0]
    const resolved = this._whichSync(program)
    const issues = []
    if (!resolved) issues.push(`找不到可执行程序：${program}`)
    else if (program === 'bash' && process.platform === 'win32' && this._isWslBash(resolved)) {
      issues.push(`bash 解析到 WSL 启动器（${resolved}），未装 WSL 发行版时会报 execvpe(/bin/bash) failed：请配置 LRC_BASH_PATH 或插件 config.bashPath 指向 Git Bash，或改用 python/powershell 脚本`)
    }
    const files = []
    for (const a of arr.slice(1)) {
      const isSwitch = /^[-/][A-Za-z][A-Za-z0-9-]*$/.test(a)
      const startsLikePath = /^(?:[A-Za-z]:[\\/]|\/|\.{1,2}[\\/]|[\\/])/.test(a)
      const looksLikeCode = /[\s()=;{}]/.test(a) && !startsLikePath
      // 只校验“脚本文件”参数（.ps1/.sh/.py/.bat/.cmd/.js/.mjs），避免把日志/临时文件或 -e 代码误报为缺失
      const isScript = /\.(ps1|sh|py|bat|cmd|js|mjs)$/i.test(a)
      if (isSwitch || looksLikeCode || !isScript) continue
      const candidates = [a]
      if (cwd && !/^[A-Za-z]:[\\/]/.test(a) && !a.startsWith('/') && !a.startsWith('\\')) candidates.push(join(cwd, a))
      const found = candidates.find((p) => { try { return existsSync(p) } catch { return false } }) ?? null
      files.push({ path: a, exists: Boolean(found), resolved: found })
      if (!found) issues.push(`文件不存在：${a}${candidates.length > 1 ? `（或 ${candidates[1]}）` : ''}`)
    }
    return { command: arr, program, resolved, files, issues }
  }

  /** 校验已声明能力（或指定子集）的 stop/start/run/smoke 命令是否静态可解析；不执行任何命令。 */
  validateCommands(capIds = null) {
    const out = []
    for (const [cid, cap] of Object.entries(this.registry.capabilities ?? {})) {
      if (!cap.declared) continue
      if (Array.isArray(capIds) && capIds.length > 0 && !capIds.includes(cid)) continue
      const entry = { capability: cid, appPath: cap.appPath ?? null, checks: {}, issues: [] }
      const cwd = cap.runCwd || cap.appPath || null
      for (const [field, cwdOverride] of [['stopCommand', cap.stopCwd], ['startCommand', cap.startCwd], ['runCommand', cwd], ['smokeCommand', cwd]]) {
        const arr = this._cmdArray(cap[field])
        if (!arr) continue
        const ck = this._checkCommand(arr, cwdOverride ?? cwd)
        entry.checks[field] = ck
        for (const i of ck.issues) entry.issues.push(`${field}: ${i}`)
      }
      entry.ok = entry.issues.length === 0
      out.push(entry)
    }
    return { ok: out.every((e) => e.ok), capabilities: out }
  }

  _spawnStage(cmdArr, { cwd = null, env = {}, timeoutSec = 600, logFile, onSpawn = null }) {
    return new Promise((resolve) => {
      const t0 = Date.now()
      let tail = ''
      let settled = false
      let out = null
      let timer = null
      let closeTimer = null
      let forceTimer = null
      let timedOut = false
      let child = null
      const timeoutSecN = Number(timeoutSec) || 0
      const timeoutError = `命令执行超时（${timeoutSecN}s）`
      try {
        mkdirSync(dirname(logFile), { recursive: true })
        out = createWriteStream(logFile, { flags: 'a' })
      } catch { /* 无日志文件也继续执行 */ }
      const finish = (r) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (closeTimer) clearTimeout(closeTimer)
        if (forceTimer) clearTimeout(forceTimer)
        try { out?.end() } catch {}
        // 1.9.1：主进程退出后若后台子进程仍持有 stdio 管道（见下），主动销毁流避免句柄泄漏
        try { child?.stdout?.destroy?.() } catch { /* ignore */ }
        try { child?.stderr?.destroy?.() } catch { /* ignore */ }
        resolve({ ...r, logFile, durationMs: Date.now() - t0, tail })
      }
      try {
        child = spawn(cmdArr[0], cmdArr.slice(1), {
          cwd: cwd && existsSync(cwd) ? cwd : undefined,
          env: { ...process.env, PYTHONUTF8: '1', ...env },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (e) {
        finish({ code: null, error: String(e?.message ?? e) })
        return
      }
      try { onSpawn?.(child) } catch { /* ignore */ }
      const onData = (buf) => {
        try { out?.write(buf) } catch {}
        tail = (tail + String(buf)).slice(-8000)
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', (e) => finish({ code: null, error: String(e?.message ?? e) }))
      // 1.9.1：不再只等 stdio 全部关闭的 'close'——startCommand 常常启动后台服务/守护进程（例如批处理里
      //        Start-Process 后 pause），后台子进程会继承并一直持有 stdout/stderr 管道，导致主脚本早已退出
      //        但 'close' 永远不触发 → 卡到 startTimeout 被强杀 → 误判“重启失败、端口未开放”，进而唤醒会话
      //        后模型请求 ECONNREFUSED。改为：主进程 'exit' 后最多再等 600ms 收尾输出就结束本阶段。
      child.on('exit', (code, signal) => {
        if (settled || closeTimer) return
        closeTimer = setTimeout(() => finish({ code, signal, stdioHeldByChild: true, ...(timedOut ? { timedOut: true, error: timeoutError } : {}) }), 600)
        if (typeof closeTimer.unref === 'function') closeTimer.unref()
      })
      child.on('close', (code, signal) => {
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
        finish(timedOut ? { code, signal, timedOut: true, error: timeoutError } : { code, signal })
      })
      if (timeoutSecN > 0) {
        timer = setTimeout(() => {
          timedOut = true
          // 1.8.0：超时结束整个进程树（bash -lc 包装时只杀 bash 会留下 python/accelerate 孙进程占显存）
          const pids = child?.pid ? [child.pid] : []
          for (const pid of pids) void this._killProcessTree(pid)
          // 1.9.1：进程树结束后若仍有孙进程持有管道导致 close 不来，最多 3s 后强制收尾
          forceTimer = setTimeout(() => finish({ code: null, signal: 'SIGKILL', error: timeoutError, timedOut: true }), 3000)
          if (typeof forceTimer.unref === 'function') forceTimer.unref()
        }, timeoutSecN * 1000)
        if (typeof timer.unref === 'function') timer.unref()
      }
    })
  }

  async _waitStopped(cap, timeoutSec) {
    const deadline = Date.now() + Math.max(0, Number(timeoutSec) || 0) * 1000
    for (;;) {
      const r = await this._probeRunning(cap)
      if (!r.running) return true
      if (Date.now() >= deadline) return false
      await sleep(500)
    }
  }

  async _waitHealthy(cap, timeoutSec) {
    const deadline = Date.now() + Math.max(0, Number(timeoutSec) || 0) * 1000
    for (;;) {
      const r = await this._probeRunning(cap)
      if (r.running) return true
      if (Date.now() >= deadline) return false
      await sleep(700)
    }
  }

  // ------------------------------------------------------------------ 1.8.0 暂停 / 恢复
  _pauseCfg() { return this.config.pause ?? {} }

  /** 执行前命令准备：调用内置适配器（如检测到 musubi-tuner 训练命令时修正 --resume 预算并追加定期检查点参数；其它命令原样执行，可用 resumeCommand 模板接入自定义续跑）。 */
  _prepareInitialCommand(job, cap) {
    const arr = this._cmdArray(job.command ?? cap?.runCommand)
    if (!arr) return { command: job.command ?? null, notes: [] }
    const cwd = job.cwd || cap?.runCwd || cap?.appPath || null
    const notes = []
    let out = arr
    // 通用开关：pause.builtinAdapters !== false 才启用内置适配器（当前仅 musubi-tuner 识别）
    const adaptersOn = this._pauseCfg().builtinAdapters !== false
    const adj = adaptersOn ? adjustInitialResumeCommand({ command: out, cwd }) : { adjusted: false, command: out, note: null }
    if (adj.adjusted && adj.command) {
      out = this._cmdArray(adj.command) ?? adj.command
      notes.push(adj.note)
    }
    const aug = this._augmentCommand(out)
    if (aug.added?.length) {
      out = this._cmdArray(aug.command) ?? aug.command
      notes.push(`已自动追加可暂停的定期检查点参数：${aug.added.join(' ')}`)
    }
    return {
      command: out,
      notes,
      progressBase: adj.adjusted ? adj.progressBase : null,
      progressBaseEpochs: adj.adjusted ? (adj.progressBaseEpochs ?? 0) : null,
      progressTotal: adj.adjusted ? adj.totalSteps : null,
      stepsPerEpoch: adj.resumeState?.stepsPerEpoch ?? null,
    }
  }

  _augmentCommand(cmd) {
    const pcfg = this._pauseCfg()
    if (pcfg.builtinAdapters === false || pcfg.autoCheckpoint === false) return { command: cmd, added: [] }
    return augmentCheckpointArgs(cmd, {
      everySteps: Number(pcfg.checkpointEverySteps ?? 20),
      keep: Number(pcfg.checkpointKeep ?? 1),
    })
  }

  /** 按监听端口找 PID（恢复前清理用户/其它会话临时启动的同组能力进程）。 */
  _pidsOnPort(port) {
    const p = Number(port)
    if (!Number.isFinite(p) || p <= 0) return Promise.resolve([])
    return new Promise((resolve) => {
      if (process.platform === 'win32') {
        execFile('netstat', ['-ano', '-p', 'tcp'], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          if (err) return resolve([])
          const pids = new Set()
          for (const line of String(stdout).split(/\r?\n/)) {
            const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line)
            if (!m || Number(m[1]) !== p) continue
            const pid = Number(m[2])
            if (pid > 4) pids.add(pid)
          }
          resolve([...pids])
        })
        return
      }
      execFile('lsof', ['-ti', `tcp:${p}`, '-sTCP:LISTEN'], { timeout: 5000 }, (err, stdout) => {
        resolve(!err && stdout ? String(stdout).split(/\s+/).map(Number).filter((n) => n > 0) : [])
      })
    })
  }

  /** 恢复前自动清理同组占用资源的能力：有 stopCommand 用它；没有则按声明端口结束进程树。 */
  async _cleanupGroupForResume(job, cap, group) {
    const cfg = this.config.delegate ?? {}
    const logDir = join(this.dataDir, 'jobs')
    const cleaned = []
    const audit = await this._auditGroup(group, cap.id)
    for (const b of audit) {
      const bcap = this.registry.capabilities[b.capability] ?? {}
      const stopCmd = this._cmdArray(bcap.stopCommand)
      let res
      if (stopCmd) {
        const r = await this._spawnStage(stopCmd, {
          cwd: bcap.stopCwd ?? null, env: bcap.stopEnv ?? {},
          timeoutSec: Number(cfg.stopTimeoutSec ?? bcap.stopTimeoutSec ?? 120),
          logFile: join(logDir, `${job.id}.resume-stop.${b.capability}.log`),
        })
        const closed = await this._waitStopped(bcap, Number(cfg.stopWaitSec ?? 20))
        res = { capability: b.capability, method: 'stopCommand', code: r.code, error: r.error ?? null, ok: closed }
        if (!closed) res.error = `stopCommand 后端口仍开放（可能有 supervisor 自动拉起）`
      } else {
        const ports = new Set()
        for (const p of [b.port, bcap.port, ...(bcap.ports ?? [])]) { if (p != null && Number.isFinite(Number(p))) ports.add(Number(p)) }
        const pids = new Set()
        for (const p of ports) for (const pid of await this._pidsOnPort(p)) pids.add(pid)
        if (pids.size === 0) {
          res = { capability: b.capability, method: 'port_kill', pids: [], ok: false, error: `端口 ${[...ports].join('/')} 在监听但找不到 PID（可能权限不足）` }
        } else {
          for (const pid of pids) await this._killProcessTree(pid)
          const closed = await this._waitStopped(bcap, Number(cfg.stopWaitSec ?? 20))
          res = { capability: b.capability, method: 'port_kill', pids: [...pids], ok: closed, error: closed ? null : '结束进程后端口仍开放' }
        }
      }
      cleaned.push(res)
      if (!res.ok) {
        const why = `${b.capability}（${res.method}${res.error ? `：${res.error}` : ''}）`
        return { ok: false, cleaned, blockers: [b], error: `无法自动停止占用资源的 ${why}；请手动关闭它（或在能力声明里给它配置 stopCommand）后重试恢复` }
      }
    }
    const still = await this._auditGroup(group, cap.id)
    if (still.length > 0) {
      return { ok: false, cleaned, blockers: still, error: `清理后仍有同组能力在运行：${still.map((x) => x.capability).join('、')}；请手动关闭后重试恢复` }
    }
    return { ok: true, cleaned }
  }

  /** 恢复前校验内存/显存（等待片刻让被结束进程的显存释放；不足则明确报出）。 */
  async _checkResumeMemory(cap) {
    const needRam = Number(cap?.requiredFreeRamMb || 0)
    const needVram = Number(cap?.requiredFreeVramMb || 0)
    let last = { freeRamMb: null, gpuFreeMb: null, lack: [] }
    for (let i = 0; i < 4; i++) {
      const res = await this._sampleResources()
      let gpuFree = Number.isFinite(res.gpuFreeMb) ? res.gpuFreeMb : null
      if (needVram > 0 && gpuFree == null) gpuFree = (await this._queryGpuMemory()).gpuFreeMb
      const lack = []
      if (needRam > 0 && Number.isFinite(res.freeRamMb) && res.freeRamMb < needRam) {
        lack.push(`可用内存 ${(res.freeRamMb / 1024).toFixed(1)} GiB < 需要 ${(needRam / 1024).toFixed(1)} GiB`)
      }
      if (needVram > 0 && gpuFree != null && gpuFree < needVram) {
        lack.push(`空闲显存 ${gpuFree} MiB < 需要 ${needVram} MiB`)
      }
      last = { freeRamMb: res.freeRamMb ?? null, gpuFreeMb: gpuFree, lack }
      if (lack.length === 0) return { ok: true, ...last }
      if (i < 3) await sleep(700)
    }
    return { ok: false, ...last, error: `清理后资源仍不足：${last.lack.join('；')}（如有其它程序占用显存/内存/资源，请先关闭后重试恢复）` }
  }

  /** 暂停收尾：释放租约、记录进度与最新检查点、标记 job/step/workflow 为 paused；不重启被停能力（保持资源空闲）。 */
  async _finalizePaused(job, { queued = false } = {}) {
    const wf = this.state.workflows[job.workflowId]
    const step = wf?.steps?.find((s) => s.id === job.stepId)
    const cap = this.registry.capabilities[job.capability]
    const stoppedAt = nowIso()
    for (const [g, l] of Object.entries(this.state.leases ?? {})) {
      if (!l) continue
      if (l.delegatedJobId === job.id || (l.workflowId === job.workflowId && l.stepId === job.stepId && l.sessionId === job.sessionId)) delete this.state.leases[g]
    }
    let progress = null
    let localProg = null
    if (!queued) {
      const log = readTailFile(join(this.dataDir, 'jobs', `${job.id}.run.log`), 16000)
      localProg = parseLastProgress(log?.text ?? '')
      const base = Number(job.progressBase ?? 0)
      const localTotal = localProg?.total != null ? Number(localProg.total) : null
      const total = job.progressTotal ?? (localTotal ? base + localTotal : null)
      if (total != null) job.progressTotal = total
      const cur = localProg?.current != null ? base + Number(localProg.current) : null
      progress = {
        current: cur,
        total,
        elapsedSec: localProg?.elapsedSec ?? null,
        etaSec: localProg?.etaSec ?? null,
        secPerIt: localProg?.secPerIt ?? null,
        loss: localProg?.loss ?? null,
        extra: localProg?.extra ?? null,
        lastLine: localProg?.lastLine ?? null,
        logFile: `${job.id}.run.log`,
        logAgeSec: log ? Math.max(0, Math.round((Date.now() - log.mtimeMs) / 1000)) : null,
      }
    }
    const attemptStartMs = Date.parse(job.attemptStartedAt ?? job.startedAt ?? 0) || 0
    const totalHint = job.progressTotal ?? progress?.total ?? null
    let checkpoint = { kind: 'none', path: null, steps: null, totalSteps: totalHint }
    if (!queued) {
      try {
        checkpoint = discoverCheckpoint({
          command: job.command,
          cwd: job.cwd || cap?.runCwd || cap?.appPath || null,
          afterMs: attemptStartMs > 0 ? attemptStartMs - 250 : 0,
          baseSteps: Number(job.progressBase ?? 0),
          baseEpochs: Number(job.progressBaseEpochs ?? 0),
          progress: localProg && localProg.total != null ? { current: localProg.current, total: localProg.total } : null,
          totalStepsHint: totalHint,
          stepsPerEpochHint: job.stepsPerEpoch ?? null,
        })
      } catch { /* ignore */ }
      if (checkpoint.stepsPerEpoch) job.stepsPerEpoch = checkpoint.stepsPerEpoch
      if (job.progressTotal == null && checkpoint.totalSteps != null) job.progressTotal = checkpoint.totalSteps
    }
    const restoreCaps = [...new Set(job.restoreCaps ?? [])]
    job.pause = {
      requestedAt: job.pauseRequested?.at ?? null,
      stoppedAt,
      reason: job.pauseRequested?.reason ?? 'user_requested',
      queued: Boolean(queued),
      progress,
      checkpoint,
      restoreCaps,
      attemptStartedAt: job.attemptStartedAt ?? job.startedAt ?? null,
    }
    job.pauseRequested = null
    job.status = 'paused'
    job.stage = 'paused'
    job.pausedAt = stoppedAt
    job.finishedAt = null
    if (step) {
      step.status = 'paused'
      step.pausedAt = stoppedAt
      step.note = progress?.current != null && progress?.total
        ? `已暂停：进度 ${progress.current}/${progress.total} 步（${((progress.current / progress.total) * 100).toFixed(1)}%），占用资源已释放，可恢复`
        : '已暂停：占用资源已释放，可恢复'
      step.updatedAt = stoppedAt
    }
    if (wf) {
      wf.status = 'paused'
      wf.updatedAt = stoppedAt
      if (step) wf.nextStepId = step.id
    }
    this._saveState()
    return { progress, checkpoint }
  }

  _pauseResult(job) {
    const p = job.pause ?? {}
    const pr = p.progress ?? null
    const ck = p.checkpoint ?? { kind: 'none' }
    const parts = [`已暂停任务 ${job.id}（步骤 ${job.stepId}）`]
    if (pr && pr.current != null && pr.total) parts.push(`进度 ${pr.current}/${pr.total} 步`)
    if (ck.kind !== 'none' && ck.path) parts.push(`检查点 ${basename(ck.path)}${ck.steps != null ? `（第 ${ck.steps} 步）` : ''}`)
    else if (!p.queued) parts.push('未找到可用检查点，恢复时会从头重跑该步骤')
    parts.push('已停止任务进程并释放占用资源；查看完效果后点「恢复任务」或调用 lrc_resume_task')
    return { ok: true, status: 'paused', jobId: job.id, workflowId: job.workflowId, stepId: job.stepId, progress: pr, checkpoint: ck, message: parts.join('；') }
  }

  /** 暂停正在执行/排队的委托任务：记录进度与检查点，结束进程树并释放占用资源。 */
  async pauseJob({ jobId = null, workflowId = null, stepId = null, reason = 'user_requested', sessionId = null } = {}) {
    const jobs = Object.values(this.state.jobs ?? {})
    const scoped = Boolean(sessionId)
    const inScope = (j) => !scoped || this._ownsJob(j, sessionId)
    let job = null
    if (jobId) {
      job = this.state.jobs[jobId] ?? null
      if (job && !inScope(job)) {
        return { ok: false, status: 'wrong_session', jobId, message: `任务 ${jobId} 属于其它会话；每个会话的任务互相独立，当前会话不能暂停它（请到原会话或状态面板操作）` }
      }
    } else if (workflowId) {
      const wfWanted = this.state.workflows[workflowId]
      if (wfWanted && scoped && !this._ownsWorkflow(wfWanted, sessionId)) {
        return { ok: false, status: 'wrong_session', workflowId, message: `工作流 ${workflowId} 不属于当前会话，不能暂停其它会话的任务` }
      }
      const list = jobs.filter((j) => j.workflowId === workflowId && (stepId ? j.stepId === stepId : true) && (j.status === 'running' || j.status === 'queued'))
      job = list.length ? list[list.length - 1] : null
    } else {
      const active = jobs.filter((j) => (j.status === 'running' || j.status === 'queued') && inScope(j))
      const running = active.filter((j) => j.status === 'running')
      const queued = active.filter((j) => j.status === 'queued')
      job = running.length ? running[running.length - 1] : (queued.length ? queued[queued.length - 1] : null)
    }
    if (!job) {
      const paused = jobs.filter((j) => j.status === 'paused' && inScope(j))
      if (paused.length) {
        const p = paused[paused.length - 1]
        return { ok: false, status: 'already_paused', jobId: p.id, message: `当前会话没有运行中的任务；本会话已有暂停任务 ${p.id} 等待恢复` }
      }
      const otherActive = scoped && jobs.some((j) => !inScope(j) && (j.status === 'running' || j.status === 'queued'))
      return {
        ok: false, status: 'no_running_job',
        message: otherActive
          ? '当前会话没有正在执行或排队的委托任务（其它会话有任务在运行，但会话互相独立，当前会话不能暂停它们）'
          : '当前会话没有正在执行或排队的委托任务可暂停',
      }
    }
    if (job.status === 'paused') return { ok: false, status: 'already_paused', jobId: job.id, message: `任务 ${job.id} 已处于暂停状态` }
    if (job.status !== 'running' && job.status !== 'queued') {
      return { ok: false, status: 'not_active', jobId: job.id, message: `任务 ${job.id} 当前状态 ${job.status}，无法暂停` }
    }
    job.pauseRequested = { at: nowIso(), reason: String(reason || 'user_requested') }
    if (job.status === 'queued') {
      this._cancelAfterTurn(job.sessionId)
      await this._finalizePaused(job, { queued: true })
      return this._pauseResult(job)
    }
    job.stage = 'pausing'
    this._saveState()
    const proc = this.activeProcs.get(job.id)
    const killedPid = proc?.pid ?? null
    if (killedPid) await this._killProcessTree(killedPid)
    const waitMs = Math.max(3000, Number(this._pauseCfg().waitSec ?? 30) * 1000)
    const deadline = Date.now() + waitMs
    for (;;) {
      const cur = this.state.jobs[job.id]
      if (!cur || cur.status === 'paused' || cur.status === 'succeeded' || cur.status === 'failed') break
      if (Date.now() >= deadline) break
      await sleep(100)
    }
    const cur = this.state.jobs[job.id]
    if (cur?.status === 'paused') return { ...this._pauseResult(cur), killedPid }
    if (cur?.status === 'succeeded' || cur?.status === 'failed') {
      return { ok: false, status: 'finished_before_pause', jobId: job.id, jobStatus: cur.status, message: `任务在暂停生效前已自行结束（${cur.status}）；未执行暂停` }
    }
    if (proc?.pid) await this._killProcessTree(proc.pid)
    return { ok: false, status: 'pause_timeout', jobId: job.id, message: `等待任务停止超时（>${Math.round(waitMs / 1000)}s）；请检查是否有残留进程后重试` }
  }

  /** 恢复已暂停的委托任务：清理同组占用资源的能力 → 校验资源 → 从最近检查点/自定义 resumeCommand 续跑。 */
  async resumePausedJob({ jobId = null, workflowId = null, stepId = null, reason = 'user_requested', sessionId = null } = {}) {
    const jobs = Object.values(this.state.jobs ?? {})
    const scoped = Boolean(sessionId)
    const inScope = (j) => !scoped || this._ownsJob(j, sessionId)
    const active = jobs.find((j) => j.status === 'queued' || j.status === 'running')
    if (active) {
      if (scoped && !inScope(active)) {
        return { ok: false, status: 'busy', message: '已有其它会话的任务在运行/排队；等它结束或暂停后再恢复当前会话的任务' }
      }
      return { ok: false, status: 'busy', jobId: active.id, message: `已有任务在运行/排队（${active.id} · 步骤 ${active.stepId}）；等它结束或先暂停后再恢复` }
    }
    let job = null
    if (jobId) {
      job = this.state.jobs[jobId] ?? null
      if (job && !inScope(job)) {
        return { ok: false, status: 'wrong_session', jobId, message: `任务 ${jobId} 属于其它会话；每个会话的任务互相独立，当前会话不能恢复它` }
      }
    } else {
      if (workflowId && scoped) {
        const wfWanted = this.state.workflows[workflowId]
        if (wfWanted && !this._ownsWorkflow(wfWanted, sessionId)) {
          return { ok: false, status: 'wrong_session', workflowId, message: `工作流 ${workflowId} 不属于当前会话，不能恢复其它会话的任务` }
        }
      }
      const paused = jobs.filter((j) => j.status === 'paused' && inScope(j) && (!workflowId || j.workflowId === workflowId) && (!stepId || j.stepId === stepId))
      paused.sort((a, b) => Date.parse(b.pausedAt ?? b.pause?.stoppedAt ?? b.createdAt ?? 0) - Date.parse(a.pausedAt ?? a.pause?.stoppedAt ?? a.createdAt ?? 0))
      job = paused[0] ?? null
    }
    if (!job) {
      const otherPaused = scoped && jobs.some((j) => j.status === 'paused' && !inScope(j))
      return {
        ok: false, status: 'no_paused_job',
        message: otherPaused
          ? '当前会话没有已暂停的任务（其它会话有暂停任务，属于各自会话，不能跨会话恢复）'
          : '当前会话没有已暂停的任务可恢复',
      }
    }
    if (job.status !== 'paused') return { ok: false, status: 'not_paused', jobId: job.id, message: `任务 ${job.id} 当前状态 ${job.status}，不是暂停状态` }
    const cap = this.registry.capabilities[job.capability]
    if (!cap || !cap.declared) return { ok: false, status: 'unavailable', jobId: job.id, message: `能力 ${job.capability} 已不在登记表，无法恢复` }
    const wf = this.state.workflows[job.workflowId]
    const step = wf?.steps?.find((s) => s.id === job.stepId)
    if (!wf) return { ok: false, status: 'no_workflow', jobId: job.id, message: `工作流 ${job.workflowId} 不存在，无法恢复` }
    const group = cap.group ?? 'gpu'
    const lease = this.state.leases[group]
    if (lease && lease.sessionId !== job.sessionId) {
      return { ok: false, status: 'busy', jobId: job.id, message: `[${group}] 正被会话 ${lease.sessionId} 的能力 ${lease.capability} 占用，无法恢复` }
    }
    let pause = job.pause ?? {}
    let ck = pause.checkpoint ?? { kind: 'none', path: null, steps: null }
    const cmdCwd = job.cwd || cap?.runCwd || cap?.appPath || null
    // 1.10.4：暂停时没识别到检查点（旧版本不识别该框架，或暂停后才把备份检查点放回输出目录）→ 恢复前重新发现一次
    if (!ck || ck.kind === 'none' || ck.steps == null) {
      try {
        const again = discoverCheckpoint({
          command: job.command,
          cwd: cmdCwd,
          afterMs: 0,
          baseSteps: 0,
          progress: pause.progress && pause.progress.total ? { current: pause.progress.current, total: pause.progress.total } : null,
          totalStepsHint: job.progressTotal ?? pause.progress?.total ?? null,
        })
        if (again && again.kind !== 'none' && again.steps != null) {
          ck = again
          pause = { ...pause, checkpoint: again }
          job.pause = pause
        }
      } catch { /* ignore */ }
    }
    const plan = buildResumePlan({
      command: job.command,
      checkpoint: ck,
      totalSteps: job.progressTotal ?? pause.progress?.total ?? ck.totalSteps ?? null,
      overrideCommand: step?.resumeCommand ?? cap.resumeCommand ?? null,
      cwd: cmdCwd,
    })
    if (plan.strategy === 'completed') {
      return { ok: false, status: 'already_complete', jobId: job.id, message: `检查点已覆盖全部步数（${ck.steps}/${plan.totalSteps}），无需继续执行；可在会话里用 lrc_update_workflow 标记步骤 done` }
    }
    const cleanup = await this._cleanupGroupForResume(job, cap, group)
    if (!cleanup.ok) {
      return { ok: false, status: 'cleanup_failed', jobId: job.id, error: cleanup.error, message: cleanup.error, cleaned: cleanup.cleaned, blockers: cleanup.blockers ?? [] }
    }
    const mem = await this._checkResumeMemory(cap)
    if (!mem.ok) {
      return {
        ok: false, status: 'insufficient_resources', jobId: job.id, error: mem.error, message: mem.error,
        need: { ramMb: Number(cap.requiredFreeRamMb || 0), vramMb: Number(cap.requiredFreeVramMb || 0) },
        have: { freeRamMb: mem.freeRamMb, gpuFreeMb: mem.gpuFreeMb }, cleaned: cleanup.cleaned,
      }
    }
    let cmd = plan.command
    if (plan.strategy !== 'restart') {
      const aug = this._augmentCommand(cmd)
      if (aug.added?.length) cmd = aug.command
    }
    const restoreCaps = [...new Set([...(pause.restoreCaps ?? []), ...(job.restoreCaps ?? [])])]
    const resumeAt = nowIso()
    job.pauseHistory = [...(job.pauseHistory ?? []), { ...pause, resumedAt: resumeAt, strategy: plan.strategy, cleaned: cleanup.cleaned }]
    job.lastPause = pause
    delete job.pause
    // restart（无可用检查点）时清空 effectiveCommand，让 _runJob 走首次运行准备（修正 --resume 预算 + 自动补检查点参数）
    job.effectiveCommand = plan.strategy === 'restart' ? null : cmd
    job.progressBase = Number(plan.progressBase ?? 0)
    job.progressBaseEpochs = Number(ck.epoch ?? 0)
    job.resumedFromStep = plan.resumedFrom ?? null
    if (plan.totalSteps != null) job.progressTotal = plan.totalSteps
    job.stepsPerEpoch = ck.stepsPerEpoch ?? job.stepsPerEpoch ?? null
    job.restoreCaps = restoreCaps
    job.resumeCount = Number(job.resumeCount ?? 0) + 1
    job.resumedAt = resumeAt
    job.resumePlan = {
      strategy: plan.strategy, progressBase: job.progressBase, resumedFromStep: job.resumedFromStep, totalSteps: job.progressTotal ?? null,
      remainingSteps: plan.remainingSteps ?? null, note: plan.note, cleanup: cleanup.cleaned, at: resumeAt, requestedBy: String(reason || 'user_requested'),
    }
    job.pauseRequested = null
    job.status = 'queued'
    job.stage = 'resuming'
    job.finishedAt = null
    if (step) {
      step.status = 'running'
      step.pausedAt = null
      step.note = `恢复运行（第 ${job.resumeCount} 次恢复）：${plan.note}`
      step.updatedAt = resumeAt
    }
    wf.status = 'ready'
    wf.nextStepId = step?.id ?? wf.nextStepId
    wf.updatedAt = resumeAt
    this._saveState()
    // 1.10.4：恢复的任务不能立刻 _runJob——lrc_resume_task 往往在会话仍在一轮对话中时调用，立刻停让位能力/本地模型
    //          会让当前会话的模型请求 ECONNREFUSED。改用与 delegate 相同的「等本轮结束 + 所有 Agent 空闲 + 安静窗口」调度。
    if (job.sessionId && job.sessionId !== 'unknown' && job.sessionId !== 'current') {
      this._armAfterTurn(job.sessionId, job.id)
    } else {
      void this._runJob(job.id).catch((e) => {
        try {
          job.status = 'failed'
          job.error = String(e?.message ?? e)
          job.finishedAt = nowIso()
          this._saveState()
        } catch { /* ignore */ }
      })
    }
    const cleanedNames = cleanup.cleaned.map((c) => `${c.capability}(${c.method}${c.pids?.length ? `:${c.pids.join(',')}` : ''})`)
    let message = `已恢复任务 ${job.id}（步骤 ${job.stepId}）`
    if (cleanedNames.length) message += `；已清理占用资源的同组能力：${cleanedNames.join('、')}`
    message += `；${plan.note}`
    if (plan.strategy === 'restart') message += '（注意：没有可用检查点，本次从头执行该步骤）'
    return {
      ok: true, status: 'resumed', jobId: job.id, workflowId: job.workflowId, stepId: job.stepId,
      strategy: plan.strategy, progressBase: job.progressBase, resumedFromStep: job.resumedFromStep ?? null,
      totalSteps: job.progressTotal ?? null, remainingSteps: plan.remainingSteps ?? null, checkpoint: ck, cleaned: cleanup.cleaned, message,
    }
  }

  /** 委托执行：把"停当前模型 → 跑任务 → 重启模型 → 唤醒"交给插件后台完成，避免停掉本会话依赖的模型导致会话断线。 */
  async delegate({ workflowId, stepId = null, sessionId = 'unknown', dryRun = false } = {}) {
    const wf = this.state.workflows[workflowId]
    if (!wf) return { ok: false, status: 'no_workflow', error: `工作流 ${workflowId} 不存在` }
    // 1.10.0：工作流与会话绑定——只能委托本会话（含子智能体/根会话）的编排
    if (!this._ownsWorkflow(wf, sessionId)) {
      return { ok: false, status: 'wrong_session', error: `工作流 ${workflowId} 不属于当前会话（每个会话的编排互相独立，不能委托或修改其它会话的工作流）；请在当前会话用 lrc_plan_workflow 新建自己的编排` }
    }
    // 1.8.0：工作流存在已暂停任务时拒绝重复委托（应先恢复暂停任务）
    const pausedInWf = Object.values(this.state.jobs ?? {}).find((j) => j.workflowId === workflowId && j.status === 'paused')
    if (pausedInWf) {
      return { ok: false, status: 'paused', jobId: pausedInWf.id, stepId: pausedInWf.stepId, error: `工作流 ${workflowId} 有已暂停的任务 ${pausedInWf.id}（步骤 ${pausedInWf.stepId}）；请先恢复它（lrc_resume_task 或状态面板「恢复任务」），不要重复委托` }
    }
    const step = stepId
      ? wf.steps.find((s) => s.id === stepId)
      : (wf.steps.find((s) => s.id === wf.nextStepId) ?? wf.steps.find((s) => s.status === 'pending'))
    if (!step) return { ok: false, status: 'no_step', error: '工作流没有可委托的步骤（先 lrc_plan_workflow / lrc_update_workflow）' }
    if (step.status === 'done' || step.status === 'skipped') return { ok: false, status: 'step_finished', error: `步骤 ${step.id} 已 ${step.status}` }
    // 1.7.0：同一工作流已有排队/运行中的委托任务时拒绝重复委托（避免同一步骤被启动两次）
    const activeJob = Object.values(this.state.jobs ?? {}).find((j) => j.workflowId === workflowId && (j.status === 'queued' || j.status === 'running'))
    if (activeJob) {
      return { ok: false, status: 'already_running', jobId: activeJob.id, stepId: activeJob.stepId, error: `工作流 ${workflowId} 已有进行中的委托任务 ${activeJob.id}（步骤 ${activeJob.stepId}）；等唤醒后再继续，不要重复委托` }
    }
    const isSmoke = step.phase === 'smoke'
    if (!isSmoke && !gateOpen(wf)) {
      const g = computeGate(wf)
      return {
        ok: false, status: 'smoke_required', gate: g,
        boundary: g.status === 'missing_smoke' ? '缺少最小量测试步骤（phase:"smoke"）' : `最小量测试未通过（${g.done}/${g.total}${g.status === 'blocked' ? '，失败' : ''}）`,
        error: '最小量测试（smoke）尚未通过：先 lrc_delegate 或 lrc_acquire 执行 smoke 步骤并 lrc_update_workflow done，才能委托正式（main）步骤',
      }
    }
    const capId = step.capability
    const cap = this.registry.capabilities[capId]
    if (!cap || !cap.declared) return { ok: false, status: 'unavailable', error: `能力 ${capId} 未声明` }
    if (!cap.probe?.found) return { ok: false, status: 'unavailable', error: `能力 ${capId} 未探测到应用` }
    const runCmd = this._cmdArray(step.runCommand)
      ?? (isSmoke ? (this._cmdArray(cap.smokeCommand) ?? this._cmdArray(cap.runCommand)) : this._cmdArray(cap.runCommand))
    if (!runCmd) {
      return { ok: false, status: 'no_run_command', error: `步骤 ${step.id}（${capId}）没有可执行命令：给该步骤配 runCommand，或在 declaredCapabilities 给 ${capId} 配 runCommand${isSmoke ? '/smokeCommand' : ''}（插件只执行声明的命令）` }
    }
    const runEnv = { ...(cap.runEnv ?? {}), ...(isSmoke ? (cap.smokeEnv ?? {}) : {}), ...(step.runEnv ?? {}) }
    const runCwd = step.runCwd || cap.runCwd || cap.appPath || null
    const group = cap.group ?? 'gpu'
    const lease = this.state.leases[group]
    if (lease && lease.sessionId !== sessionId) {
      return { ok: false, status: 'busy', error: `[${group}] 正被会话 ${lease.sessionId} 的能力 ${lease.capability} 占用；等它 lrc_release 或稍后重试` }
    }
    const audit = await this._auditGroup(group, capId)
    // 停止感知预检：同组且配置了 stopCommand 的能力，其 stopCommand 即将释放的占用
    // （freedRamMb/freedVramMb，缺省回退内置模板）折算进可用量。
    // 否则“会话模型本身由同组能力提供”的场景永远无法委托：预检发生在 stopCommand 执行之前，
    // 常驻服务占着内存/显存时必然不过；freedRamMb/freedVramMb 是通用折算字段。
    let willFreeRamMb = 0
    let willFreeVramMb = 0
    for (const b of audit) {
      const bc = this.registry.capabilities[b.capability] ?? {}
      if (!this._cmdArray(bc.stopCommand)) continue
      const fb = BUILTIN[b.capability] ?? {}
      willFreeRamMb += Number(bc.freedRamMb ?? fb.freedRamMb ?? 0)
      willFreeVramMb += Number(bc.freedVramMb ?? fb.freedVramMb ?? 0)
    }
    const needRam = Number(cap.requiredFreeRamMb || 0)
    const needVram = Number(cap.requiredFreeVramMb || 0)
    if (needRam > 0 || needVram > 0) {
      const res = await this._sampleResources()
      const estFreeRamMb = Number.isFinite(res.freeRamMb) ? res.freeRamMb + willFreeRamMb : res.freeRamMb
      const estFreeVramMb = Number.isFinite(res.gpuFreeMb) ? res.gpuFreeMb + willFreeVramMb : res.gpuFreeMb
      const lack = []
      if (needRam > 0 && Number.isFinite(estFreeRamMb) && estFreeRamMb < needRam) lack.push(`可用内存 ${(estFreeRamMb / 1024).toFixed(1)} GiB（含待停止释放 ${(willFreeRamMb / 1024).toFixed(1)} GiB）< 需要 ${(needRam / 1024).toFixed(1)} GiB`)
      if (needVram > 0 && Number.isFinite(estFreeVramMb) && estFreeVramMb < needVram) lack.push(`空闲显存 ${estFreeVramMb} MiB（含待停止释放 ${willFreeVramMb} MiB）< 需要 ${needVram} MiB`)
      if (lack.length > 0) {
        return { ok: false, status: 'insufficient_resources', error: `资源不足：${lack.join('；')}`, need: { ramMb: needRam, vramMb: needVram }, have: { freeRamMb: res.freeRamMb ?? null, gpuFreeMb: res.gpuFreeMb ?? null, willFreeRamMb, willFreeVramMb }, boundary: `资源不足：${lack.join('；')}` }
      }
    }
    if (dryRun) {
      // 预演：只做前置检查与静态命令校验，不创建任务、不改租约、不执行任何命令。
      const blockers = audit.map((b) => {
        const bc = this.registry.capabilities[b.capability] ?? {}
        const stopCmd = this._cmdArray(bc.stopCommand)
        const startCmd = this._cmdArray(bc.startCommand)
        return {
          capability: b.capability,
          port: b.port ?? bc.port ?? null,
          stopConfigured: Boolean(stopCmd),
          startConfigured: Boolean(startCmd),
          stopCheck: stopCmd ? this._checkCommand(stopCmd, bc.stopCwd ?? null) : null,
          startCheck: startCmd ? this._checkCommand(startCmd, bc.startCwd ?? null) : null,
        }
      })
      return {
        ok: true, status: 'dry_run', dryRun: true,
        workflowId, stepId: step.id, capability: capId, phase: isSmoke ? 'smoke' : 'main',
        willStop: audit.map((b) => b.capability),
        blockers,
        missingStopCommand: blockers.filter((b) => !b.stopConfigured).map((b) => b.capability),
        missingStartCommand: blockers.filter((b) => !b.startConfigured).map((b) => b.capability),
        willStopFrees: { ramMb: willFreeRamMb, vramMb: willFreeVramMb },
        runCheck: this._checkCommand(runCmd, runCwd),
        runCommand: runCmd, runCwd, runEnv,
        note: '预演（dryRun）：未执行任何命令、未创建任务、未改租约。核对无误后去掉 dryRun 正式调用；不要在会话里手工实跑 stop/start 脚本。',
      }
    }
    const noStop = audit.filter((b) => !this._cmdArray(this.registry.capabilities[b.capability]?.stopCommand))
    if (noStop.length > 0) {
      return {
        ok: false, status: 'needs_stop_command', blockers: audit,
        error: `同组能力 ${noStop.map((b) => b.capability).join('、')} 正在运行且未配置 stopCommand，无法自动让位——请在 declaredCapabilities 给它配置 stopCommand（以及 startCommand 以便恢复），或改由不依赖本地模型的会话执行。`,
      }
    }
    this._cancelAfterTurn(sessionId)
    const jobId = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const rootSessionId = typeof this.rootSessionOf === 'function' ? (this.rootSessionOf(sessionId) || sessionId) : sessionId
    const parentSessionId = typeof this.parentSessionOf === 'function' ? (this.parentSessionOf(sessionId) || null) : null
    const job = {
      id: jobId, workflowId, stepId: step.id, capability: capId, sessionId,
      phase: isSmoke ? 'smoke' : 'main',
      status: 'queued', createdAt: nowIso(), command: runCmd, env: runEnv, cwd: runCwd,
      willStop: audit.map((b) => b.capability),
      ownerPid: process.pid, // 1.7.0：记录创建者进程，宿主异常退出后下次启动可判定任务已中断并自愈
      rootSessionId, parentSessionId, // 1.8.3：子智能体委托时记录根会话，任务结束优先唤醒根会话（子智能体可能已结束/离线）
    }
    this.state.jobs[jobId] = job
    // 1.10.0：工作流已通过会话归属校验；仅修正旧数据里的占位符/缺失值，不覆盖原归属会话
    if (sessionId && sessionId !== 'unknown') {
      if (!wf.sessionId || ['current', 'unknown'].includes(String(wf.sessionId))) wf.sessionId = sessionId
      if (!wf.rootSessionId) wf.rootSessionId = rootSessionId
    }
    step.status = 'running'
    step.note = null
    wf.updatedAt = nowIso()
    this._saveState()
    this._armAfterTurn(sessionId, jobId)
    return {
      ok: true, status: 'accepted', jobId, workflowId, stepId: step.id, capability: capId,
      willStop: audit.map((b) => b.capability),
      note: '已委托：本轮回复结束后，插件在后台自动完成「停让位能力（stopCommand）→ 执行步骤 runCommand → 重启被停能力（startCommand）→ 唤醒本会话」。请直接结束本轮，不要再调用工具。',
    }
  }

  _armAfterTurn(sessionId, jobId) {
    const cfg = this.config.delegate ?? {}
    const fallbackMs = Math.max(0, Number(cfg.fallbackMs ?? this.config.delegateFallbackMs ?? 3000))
    const entry = { jobId, timer: null, armedAt: Date.now(), quietSince: Date.now() }
    entry.arm = (delay) => {
      if (entry.timer) { try { clearTimeout(entry.timer) } catch { /* ignore */ } }
      entry.timer = setTimeout(() => this._afterTurnTick(sessionId, jobId), Math.max(0, delay))
      if (typeof entry.timer.unref === 'function') entry.timer.unref()
    }
    entry.arm(fallbackMs)
    this.afterTurn.set(sessionId, entry)
  }

  _cancelAfterTurn(sessionId) {
    const w = this.afterTurn.get(sessionId)
    if (w) {
      if (w.timer) { try { clearTimeout(w.timer) } catch { /* ignore */ } }
      this.afterTurn.delete(sessionId)
    }
  }

  /** 本会话是否仍有在途模型请求 / 排队轮次：Agent 处于 running 时停本地模型会立刻 ECONNREFUSED，必须等 idle。 */
  _agentBusy(sessionId) {
    try {
      if (typeof this.agentStatus !== 'function') return false
      return this.agentStatus(String(sessionId)) === 'running'
    } catch { return false }
  }

  /** 1.8.3：任意在线会话 Agent 是否仍在 running（例如子智能体结束后父会话被通知触发的新一轮）。 */
  _anyAgentBusy() {
    try {
      if (typeof this.anyAgentBusy !== 'function') return { busy: false, sessions: [] }
      const r = this.anyAgentBusy()
      if (r && typeof r === 'object') return { busy: Boolean(r.busy), sessions: Array.isArray(r.sessions) ? r.sessions : [] }
      return { busy: Boolean(r), sessions: [] }
    } catch { return { busy: false, sessions: [] } }
  }

  /** 1.8.3：宿主 Agent 事件（agent/status、turn/end 等）调用，重置安静窗口计时。 */
  noteAgentActivity() { this.lastAgentActivityAt = Date.now() }

  /**
   * 1.6.0：到点检查（fallbackMs / turn/end / agent idle 都走这里）。
   * 1.8.3：
   *  - 安静窗口：本轮结束/空闲后先等 settleMs（默认 1500ms），确认没有紧接着被通知/队列触发的后续轮次；
   *  - 全局空闲：不仅看委托会话，还看**所有在线 Agent**——子智能体结束会立刻触发父会话新一轮模型请求，
   *    若此刻停 Strata 会让父会话 ECONNREFUSED 失败（真实事故 2026-12-29 10:03）。
   * 任一 Agent 仍 running → 延后 busyPollMs 复查，直到全部 idle 或超过 maxBusyWaitSec 才放行。
   */
  _afterTurnTick(sessionId, jobId) {
    if (!jobId) return
    const key = String(sessionId ?? '')
    const w = this.afterTurn.get(key)
    if (!w || w.jobId !== jobId) return
    const job = this.state.jobs[jobId]
    if (!job || job.status !== 'queued') { this._cancelAfterTurn(key); return }
    const cfg = this.config.delegate ?? {}
    // 1) 安静窗口：最后活动之后必须静默 settleMs
    const settleMs = Math.max(0, Number(cfg.settleMs ?? 1500))
    const lastActivity = Math.max(Number(w.quietSince ?? 0), Number(this.lastAgentActivityAt ?? 0))
    const quietFor = Date.now() - lastActivity
    if (quietFor < settleMs) {
      w.arm?.(settleMs - quietFor)
      return
    }
    // 2) 任意在线 Agent 仍在 running → 等待（不能只看委托会话）
    const anyBusy = this._anyAgentBusy()
    const busy = this._agentBusy(key) || anyBusy.busy
    if (busy) {
      const maxWaitMs = Math.max(0, Number(cfg.maxBusyWaitSec ?? 180)) * 1000
      const waited = Date.now() - (w.armedAt ?? Date.now())
      if (waited < maxWaitMs) {
        const poll = Math.max(100, Number(cfg.busyPollMs ?? 1000))
        w.arm?.(poll)
        return
      }
      const who = anyBusy.sessions?.length ? `其它会话 Agent（${anyBusy.sessions.join('、')}）` : `会话 Agent ${key}`
      job.warnings = [...(job.warnings ?? []), `${who} 在 ${Math.round(maxWaitMs / 1000)}s 内未回到 idle，按超时继续（若此刻仍有模型请求在途可能中断该请求）`]
      this._saveState()
    }
    this._cancelAfterTurn(key)
    setImmediate(() => this._triggerJob(key, jobId))
  }

  /** 宿主 session/event 的 turn/end：本轮结束；重置安静窗口并延后到 settleMs 后检查。 */
  notifyTurnEnd(sessionId) {
    const key = String(sessionId ?? '')
    this.lastAgentActivityAt = Date.now()
    const w = this.afterTurn.get(key)
    if (!w) return
    w.quietSince = Date.now()
    this._afterTurnTick(key, w.jobId)
  }

  /** 宿主 agent/status 变为 idle：没有在途模型请求 → 重置安静窗口，等所有 Agent 空闲后启动委托（并顺手修正占位符 sessionId）。 */
  notifyAgentIdle(sessionId) {
    const id = String(sessionId ?? '')
    if (!id) return
    this.lastAgentActivityAt = Date.now()
    // 1.10.0：占位符任务只在“确实无法确定会话且只有一个在线 Agent”时才认领，避免多会话时把任务错绑到别的会话
    let singleLive = true
    try {
      if (typeof this.liveAgentIds === 'function') singleLive = this.liveAgentIds().length <= 1
    } catch { singleLive = false }
    for (const [key, w] of [...this.afterTurn.entries()]) {
      const placeholderPending = singleLive && this.afterTurn.size === 1 && (key === 'current' || key === 'unknown')
      if (key !== id && !placeholderPending) continue
      if (w.timer) { try { clearTimeout(w.timer) } catch { /* ignore */ } }
      const job = this.state.jobs[w.jobId]
      if (job && job.status === 'queued' && job.sessionId !== id) {
        job.sessionId = id
        const wf = this.state.workflows[job.workflowId]
        if (wf && wf.sessionId !== id) wf.sessionId = id
        this._saveState()
      }
      if (key !== id) {
        this.afterTurn.delete(key)
        this.afterTurn.set(id, w)
      }
      w.quietSince = Date.now()
      // 不立即停模型：交给 _afterTurnTick 走 settleMs 安静窗口 + 所有 Agent 空闲检查（1.8.3）
      this._afterTurnTick(id, w.jobId)
    }
  }

  _triggerJob(sessionId, jobId) {
    const job = this.state.jobs[jobId]
    if (!job || job.status !== 'queued') return
    void this._runJob(jobId).catch((e) => {
      try {
        job.status = 'failed'
        job.error = String(e?.message ?? e)
        job.finishedAt = nowIso()
        this._saveState()
      } catch { /* ignore */ }
    })
  }

  _jobWakeText(job, outcomeOverride = null) {
    const wf = this.state.workflows[job.workflowId]
    const step = wf?.steps.find((s) => s.id === job.stepId)
    const lines = [
      `【本地资源调度台】委托任务已结束：job ${job.id} · ${outcomeOverride ?? job.status}${job.durationMs != null ? ` · ${Math.round(job.durationMs / 1000)}s` : ''}`,
      `工作流 ${job.workflowId} 步骤 ${job.stepId}${step ? `「${step.title}」[${step.capability}]` : ''}`,
    ]
    if (job.exitCode != null) lines.push(`- 退出码：${job.exitCode}${job.error ? `（${String(job.error).slice(0, 400)}）` : ''}`)
    else if (job.error) lines.push(`- 错误：${String(job.error).slice(0, 400)}`)
    if (job.resumeCount) lines.push(`- 本次为第 ${job.resumeCount} 次恢复续跑（进度基准 ${job.progressBase ?? 0}${job.progressTotal ? `/${job.progressTotal}` : ''}）`)
    if (job.rootCause) lines.push(`- 失败原因：${String(job.rootCause).slice(0, 300)}`)
    if (job.failureKind && job.failureKind !== 'unknown' && job.advice) lines.push(`- 失败类型：${job.failureKind}｜建议：${job.advice}`)
    if (job.logPath) lines.push(`- 日志：${job.logPath}`)
    if (job.stops?.length) lines.push(`- 已停让位：${job.stops.map((s) => `${s.capability}(rc=${s.code})`).join('、')}`)
    if (job.restarts?.length) lines.push(`- 已重启：${job.restarts.map((s) => `${s.capability}(${s.healthy ? '就绪' : '未就绪'})`).join('、')}`)
    for (const w of job.warnings ?? []) lines.push(`- 警告：${w}`)
    const succeeded = (outcomeOverride ?? job.status) === 'succeeded'
    if (succeeded) {
      lines.push('以上是任务结束的系统通知（不是用户指令）。任务已成功（exit 0）：插件默认在成功结束后唤醒会话，便于继续用户已授权的流程。')
      lines.push('若用户此前已明确要求自动推进/跑完整流程：请先用 lrc_status 核对结果，再把该步骤 lrc_update_workflow 标 done 并继续下一步（lrc_delegate / lrc_acquire）；若用户没有明确授权后续（或要求先审核/等待），请只汇报结果并等待指示，不要擅自开始下一步或改计划。租约已随任务结束自动释放。')
    } else {
      lines.push('以上是任务结束的系统通知（不是用户指令）。任务失败：结果与失败原因已写入状态/工作流/面板；插件默认在失败结束后也唤醒会话，以便及时诊断处理。')
      lines.push('请先按上面的失败原因/失败类型/建议/日志定位根因：若属于命令、路径、环境等可明确修复的问题（且修复是安全的），先修复；若用户此前已明确要求跑通该流程且这是本轮首次失败，可把该步骤 lrc_update_workflow 标 pending 后重新 lrc_delegate 重试一次（同一失败不要反复自动重试）；若根因不明、已重试过、需要改动用户目标/方案，或用户要求先审核/等待，请只汇报原因、已做的修复与建议并等待用户指示。租约已随任务结束自动释放。')
    }
    return lines.join('\n')
  }

  async _runJob(jobId) {
    const job = this.state.jobs[jobId]
    if (!job || job.status !== 'queued') return
    const wf = this.state.workflows[job.workflowId]
    const step = wf?.steps?.find((s) => s.id === job.stepId)
    const cap = this.registry.capabilities[job.capability]
    const group = cap?.group ?? 'gpu'
    const cfg = this.config.delegate ?? {}
    const logDir = join(this.dataDir, 'jobs')
    const stoppedCaps = []
    let leaseAcquired = false
    let outcome = 'failed'
    const startedAt = nowIso()
    job.status = 'running'
    job.stage = 'stopping'
    job.startedAt = startedAt
    job.attemptStartedAt = startedAt
    if (!job.firstStartedAt) job.firstStartedAt = startedAt
    job.stops = []
    job.restarts = []
    job.released = []
    job.warnings = []
    job.exitCode = null
    job.error = null
    job.rootCause = null
    job.failureKind = null
    job.advice = null
    job.tail = null
    // 首次运行：内置适配器命令准备（显式检测到对应框架时才生效）+ 自定义 resumeCommand 由暂停恢复时处理
    if (!job.effectiveCommand) {
      try {
        const prep = this._prepareInitialCommand(job, cap)
        if (prep.command && this._cmdArray(prep.command)) job.effectiveCommand = prep.command
        if (prep.progressBase != null) job.progressBase = prep.progressBase
        if (prep.progressTotal != null) job.progressTotal = prep.progressTotal
        if (prep.progressBaseEpochs != null) job.progressBaseEpochs = prep.progressBaseEpochs
        if (prep.stepsPerEpoch) job.stepsPerEpoch = prep.stepsPerEpoch
        if (prep.notes?.length) job.commandNotes = [...(job.commandNotes ?? []), ...prep.notes]
      } catch { /* 命令准备失败不拦，按原命令跑 */ }
    }
    this._saveState()
    const throwIfPause = () => {
      if (job.pauseRequested) {
        const e = new Error('pause_requested')
        e.lrcPause = true
        throw e
      }
    }
    try {
      if (!cap) throw new Error(`能力 ${job.capability} 已不在登记表`)
      throwIfPause()
      // 1) 停同组仍在运行的能力（让位能力的 stopCommand）
      if (this.config.strictGroupAudit !== false) {
        const audit = await this._auditGroup(group, job.capability)
        for (const b of audit) {
          throwIfPause()
          const bcap = this.registry.capabilities[b.capability]
          const stopCmd = this._cmdArray(bcap?.stopCommand)
          if (!stopCmd) { job.warnings.push(`${b.capability} 未配置 stopCommand，跳过停止`); continue }
          const r = await this._spawnStage(stopCmd, {
            cwd: bcap.stopCwd ?? null, env: bcap.stopEnv ?? {},
            timeoutSec: Number(cfg.stopTimeoutSec ?? bcap.stopTimeoutSec ?? 120),
            logFile: join(logDir, `${jobId}.stop.${b.capability}.log`),
          })
          job.stops.push({ capability: b.capability, code: r.code, error: r.error ?? null, log: r.logFile })
          this._saveState()
          if (r.error || r.code !== 0) job.warnings.push(`${b.capability} stopCommand 失败：${r.error ?? `退出码 ${r.code}`} ${(r.tail ?? '').slice(-200)}`)
          const closed = await this._waitStopped(bcap, Number(cfg.stopWaitSec ?? 20))
          if (!closed) job.warnings.push(`${b.capability} 停止后端口仍开放（可能有 supervisor 自动拉起），继续执行但可能抢占资源`)
          if (closed || r.code === 0) {
            stoppedCaps.push(b.capability)
            // 记录“本任务生命周期内停过、结束后应还原”的能力（暂停时保留，恢复续跑完成后仍会按 startCommand 重启）
            job.restoreCaps = [...new Set([...(job.restoreCaps ?? []), b.capability])]
          }
        }
      }
      throwIfPause()
      // 2) 授予租约
      const cur = this.state.leases[group]
      if (cur && cur.sessionId !== job.sessionId) throw new Error(`[${group}] 在执行前被会话 ${cur.sessionId} 占用`)
      this.state.leases[group] = { capability: job.capability, sessionId: job.sessionId, workflowId: job.workflowId, stepId: job.stepId, acquiredAt: nowIso(), delegatedJobId: jobId }
      leaseAcquired = true
      if (step) step.status = 'running'
      job.stage = 'running'
      this._saveState()
      throwIfPause()
      // 3) 执行步骤的 runCommand（恢复命令优先，其次步骤级覆盖 / 能力默认）
      const runCmd = this._cmdArray(job.effectiveCommand) ?? this._cmdArray(job.command) ?? this._cmdArray(cap.runCommand)
      if (!runCmd) throw new Error(`步骤 ${job.stepId}（${job.capability}）没有可执行的 runCommand`)
      const r = await this._spawnStage(runCmd, {
        cwd: job.cwd || cap.runCwd || cap.appPath || null,
        env: job.env ?? cap.runEnv ?? {},
        timeoutSec: Number(cap.runTimeoutSec ?? cfg.runTimeoutSec ?? 28800),
        logFile: join(logDir, `${jobId}.run.log`),
        onSpawn: (child) => { this.activeProcs.set(jobId, { child, pid: child.pid, startedAt: Date.now() }) },
      })
      this.activeProcs.delete(jobId)
      job.exitCode = r.code
      job.logPath = r.logFile
      job.durationMs = r.durationMs
      const fullTail = r.tail ?? ''
      job.tail = fullTail.slice(-600)
      if (job.pauseRequested) {
        // 暂停：进程被结束（或恰在暂停请求时退出）；保留日志尾与退出码，不按失败处理
        outcome = 'paused'
        job.stage = 'pausing'
      } else {
        job.error = r.error ?? null
        if (!r.error && r.code !== 0) job.error = `runCommand 退出码 ${r.code}`
        outcome = (!r.error && r.code === 0) ? 'succeeded' : 'failed'
        if (outcome === 'failed') {
          // 1.7.0：从完整日志尾提取根因行并按完整文本分类（旧实现只看最后一行，常取到 tqdm/命令清单残片）
          const cause = extractFailureCause(fullTail) ?? extractFailureCause(r.error ?? '') ?? null
          const cls = classifyFailure(`${r.error ?? ''}\n${fullTail}`)
          job.rootCause = cause
          job.failureKind = cls.kind
          job.advice = cls.advice ?? null
        }
      }
    } catch (e) {
      this.activeProcs.delete(jobId)
      if (e?.lrcPause) {
        outcome = 'paused'
        job.stage = 'pausing'
      } else {
        outcome = 'failed'
        job.error = String(e?.message ?? e)
        job.rootCause = extractFailureCause(job.error) ?? job.error.slice(0, 220)
        const cls = classifyFailure(job.error)
        job.failureKind = cls.kind
        job.advice = cls.advice ?? null
      }
    } finally {
      this.activeProcs.delete(jobId)
      if (outcome === 'paused') {
        // 暂停收尾：释放租约、记录进度/检查点；不重启被停能力（保持显存/内存空闲）、不唤醒会话
        try {
          if (leaseAcquired) {
            const l = this.state.leases[group]
            if (l && l.sessionId === job.sessionId && l.capability === job.capability) delete this.state.leases[group]
          }
          await this._finalizePaused(job, { queued: false })
        } catch (e) {
          job.warnings = [...(job.warnings ?? []), `暂停收尾异常：${String(e?.message ?? e)}`]
          job.status = 'paused'
          job.stage = 'paused'
          job.pausedAt = nowIso()
          try { this._saveState() } catch { /* ignore */ }
        }
      } else {
        // 4)~5) 释放租约 + 重启被停能力；用 try/catch 包住，任何异常都不能让 job 停在非终态
        try {
          job.stage = 'restoring'
          job.pauseRequested = null
          this._saveState()
          // 4) 释放租约
          if (leaseAcquired) {
            const l = this.state.leases[group]
            if (l && l.sessionId === job.sessionId && l.capability === job.capability) delete this.state.leases[group]
          }
          // 5) 先重启被停的能力（含暂停前停掉、恢复续跑后仍需还原的能力，必须在唤醒之前）
          const restoreList = [...new Set([...(job.restoreCaps ?? []), ...stoppedCaps])]
          // 1.10.9：重启被停能力（如本地模型）之前，先释放本任务的步骤能力（如常驻出图服务）——
          // 步骤命令常把常驻服务留在后台占着显存/内存；与要恢复的能力同组时会让恢复后的服务拿不到足够内存/显存
          // （实测本地模型 expert RAM 缓存被压到 12.18GiB，生成从 ~60 掉到 11.7 tok/s）。
          // 仅当步骤能力不是被恢复对象、同组、配置了 stopCommand 且未声明 keepAfterTask:true 时执行。
          if (restoreList.length > 0 && cfg.stopStepCapBeforeRestore !== false) {
            const stepCapId = job.capability
            const stepCap = stepCapId && !restoreList.includes(stepCapId) ? this.registry.capabilities[stepCapId] : null
            const stepStopCmd = stepCap && stepCap.keepAfterTask !== true ? this._cmdArray(stepCap.stopCommand) : null
            if (stepStopCmd && ((stepCap.group ?? 'gpu') === group)) {
              let running = false
              try { running = Boolean((await this._probeRunning(stepCap)).running) } catch { running = false }
              if (running) {
                const rStop = await this._spawnStage(stepStopCmd, {
                  cwd: stepCap.stopCwd ?? null, env: stepCap.stopEnv ?? {},
                  timeoutSec: Number(cfg.stopTimeoutSec ?? stepCap.stopTimeoutSec ?? 120),
                  logFile: join(logDir, `${jobId}.release.${stepCapId}.log`),
                })
                const closed = await this._waitStopped(stepCap, Number(cfg.stopWaitSec ?? 20))
                job.released = [...(job.released ?? []), { capability: stepCapId, code: rStop.code ?? null, error: rStop.error ?? null, ok: closed, log: rStop.logFile ?? null }]
                if (!closed) job.warnings = [...(job.warnings ?? []), `步骤能力 ${stepCapId} 在重启 ${restoreList.join('、')} 前未能释放（stop 后仍在运行），恢复后的服务可能与它共享资源而变慢`]
                this._saveState()
              }
            }
          }
          const restoreRetries = Math.max(0, Number(cfg.restoreRetries ?? 1))
          for (const cid of restoreList) {
            const c = this.registry.capabilities[cid]
            const startCmd = this._cmdArray(c?.startCommand)
            if (!startCmd) { job.warnings.push(`${cid} 未配置 startCommand，未自动重启`); continue }
            const readyTimeout = Number(cfg.readyTimeoutSec ?? 180)
            let healthy = false
            let lastEntry = null
            for (let attempt = 1; attempt <= 1 + restoreRetries; attempt++) {
              const logFile = join(logDir, attempt === 1 ? `${jobId}.start.${cid}.log` : `${jobId}.start.${cid}.try${attempt}.log`)
              const r = await this._spawnStage(startCmd, {
                cwd: c.startCwd ?? null, env: c.startEnv ?? {},
                timeoutSec: Number(cfg.startTimeoutSec ?? c.startTimeoutSec ?? 180),
                logFile,
              })
              healthy = r.error ? false : await this._waitHealthy(c, readyTimeout)
              lastEntry = { capability: cid, code: r.code, error: r.error ?? null, healthy, log: r.logFile, attempt, timedOut: Boolean(r.timedOut) }
              job.restarts.push(lastEntry)
              this._saveState()
              if (healthy) break
              // 1.9.1：重启失败/未就绪自动重试一次（多数 startCommand 幂等，可处理冷启动偶发失败）
              if (attempt < 1 + restoreRetries) {
                job.warnings.push(`${cid} 第 ${attempt} 次重启未就绪，${Math.max(0.5, Number(cfg.restoreRetryDelaySec ?? 2))}s 后重试`)
                await sleep(Math.max(0.5, Number(cfg.restoreRetryDelaySec ?? 2)) * 1000)
              }
            }
            if (!healthy) {
              const why = lastEntry?.timedOut ? '启动命令超时' : (lastEntry?.code != null && lastEntry.code !== 0 ? `启动命令退出码 ${lastEntry.code}` : '端口未开放')
              job.warnings.push(`${cid} 重启后未就绪（${why}）；已尝试 ${1 + restoreRetries} 次`)
            }
          }
          job.restoreCaps = []
        } catch (e) {
          const msg = `恢复阶段异常：${String(e?.message ?? e)}`
          job.warnings = [...(job.warnings ?? []), msg]
          if (outcome === 'succeeded') outcome = 'failed'
          job.error = job.error ?? msg
        }
        // 6) 唤醒会话（模型已恢复时才会成功）
        // 1.8.3：优先唤醒根会话（子智能体委托时，子智能体本轮结束可能已离线/结束；根会话才是等结果继续的地方），
        //        失败再依次回退 原会话 / 父会话。
        job.stage = 'waking'
        this._saveState()
        // 1.10.3：按结果区分——**成功**结束默认自动唤醒会话（steer），让 AI 核对并把步骤标 done、继续用户已授权的后续步骤
        // （否则 s2 成功后整条工作流会停住，面板误以为“中断”）；**失败**结束默认静默（不唤醒、不注入），
        // 结果/失败原因写入 state/工作流/面板，避免像 16:37 那样被自动唤醒后擅自重试失败步骤；用户下次发消息时再查 lrc_status。
        // 显式配置：delegate.injectOnFinish:true（只 inject 上下文不唤醒）；delegate.wakeOnFinish: true/'always'（总是 steer 唤醒）；
        //          delegate.wakeOnFinish: false/'never'（总是不唤醒，成功也静默）。资源冲突/挂起恢复仍用 steer。
        const modeCfg = cfg.wakeOnFinish
        let notifyMode
        // 1.10.8：默认成功与失败结束都 steer 唤醒会话（用户反馈「失败了也没有继续」）——失败通知附根因/建议/日志，
        // 指示先诊断、能明确修复时最多重试一次、否则汇报等待。显式配置：wakeOnFinish:'success' 只成功唤醒（失败静默）；
        // 'never'/false 总静默；'always'/true 总是唤醒；injectOnFinish:true 只 inject 不 steer。
        if (modeCfg === true || modeCfg === 'always') notifyMode = 'wake'
        else if (modeCfg === false || modeCfg === 'never') notifyMode = 'silent'
        else if (modeCfg === 'success') notifyMode = outcome === 'succeeded' ? 'wake' : (cfg.injectOnFinish === true ? 'inject' : 'silent')
        else if (cfg.injectOnFinish === true) notifyMode = 'inject'
        else notifyMode = 'wake'
        // 1.10.6：被停能力（如承载本会话的本地模型服务）本次重启后仍未就绪时，不要 steer 唤醒——
        // 模型服务未就绪时 steer 必然让会话模型请求 ECONNREFUSED 失败（还会打断后续排查）；降级为非唤醒式 inject。
        const lastRestartByCap = new Map()
        for (const r of job.restarts ?? []) lastRestartByCap.set(r.capability, r)
        const stillDown = [...lastRestartByCap.entries()].filter(([, r]) => r && r.healthy === false).map(([cid]) => cid)
        if (notifyMode === 'wake' && stillDown.length > 0) {
          notifyMode = 'inject'
          job.warnings = [...(job.warnings ?? []), `被停能力 ${stillDown.join('、')} 重启后未就绪，已将结束通知改为非唤醒式注入（避免会话模型请求 ECONNREFUSED）`]
        }
        const wakeText = this._jobWakeText(job, outcome)
        const wakeTargets = [...new Set([job.rootSessionId, job.sessionId, job.parentSessionId]
          .filter((x) => x && x !== 'unknown' && x !== 'current').map(String))]
        if (wakeTargets.length === 0) wakeTargets.push(String(job.sessionId ?? 'unknown'))
        const wakeErrors = []
        let wr = { woken: false, delivered: false, error: null }
        if (notifyMode !== 'silent') {
          for (const t of wakeTargets) {
            try {
              const r = notifyMode === 'wake' ? await this._wake(t, wakeText) : await this._notify(t, wakeText)
              const ok = Boolean(r?.woken || r?.delivered)
              if (ok) { wr = { ...r, sessionId: t }; break }
              wakeErrors.push(`${t}: ${r?.error ?? `${notifyMode} failed`}`)
            } catch (e) {
              wakeErrors.push(`${t}: ${String(e?.message ?? e)}`)
            }
          }
        }
        const delivered = Boolean(wr.woken || wr.delivered)
        job.wakeMode = notifyMode
        job.wakeOk = notifyMode === 'silent' ? null : delivered
        job.wakeTarget = delivered ? (wr.sessionId ?? null) : null
        job.wakeError = notifyMode !== 'silent' && !delivered ? (wakeErrors.join('；') || wr.error || null) : null
        // 7) 所有恢复动作（重启 + 唤醒）结束后才写终态，避免外部在 succeeded 时看到 restarts/唤醒尚未完成
        job.status = outcome
        job.stage = 'done'
        job.finishedAt = nowIso()
        job.pauseRequested = null
        if (step && outcome === 'failed') {
          const cause = job.rootCause ? ` — ${job.rootCause}` : ''
          const note = `${job.error ?? '委托任务失败'}${cause}`.slice(0, 300)
          try {
            if (wf) applyStepUpdate(wf, job.stepId, 'failed', { note, registry: this.registry })
            else { step.status = 'failed'; step.note = note }
          } catch { step.status = 'failed'; step.note = note }
          // 分类以完整日志为准（note 可能因截断丢失关键词）
          if (job.advice && step.failureKind !== job.failureKind) {
            step.failureKind = job.failureKind
            step.advice = job.advice
            if (wf) {
              const b = `步骤 ${step.id}「${step.title}」：执行失败${step.note ? ` — ${step.note}` : ''}｜建议：${job.advice}`
              wf.boundaries = (wf.boundaries ?? []).map((x) => (String(x).startsWith(`步骤 ${step.id}「`) && String(x).includes('执行失败') ? b : x))
            }
          }
        }
        this._saveState()
      }
    }
  }

  /** 显式挂起会话（保存检查点，不要求有租约冲突）。 */
  suspendSession(sessionId, { reason = 'user_or_agent_requested', workflowId = null, stepId = null } = {}) {
    if (workflowId) {
      const wfOwn = this.state.workflows[workflowId]
      if (wfOwn && !this._ownsWorkflow(wfOwn, sessionId)) {
        return { ok: false, status: 'wrong_session', error: `工作流 ${workflowId} 不属于当前会话，不能挂起其它会话的编排` }
      }
    }
    const cp = this._checkpoint(sessionId, { workflowId, stepId, reason, blockedBy: null })
    this.state.sessions[sessionId] = { sessionId, state: 'suspended', reason, blockedBy: null, checkpoint: cp, suspendedAt: nowIso() }
    const wf = workflowId ? this.state.workflows[workflowId] : null
    if (wf) { wf.status = 'paused'; wf.updatedAt = nowIso() }
    this._saveState()
    return { status: 'suspended', sessionId, checkpoint: cp, note: '已保存进度；资源可用后由占用方释放时自动唤醒，或随时调用 lrc_resume_session 恢复。' }
  }

  /** 手动恢复：若阻塞已解除则唤醒会话；否则返回仍阻塞的原因。scopeSessionId 用于把操作限制在当前会话范围内。 */
  async resume({ sessionId = null, workflowId = null, scopeSessionId = null } = {}) {
    const scoped = Boolean(scopeSessionId)
    const inScope = (x) => !scoped || this.ownsSession(scopeSessionId, x?.sessionId ?? x?.checkpoint?.sessionId)
    let s = null
    if (sessionId) {
      s = this.state.sessions[sessionId] ?? null
      if (s && scoped && !inScope(s)) return { ok: false, status: 'wrong_session', error: '该挂起会话不属于当前会话，不能跨会话恢复' }
    }
    if (!s && workflowId) {
      const wf = this.state.workflows[workflowId]
      if (wf && scoped && !this._ownsWorkflow(wf, scopeSessionId)) {
        return { ok: false, status: 'wrong_session', error: `工作流 ${workflowId} 不属于当前会话，不能恢复其它会话的任务` }
      }
      if (wf?.sessionId) s = this.state.sessions[wf.sessionId] ?? null
      if (!s) {
        const found = Object.values(this.state.sessions).find((x) => x.checkpoint?.workflowId === workflowId && inScope(x))
        if (found) s = found
      }
    }
    if (!s) {
      const all = Object.values(this.state.sessions).filter((x) => inScope(x))
      let suspended = all.filter((x) => x.state === 'suspended')
      if (suspended.length === 0) suspended = all.filter((x) => x.state === 'granted')
      if (suspended.length === 1) s = suspended[0]
      else if (scoped) {
        return { ok: false, status: 'not_found', error: suspended.length === 0 ? '当前会话没有挂起的记录可恢复' : '当前会话有多个挂起记录，请指定 workflowId' }
      } else return { ok: false, status: 'not_found', error: '未指定会话且无法唯一确定挂起会话', suspended: suspended.map((x) => x.sessionId) }
    }
    const group = s.blockedBy?.group ?? s.leaseGroup ?? null
    const lease = group ? this.state.leases[group] : null
    const stillBlocked = lease && lease.sessionId !== s.sessionId
    if (stillBlocked) {
      return { ok: false, status: 'still_blocked', sessionId: s.sessionId, blockedBy: { ...lease }, checkpoint: s.checkpoint, note: '资源仍被占用，等待占用方 lrc_release，或稍后重试。' }
    }
    if (lease && lease.sessionId === s.sessionId) {
      s.state = 'active'; s.resumedAt = nowIso()
      this._saveState()
      return { ok: true, status: 'already_granted', sessionId: s.sessionId, checkpoint: s.checkpoint, note: '资源已授予该会话，直接继续执行步骤。' }
    }
    // 资源空闲：重新授予原能力（若登记仍可用），并唤醒
    const capId = s.checkpoint?.currentStepId
      ? this.state.workflows[s.checkpoint.workflowId]?.steps.find((x) => x.id === s.checkpoint.currentStepId)?.capability
      : s.blockedBy?.capability
    let grantedCap = null
    if (capId) {
      const cap = this.registry.capabilities[normalizeCapabilityId(capId)]
      if (cap?.probe?.found) {
        const g = cap.group ?? 'gpu'
        this.state.leases[g] = { capability: cap.id, sessionId: s.sessionId, workflowId: s.checkpoint.workflowId ?? null, stepId: s.checkpoint.currentStepId ?? null, acquiredAt: nowIso(), resumedFrom: 'manual' }
        grantedCap = cap.id
      }
    }
    s.state = 'active'; s.resumedAt = nowIso(); s.resumedManually = true
    this._saveState()
    const text = this._wakeText(s.sessionId)
    const r = await this._wake(s.sessionId, text)
    if (s) { s.wakeAttemptAt = nowIso(); s.wakeOk = Boolean(r.woken); s.wakeError = r.error ?? null }
    this._saveState()
    return { ok: true, status: 'resumed', sessionId: s.sessionId, grantedCapability: grantedCap, woken: Boolean(r.woken), wakeError: r.error ?? null, checkpoint: s.checkpoint, message: text }
  }

  /** 文本快照。传入 sessionId 时按会话隔离：只显示本会话的工作流/任务/挂起/租约；
   *  其它会话只显示占用概况（不暴露细节、也不能操作）。不传则显示全局快照（面板/诊断用）。 */
  statusText({ sessionId = null } = {}) {
    const st = this.state
    const scoped = Boolean(sessionId) && sessionId !== 'unknown' && sessionId !== 'current'
    const ownJob = (j) => !scoped || this._ownsJob(j, sessionId)
    const ownWf = (w) => !scoped || this._ownsWorkflow(w, sessionId)
    const ownLease = (l) => !scoped || this.ownsSession(sessionId, l.sessionId)
    const lines = []
    lines.push('【本地资源调度台 · 状态】')
    if (scoped) lines.push(`当前会话：${sessionId}（只显示本会话的编排/任务/挂起；其它会话互相独立、不可见也不可操作）`)
    const caps = this.capabilityList()
    if (caps.length === 0) lines.push('能力：尚未声明任何本地能力（让用户声明，或调用 lrc_declare_capabilities）')
    else {
      lines.push('能力登记：')
      for (const c of caps) {
        const state = c.healthy ? '运行中' : c.found ? '已找到未运行' : '未探测到'
        lines.push(`  - ${c.id}「${c.label}」：${state}${c.appPath ? ` · 位置 ${c.appPath}` : ''}${c.port ? ` · 端口 ${c.port}` : ''}`)
        if (c.evidence?.length) lines.push(`      证据：${c.evidence.slice(0, 4).join('; ')}`)
      }
    }
    const leases = this.leaseList()
    const myLeases = leases.filter(ownLease)
    const otherLeases = leases.filter((l) => !ownLease(l))
    if (myLeases.length === 0 && otherLeases.length === 0) lines.push('租约：无（互斥组空闲）')
    else {
      for (const l of myLeases) lines.push(`租约：[${l.group}] 持有者 本会话 · 能力=${l.capability}${l.workflowId ? ` · 工作流=${l.workflowId}` : ''}${l.stepId ? ` · 步骤=${l.stepId}` : ''} · 起始=${l.acquiredAt}`)
      for (const l of otherLeases) lines.push(`租约：[${l.group}] 正被其它会话占用 · 能力=${l.capability}（当前会话不能释放/修改，等它释放）`)
    }
    const allWaiters = st.waiters ?? []
    const myWaiters = scoped ? allWaiters.filter((w) => this.ownsSession(sessionId, w.sessionId)) : allWaiters
    const otherWaiterCount = allWaiters.length - myWaiters.length
    if (myWaiters.length > 0) lines.push(`等待队列：${myWaiters.map((w) => `${w.sessionId}→${w.capability}(${w.group})`).join(' | ')}`)
    else if (otherWaiterCount > 0) lines.push(`等待队列：本会话无等待项（另有 ${otherWaiterCount} 个其它会话的等待项）`)
    else lines.push('等待队列：空')
    // 漂移提示：能力在线但没有任何租约持有（supervisor 自动拉起 / 外部启动）——会抢占内存/显存
    const drifting = Object.values(this.registry.capabilities)
      .filter((c) => c.declared && (c.probe?.healthy || c.probe?.portOpen) && !leases.some((l) => l.capability === c.id))
    if (drifting.length > 0) {
      lines.push('⚠ 在线但未被租约持有（可能被 supervisor 自动拉起 / 外部启动）：')
      for (const c of drifting) {
        lines.push(`  - ${c.id}${c.port ? `（端口 ${c.port} 开放）` : ''}${c.supervisorHint ? `：${c.supervisorHint}` : ''}`)
      }
      lines.push('  切换能力或跑需要大内存的任务前，请连同 supervisor 一起停掉，并确认端口关闭。')
    }
    const suspendedAll = Object.values(st.sessions ?? {}).filter((x) => x.state === 'suspended' || x.state === 'granted')
    const suspended = scoped ? suspendedAll.filter((x) => this.ownsSession(sessionId, x.sessionId)) : suspendedAll
    const otherSuspended = suspendedAll.length - suspended.length
    if (suspended.length > 0) {
      lines.push('挂起会话：')
      for (const x of suspended) {
        const cp = x.checkpoint ?? {}
        lines.push(`  - ${x.sessionId}：${x.state}${x.reason ? `（${x.reason}）` : ''}${cp.workflowId ? ` · 工作流 ${cp.workflowId}` : ''}${cp.currentStepId ? ` · 步骤 ${cp.currentStepId}` : ''}${x.wakeOk === false ? ' · 自动唤醒失败，需 lrc_resume_session' : ''}`)
      }
    } else if (otherSuspended > 0) {
      lines.push(`挂起会话：本会话无（另有 ${otherSuspended} 个其它会话的挂起记录，互不干扰）`)
    }
    const wfsAll = Object.values(st.workflows ?? {})
    const ownWfs = wfsAll.filter(ownWf).sort((a, b) => Date.parse(b.updatedAt ?? 0) - Date.parse(a.updatedAt ?? 0)).slice(0, 5)
    const otherWfCount = wfsAll.length - wfsAll.filter(ownWf).length
    if (ownWfs.length > 0) {
      lines.push(scoped ? '工作流（本会话）：' : '工作流：')
      for (const wf of ownWfs) {
        const g = wf.gate ?? (wf.smokeRequired ? computeGate(wf) : null)
        const gateTxt = g ? ` · 闸门 ${g.status}（smoke ${g.done}/${g.total}）` : (wf.dynamic ? ' · 动态编排' : '')
        lines.push(`  - ${wf.id}（${wf.status}${wf.dynamic ? '，动态' : ''}）：${wf.goal}${wf.nextStepId ? ` · 下一步 ${wf.nextStepId}` : ''}${gateTxt}`)
        const orphans = this._orphanRunningSteps(wf)
        if (orphans.length > 0) lines.push(`      ⚠ 步骤 ${orphans.join('、')} 停在 running 但无对应租约/委托任务（疑似上次会话中断残留）：可用 lrc_update_workflow 标回 pending 后再执行`)
      }
    } else if (scoped) {
      lines.push(otherWfCount > 0
        ? `工作流：本会话暂无（其它会话有 ${otherWfCount} 个，属于各自会话；当前会话需要时用 lrc_plan_workflow 自行编排）`
        : '工作流：本会话暂无（用 lrc_plan_workflow 按当前需求动态编排）')
    }
    const pausedAll = Object.values(st.jobs ?? {}).filter((j) => j.status === 'paused')
    const pausedJobs = pausedAll.filter(ownJob)
    if (pausedJobs.length > 0) {
      lines.push('已暂停任务（本会话，占用资源已释放，可恢复）：')
      for (const j of pausedJobs) {
        const pr = j.pause?.progress
        const ck = j.pause?.checkpoint
        lines.push(`  - ${j.id}（步骤 ${j.stepId}${pr && pr.total ? ` · 进度 ${pr.current}/${pr.total}` : ''}${ck && ck.kind !== 'none' ? ` · 检查点第 ${ck.steps ?? '?'} 步` : ' · 无可用检查点'}）→ 用 lrc_resume_task 或状态面板「恢复任务」继续`)
      }
    } else if (scoped && pausedAll.length > 0) {
      lines.push(`已暂停任务：本会话无（其它会话有 ${pausedAll.length} 个暂停任务，属于各自会话，当前会话不能恢复）`)
    }
    const jobsAll = Object.values(st.jobs ?? {})
    const ownJobs = jobsAll.filter(ownJob).slice(-5)
    if (ownJobs.length > 0) {
      lines.push(scoped ? '委托任务（本会话）：' : '委托任务：')
      for (const j of ownJobs) {
        lines.push(`  - ${j.id}（${j.status}${j.stage ? `/${j.stage}` : ''}）${j.capability} · 步骤 ${j.stepId}${j.exitCode != null ? ` · exit=${j.exitCode}` : ''}${j.logPath ? ` · 日志 ${j.logPath}` : ''}${j.wakeOk === false ? ` · 唤醒失败（${j.wakeError ?? '未知'}）` : ''}`)
      }
    } else if (scoped && jobsAll.length > 0) {
      lines.push(`委托任务：本会话暂无（其它会话有 ${jobsAll.length} 条历史任务记录，互不干扰）`)
    }
    return lines.join('\n')
  }

  /** 停在 running 但既无租约也无排队/运行中委托任务的步骤（会话中断残留）。 */
  _orphanRunningSteps(wf) {
    const leases = this.state.leases ?? {}
    const jobs = Object.values(this.state.jobs ?? {})
    const out = []
    for (const s of wf.steps ?? []) {
      if (s.status !== 'running') continue
      const hasLease = Object.values(leases).some((l) => l.workflowId === wf.id && l.stepId === s.id)
      const hasJob = jobs.some((j) => j.workflowId === wf.id && j.stepId === s.id && (j.status === 'queued' || j.status === 'running'))
      if (!hasLease && !hasJob) out.push(s.id)
    }
    return out
  }
}

export { nextStep, renderWorkflow }

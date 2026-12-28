/** 调度核心：能力登记 + 互斥租约 + 工作流 + 会话挂起/恢复。纯 Node（不依赖 dsh），便于单测。 */
import { join, dirname, delimiter } from 'node:path'
import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync } from 'node:fs'
import { JsonStore, resolveDataDir } from './store.js'
import {
  BUILTIN, candidateFor, defaultProber, normalizeCapabilityId, normalizeDeclaration, probeCapability, upsertCapability,
} from './registry.js'
import { applyStepUpdate, buildDynamicWorkflow, buildWorkflow, classifyFailure, computeGate, extractFailureCause, gateOpen, nextStep, renderWorkflow } from './workflow.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nowIso = () => new Date().toISOString()

export class ResourceConsole {
  constructor({ config = {}, dataDir = null, prober = null, wake = null, log = () => {} } = {}) {
    this.config = config
    this.prober = prober || config.__prober || defaultProber
    this.resourcesProvider = typeof config.__resourcesProvider === 'function' ? config.__resourcesProvider : null
    this.wakeFn = wake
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
    /** 会话 → { jobId, timer }：等待该会话本轮 turn/end 后启动委托任务（避免停模型打断会话请求） */
    this.afterTurn = new Map()
    // 1.7.0 启动自愈：上次宿主/插件进程异常退出遗留的委托任务与孤儿 running 步骤
    try { this._recoverInterruptedOnLoad() } catch { /* ignore */ }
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
      const msg = '宿主进程已退出，委托任务中断（未确认完成，可能残留子进程；请先确认无残留 python/训练进程）'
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

  // ------------------------------------------------------------------ 工作流
  planWorkflow(goal, { sessionId = null, preferred = [], steps = null, requireSmoke = true } = {}) {
    const dynamic = Array.isArray(steps) && steps.length > 0
    const wf = dynamic
      ? buildDynamicWorkflow({ goal, registry: this.registry, sessionId, steps, requireSmoke })
      : buildWorkflow({ goal, registry: this.registry, sessionId, preferred })
    this.state.workflows[wf.id] = wf
    this._saveState()
    return wf
  }

  updateWorkflow(workflowId, stepId, status, { note = null } = {}) {
    const wf = this.state.workflows[workflowId]
    if (!wf) return { ok: false, error: `工作流 ${workflowId} 不存在` }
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
      try {
        const out = await new Promise((resolve, reject) => {
          execFile('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'],
            { timeout: 1500, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
        })
        const first = out.trim().split(/\r?\n/)[0]?.split(',').map((x) => Number(x.trim()))
        if (first && Number.isFinite(first[0])) gpuFreeMb = first[0]
        if (first && Number.isFinite(first[1])) gpuTotalMb = first[1]
      } catch { /* GPU 预检可选，采样失败不拦 */ }
    }
    return { totalRamMb, freeRamMb, gpuFreeMb, gpuTotalMb }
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
    // 最小量测试闸门：workflow 要求 smoke 且未通过时，main 步骤不得 acquire
    if (workflowId) {
      const wfGate = this.state.workflows[workflowId]
      const st = wfGate?.steps?.find((s) => s.id === stepId)
      if (wfGate && st && st.phase !== 'smoke' && !gateOpen(wfGate)) {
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
    // 资源预检：内存/显存不足时提前拒绝，避免训练跑到中途才 OOM（如 s2 加载文本编码器时 125 MiB 分配失败）。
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
          boundary: `资源不足：${lack.join('；')}。先释放占用（停其它引擎/训练，确认 supervisor 不会把它拉起）后重试。`,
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
    for (const [g, l] of Object.entries(this.state.leases)) {
      if (group && g !== group) continue
      if (sessionId && l.sessionId !== sessionId) continue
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
      return { ok: false, status: 'no_lease', error: '没有匹配的租约可释放（需要 capability 或 sessionId）' }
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
  /** 命令规范化为数组（不经 shell）；'bash' 自动解析到 Git Bash 绝对路径。 */
  _cmdArray(cmd) {
    let arr = null
    if (Array.isArray(cmd)) arr = cmd.map(String)
    else if (typeof cmd === 'string' && cmd.trim()) arr = cmd.trim().split(/\s+/)
    if (!arr || arr.length === 0) return null
    if (arr[0] === 'bash') {
      for (const p of ['D:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe']) {
        if (existsSync(p)) return [p, ...arr.slice(1)]
      }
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

  _spawnStage(cmdArr, { cwd = null, env = {}, timeoutSec = 600, logFile }) {
    return new Promise((resolve) => {
      const t0 = Date.now()
      let tail = ''
      let settled = false
      let out = null
      try {
        mkdirSync(dirname(logFile), { recursive: true })
        out = createWriteStream(logFile, { flags: 'a' })
      } catch { /* 无日志文件也继续执行 */ }
      const finish = (r) => {
        if (settled) return
        settled = true
        try { out?.end() } catch {}
        resolve({ ...r, logFile, durationMs: Date.now() - t0, tail })
      }
      let child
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
      const onData = (buf) => {
        try { out?.write(buf) } catch {}
        tail = (tail + String(buf)).slice(-8000)
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', (e) => finish({ code: null, error: String(e?.message ?? e) }))
      child.on('close', (code, signal) => finish({ code, signal }))
      if (Number(timeoutSec) > 0) {
        const t = setTimeout(() => { try { child.kill() } catch {} }, Number(timeoutSec) * 1000)
        if (typeof t.unref === 'function') t.unref()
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

  /** 委托执行：把"停当前模型 → 跑任务 → 重启模型 → 唤醒"交给插件后台完成，避免停掉本会话依赖的模型导致会话断线。 */
  async delegate({ workflowId, stepId = null, sessionId = 'unknown', dryRun = false } = {}) {
    const wf = this.state.workflows[workflowId]
    if (!wf) return { ok: false, status: 'no_workflow', error: `工作流 ${workflowId} 不存在` }
    const step = stepId
      ? wf.steps.find((s) => s.id === stepId)
      : (wf.steps.find((s) => s.id === wf.nextStepId) ?? wf.steps.find((s) => s.status === 'pending'))
    if (!step) return { ok: false, status: 'no_step', error: '工作流没有可委托的步骤（先 lrc_plan_workflow / lrc_update_workflow）' }
    if (step.status === 'done' || step.status === 'skipped') return { ok: false, status: 'step_finished', error: `步骤 ${step.id} 已 ${step.status}` }
    // 1.7.0：同一工作流已有排队/运行中的委托任务时拒绝重复委托（避免同一训练被启动两次）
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
    // 否则模型即 local_llm 的会话永远无法委托：预检发生在 stopCommand 执行之前，
    // Strata 常驻（约 46.84 GiB 内存）时必然不过。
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
    const job = {
      id: jobId, workflowId, stepId: step.id, capability: capId, sessionId,
      phase: isSmoke ? 'smoke' : 'main',
      status: 'queued', createdAt: nowIso(), command: runCmd, env: runEnv, cwd: runCwd,
      willStop: audit.map((b) => b.capability),
      ownerPid: process.pid, // 1.7.0：记录创建者进程，宿主异常退出后下次启动可判定任务已中断并自愈
    }
    this.state.jobs[jobId] = job
    // 旧数据/占位符自愈：把工作流绑定到本次真实会话 id
    if (sessionId && sessionId !== 'unknown' && wf.sessionId !== sessionId) wf.sessionId = sessionId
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
    const entry = { jobId, timer: null, armedAt: Date.now() }
    entry.arm = (delay) => {
      entry.timer = setTimeout(() => this._afterTurnTick(sessionId, jobId), Math.max(0, delay))
      if (typeof entry.timer.unref === 'function') entry.timer.unref()
    }
    entry.arm(fallbackMs)
    this.afterTurn.set(sessionId, entry)
  }

  _cancelAfterTurn(sessionId) {
    const w = this.afterTurn.get(sessionId)
    if (w) { clearTimeout(w.timer); this.afterTurn.delete(sessionId) }
  }

  /** 本会话是否仍有在途模型请求 / 排队轮次：Agent 处于 running 时停本地模型会立刻 ECONNREFUSED，必须等 idle。 */
  _agentBusy(sessionId) {
    try {
      if (typeof this.agentStatus !== 'function') return false
      return this.agentStatus(String(sessionId)) === 'running'
    } catch { return false }
  }

  /**
   * 1.6.0：到点检查（fallbackMs / turn/end 都走这里）。
   * Agent 仍 running → 延后 busyPollMs 再复查，直到 agent/status 变 idle 或超过 maxBusyWaitSec 才放行。
   * 修复：固定 3s 兜底会在模型仍在生成最终回复时停掉 Strata，导致本会话请求 ECONNREFUSED、整轮失败。
   */
  _afterTurnTick(sessionId, jobId) {
    if (!jobId) return
    const w = this.afterTurn.get(sessionId)
    if (!w || w.jobId !== jobId) return
    const job = this.state.jobs[jobId]
    if (!job || job.status !== 'queued') { this._cancelAfterTurn(sessionId); return }
    if (this._agentBusy(sessionId)) {
      const cfg = this.config.delegate ?? {}
      const maxWaitMs = Math.max(0, Number(cfg.maxBusyWaitSec ?? 180)) * 1000
      const waited = Date.now() - (w.armedAt ?? Date.now())
      if (waited < maxWaitMs) {
        const poll = Math.max(100, Number(cfg.busyPollMs ?? 1000))
        w.arm?.(poll)
        return
      }
      job.warnings = [...(job.warnings ?? []), `会话 Agent 在 ${Math.round(maxWaitMs / 1000)}s 内未回到 idle，按超时继续（若此刻仍有模型请求在途可能中断该请求）`]
      this._saveState()
    }
    this._cancelAfterTurn(sessionId)
    setImmediate(() => this._triggerJob(sessionId, jobId))
  }

  /** 宿主 session/event 的 turn/end：本轮结束；若还有排队轮次（Agent 仍 running）则交给 _afterTurnTick 延后。 */
  notifyTurnEnd(sessionId) {
    const key = String(sessionId ?? '')
    this._afterTurnTick(key, this.afterTurn.get(key)?.jobId)
  }

  /** 宿主 agent/status 变为 idle：没有在途模型请求 → 立即启动等待中的委托（并顺手修正占位符 sessionId）。 */
  notifyAgentIdle(sessionId) {
    const id = String(sessionId ?? '')
    if (!id) return
    for (const [key, w] of [...this.afterTurn.entries()]) {
      const placeholderPending = this.afterTurn.size === 1 && (key === 'current' || key === 'unknown')
      if (key !== id && !placeholderPending) continue
      clearTimeout(w.timer)
      this.afterTurn.delete(key)
      const job = this.state.jobs[w.jobId]
      if (!job || job.status !== 'queued') continue
      if (job.sessionId !== id) {
        job.sessionId = id
        const wf = this.state.workflows[job.workflowId]
        if (wf && wf.sessionId !== id) wf.sessionId = id
        this._saveState()
      }
      setImmediate(() => this._triggerJob(id, w.jobId))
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
    if (job.rootCause) lines.push(`- 失败原因：${String(job.rootCause).slice(0, 300)}`)
    if (job.failureKind && job.failureKind !== 'unknown' && job.advice) lines.push(`- 失败类型：${job.failureKind}｜建议：${job.advice}`)
    if (job.logPath) lines.push(`- 日志：${job.logPath}`)
    if (job.stops?.length) lines.push(`- 已停让位：${job.stops.map((s) => `${s.capability}(rc=${s.code})`).join('、')}`)
    if (job.restarts?.length) lines.push(`- 已重启：${job.restarts.map((s) => `${s.capability}(${s.healthy ? '就绪' : '未就绪'})`).join('、')}`)
    for (const w of job.warnings ?? []) lines.push(`- 警告：${w}`)
    if (job.phase === 'smoke') {
      lines.push('这是最小量测试（smoke）步骤：若结果符合预期，调用 lrc_update_workflow { workflowId, stepId, status: "done", note } 通过闸门；之后才能 lrc_acquire / lrc_delegate 正式（main）步骤，或把 smoke 标 failed 阻断并重新编排。')
    } else {
      lines.push('下一步：调用 lrc_status 查看状态；核对结果后用 lrc_update_workflow 标记该步骤 done 或 failed（note 写摘要/失败原因）。租约已随任务结束自动释放，无需再 lrc_release。')
    }
    return lines.join('\n')
  }

  async _runJob(jobId) {
    const job = this.state.jobs[jobId]
    if (!job || job.status !== 'queued') return
    const wf = this.state.workflows[job.workflowId]
    const step = wf?.steps.find((s) => s.id === job.stepId)
    const cap = this.registry.capabilities[job.capability]
    const group = cap?.group ?? 'gpu'
    const cfg = this.config.delegate ?? {}
    const logDir = join(this.dataDir, 'jobs')
    const stoppedCaps = []
    let leaseAcquired = false
    let outcome = 'failed'
    job.status = 'running'
    job.stage = 'stopping'
    job.startedAt = nowIso()
    job.stops = []
    job.restarts = []
    job.warnings = []
    this._saveState()
    try {
      if (!cap) throw new Error(`能力 ${job.capability} 已不在登记表`)
      // 1) 停同组仍在运行的能力（如 local_llm / Strata 及其 supervisor）
      if (this.config.strictGroupAudit !== false) {
        const audit = await this._auditGroup(group, job.capability)
        for (const b of audit) {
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
          if (closed || r.code === 0) stoppedCaps.push(b.capability)
        }
      }
      // 2) 授予租约
      const cur = this.state.leases[group]
      if (cur && cur.sessionId !== job.sessionId) throw new Error(`[${group}] 在执行前被会话 ${cur.sessionId} 占用`)
      this.state.leases[group] = { capability: job.capability, sessionId: job.sessionId, workflowId: job.workflowId, stepId: job.stepId, acquiredAt: nowIso(), delegatedJobId: jobId }
      leaseAcquired = true
      if (step) step.status = 'running'
      job.stage = 'running'
      this._saveState()
      // 3) 执行步骤的 runCommand（步骤级覆盖 / smokeCommand / 能力默认）
      const runCmd = this._cmdArray(job.command) ?? this._cmdArray(cap.runCommand)
      const r = await this._spawnStage(runCmd, {
        cwd: job.cwd || cap.runCwd || cap.appPath || null,
        env: job.env ?? cap.runEnv ?? {},
        timeoutSec: Number(cap.runTimeoutSec ?? cfg.runTimeoutSec ?? 28800),
        logFile: join(logDir, `${jobId}.run.log`),
      })
      job.exitCode = r.code
      job.error = r.error ?? null
      job.logPath = r.logFile
      job.durationMs = r.durationMs
      const fullTail = r.tail ?? ''
      job.tail = fullTail.slice(-600)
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
    } catch (e) {
      outcome = 'failed'
      job.error = String(e?.message ?? e)
      job.rootCause = extractFailureCause(job.error) ?? job.error.slice(0, 220)
      const cls = classifyFailure(job.error)
      job.failureKind = cls.kind
      job.advice = cls.advice ?? null
    } finally {
      // 4)~5) 释放租约 + 重启被停能力；用 try/catch 包住，任何异常都不能让 job 停在非终态
      try {
        job.stage = 'restoring'
        this._saveState()
        // 4) 释放租约
        if (leaseAcquired) {
          const l = this.state.leases[group]
          if (l && l.sessionId === job.sessionId && l.capability === job.capability) delete this.state.leases[group]
        }
        // 5) 先重启被停的能力（会话的模型可能依赖它，必须在唤醒之前）
        for (const cid of stoppedCaps) {
          const c = this.registry.capabilities[cid]
          const startCmd = this._cmdArray(c?.startCommand)
          if (!startCmd) { job.warnings.push(`${cid} 未配置 startCommand，未自动重启`); continue }
          const r = await this._spawnStage(startCmd, {
            cwd: c.startCwd ?? null, env: c.startEnv ?? {},
            timeoutSec: Number(cfg.startTimeoutSec ?? c.startTimeoutSec ?? 180),
            logFile: join(logDir, `${jobId}.start.${cid}.log`),
          })
          const healthy = r.error ? false : await this._waitHealthy(c, Number(cfg.readyTimeoutSec ?? 180))
          job.restarts.push({ capability: cid, code: r.code, error: r.error ?? null, healthy, log: r.logFile })
          if (!healthy) job.warnings.push(`${cid} 重启后未就绪（端口未开放）`)
          this._saveState()
        }
      } catch (e) {
        const msg = `恢复阶段异常：${String(e?.message ?? e)}`
        job.warnings = [...(job.warnings ?? []), msg]
        if (outcome === 'succeeded') outcome = 'failed'
        job.error = job.error ?? msg
      }
      // 6) 唤醒会话（模型已恢复时才会成功）
      job.stage = 'waking'
      this._saveState()
      let wr
      try {
        wr = await this._wake(job.sessionId, this._jobWakeText(job, outcome))
      } catch (e) {
        wr = { woken: false, error: String(e?.message ?? e) }
      }
      job.wakeOk = Boolean(wr.woken)
      job.wakeError = wr.error ?? null
      // 7) 所有恢复动作（重启 + 唤醒）结束后才写终态，避免外部在 succeeded 时看到 restarts/唤醒尚未完成
      job.status = outcome
      job.stage = 'done'
      job.finishedAt = nowIso()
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

  /** 显式挂起会话（保存检查点，不要求有租约冲突）。 */
  suspendSession(sessionId, { reason = 'user_or_agent_requested', workflowId = null, stepId = null } = {}) {
    const cp = this._checkpoint(sessionId, { workflowId, stepId, reason, blockedBy: null })
    this.state.sessions[sessionId] = { sessionId, state: 'suspended', reason, blockedBy: null, checkpoint: cp, suspendedAt: nowIso() }
    const wf = workflowId ? this.state.workflows[workflowId] : null
    if (wf) { wf.status = 'paused'; wf.updatedAt = nowIso() }
    this._saveState()
    return { status: 'suspended', sessionId, checkpoint: cp, note: '已保存进度；资源可用后由占用方释放时自动唤醒，或随时调用 lrc_resume_session 恢复。' }
  }

  /** 手动恢复：若阻塞已解除则唤醒会话；否则返回仍阻塞的原因。 */
  async resume({ sessionId = null, workflowId = null } = {}) {
    let s = null
    if (sessionId) s = this.state.sessions[sessionId]
    if (!s && workflowId) {
      const wf = this.state.workflows[workflowId]
      if (wf?.sessionId) s = this.state.sessions[wf.sessionId]
      if (!s) {
        const found = Object.values(this.state.sessions).find((x) => x.checkpoint?.workflowId === workflowId)
        if (found) s = found
      }
    }
    if (!s) {
      const all = Object.values(this.state.sessions)
      let suspended = all.filter((x) => x.state === 'suspended')
      if (suspended.length === 0) suspended = all.filter((x) => x.state === 'granted')
      if (suspended.length === 1) s = suspended[0]
      else return { ok: false, status: 'not_found', error: '未指定会话且无法唯一确定挂起会话', suspended: suspended.map((x) => x.sessionId) }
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

  /** 文本快照。 */
  statusText() {
    const lines = []
    lines.push('【本地资源调度台 · 状态】')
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
    if (leases.length === 0) lines.push('租约：无（GPU 互斥组空闲）')
    else for (const l of leases) lines.push(`租约：[${l.group}] 持有者 会话=${l.sessionId} · 能力=${l.capability}${l.workflowId ? ` · 工作流=${l.workflowId}` : ''}${l.stepId ? ` · 步骤=${l.stepId}` : ''} · 起始=${l.acquiredAt}`)
    if (this.state.waiters.length > 0) lines.push(`等待队列：${this.state.waiters.map((w) => `${w.sessionId}→${w.capability}(${w.group})`).join(' | ')}`)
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
    const suspended = Object.values(this.state.sessions).filter((s) => s.state === 'suspended' || s.state === 'granted')
    if (suspended.length > 0) {
      lines.push('挂起会话：')
      for (const s of suspended) {
        const cp = s.checkpoint ?? {}
        lines.push(`  - ${s.sessionId}：${s.state}${s.reason ? `（${s.reason}）` : ''}${cp.workflowId ? ` · 工作流 ${cp.workflowId}` : ''}${cp.currentStepId ? ` · 步骤 ${cp.currentStepId}` : ''}${s.wakeOk === false ? ' · 自动唤醒失败，需 lrc_resume_session' : ''}`)
      }
    }
    const wfs = Object.values(this.state.workflows)
    if (wfs.length > 0) {
      lines.push('工作流：')
      for (const wf of wfs.slice(-5)) {
        const g = wf.gate ?? (wf.smokeRequired ? computeGate(wf) : null)
        const gateTxt = g ? ` · 闸门 ${g.status}（smoke ${g.done}/${g.total}）` : (wf.dynamic ? ' · 动态编排' : '')
        lines.push(`  - ${wf.id}（${wf.status}${wf.dynamic ? '，动态' : ''}）：${wf.goal}${wf.nextStepId ? ` · 下一步 ${wf.nextStepId}` : ''}${gateTxt}`)
        const orphans = this._orphanRunningSteps(wf)
        if (orphans.length > 0) lines.push(`      ⚠ 步骤 ${orphans.join('、')} 停在 running 但无对应租约/委托任务（疑似上次会话中断残留）：可用 lrc_update_workflow 标回 pending 后再执行`)
      }
    }
    const jobs = Object.values(this.state.jobs)
    if (jobs.length > 0) {
      lines.push('委托任务：')
      for (const j of jobs.slice(-5)) {
        lines.push(`  - ${j.id}（${j.status}${j.stage ? `/${j.stage}` : ''}）${j.capability} · 步骤 ${j.stepId}${j.exitCode != null ? ` · exit=${j.exitCode}` : ''}${j.logPath ? ` · 日志 ${j.logPath}` : ''}${j.wakeOk === false ? ` · 唤醒失败（${j.wakeError ?? '未知'}）` : ''}`)
      }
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

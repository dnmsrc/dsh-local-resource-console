/** 状态面板：插件内置的本地 HTTP 仪表盘（127.0.0.1），用于一眼看清任务“在正常运行 / 已中断 / 已失败 / 等待中”。
 *
 * 只读：读取插件内存状态（state/registry）与实时资源采样，不修改调度状态、不启停任何进程。
 * 默认在插件启动时起服务并自动打开默认浏览器；可用配置 dashboard.enabled=false / autoOpen=false 关闭。
 */
import http from 'node:http'
import { spawn, execFile } from 'node:child_process'
import { connect } from 'node:net'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync, fstatSync } from 'node:fs'
import { join } from 'node:path'

const APP = 'dsh-local-resource-console'

export const VERDICT_LABEL = {
  running: '正常推进中',
  paused: '已暂停',
  waiting: '等待继续',
  stalled: '可能中断了',
  failed: '出错了',
  blocked: '卡住了',
  done: '全部完成',
  idle: '空闲',
}

const JOB_STAGE_TEXT = {
  stopping: '正在让位：停止同组占用资源的能力',
  running: '正在执行步骤',
  restoring: '正在恢复：重启被停掉的应用',
  waking: '正在通知会话继续',
}

/** 把 "2:11:23" / "07:39" 这类 tqdm 时钟转成秒；解析不了返回 null。 */
function parseClockToSec(v) {
  const parts = String(v ?? '').split(':').map(Number)
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

const fmtClock = (iso) => {
  const t = parseTime(iso)
  if (!t) return '—'
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const fmtDurShort = (ms) => {
  const s = Math.max(0, Math.round(Number(ms || 0) / 1000))
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
}

/** 步骤短标题：去掉括号里的参数说明，截断到 22 字。 */
const shortStepTitle = (t) => {
  const x = String(t ?? '').replace(/（[^）]*）/g, '').replace(/\\([^)]*\\)/g, '').trim()
  return x.length > 22 ? `${x.slice(0, 22)}…` : x
}

/** 只读文件末尾 maxBytes 字节（避免每次 1.5s 轮询整文件读取大日志）；返回文本与 mtime。 */
function readTailBytes(file, maxBytes = 12000) {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const st = fstatSync(fd)
    const len = Math.min(maxBytes, st.size)
    if (len <= 0) return { text: '', mtimeMs: st.mtimeMs, size: st.size }
    const start = st.size - len
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, start)
    let text = buf.toString('utf8')
    if (start > 0) text = text.replace(/^\uFFFD+/, '') // 从多字节字符中间切开时丢弃首个残字
    return { text, mtimeMs: st.mtimeMs, size: st.size }
  } catch { return null } finally { if (fd != null) { try { closeSync(fd) } catch { /* ignore */ } } }
}

/**
 * 通用“活动探测”：读委托任务工作目录（job.cwd）下 logs/ 的最新日志与 progress.txt（只读），
 * 解析常见任务进度行（tqdm 风格：`56/1000 [07:39<2:11:23, 8.35s/it, avr_loss=6.49]`，通用约定）。
 * 1.7.0：cwd/logs 不存在或解析不到进度时，回退到任务自己的 stdout 日志 <dataDir>/jobs/<jobId>.run.log，
 * 这样由插件捕获输出的任意长任务也能显示进度条/ETA/loss 与日志新鲜度。
 */
function readJobActivity(job, dataDir = null) {
  if (!job) return null
  const cwd = job?.cwd
  let stage = null
  let cwdLatest = null
  if (cwd) {
    const logsDir = join(cwd, 'logs')
    let files = []
    try { files = readdirSync(logsDir) } catch { files = [] }
    let mtime = 0
    for (const f of files) {
      if (!/\.log$/i.test(f)) continue
      try {
        const st = statSync(join(logsDir, f))
        if (st.mtimeMs > mtime) { mtime = st.mtimeMs; cwdLatest = join(logsDir, f) }
      } catch { /* ignore */ }
    }
    try {
      const pt = readFileSync(join(logsDir, 'progress.txt'), 'utf8').split(/\r?\n/).filter(Boolean)
      for (let i = pt.length - 1; i >= 0; i--) {
        const m = /^stage=(\S+)\s+state=(\S+)(?:\s+t=(\S+))?/.exec(pt[i])
        if (m) { stage = { name: m[1], state: m[2], at: m[3] ?? null }; break }
      }
    } catch { /* ignore */ }
  }

  const parse = (file, displayName) => {
    const r = readTailBytes(file, 16000)
    if (!r) return null
    const lines = r.text.replace(/\r/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)
    let step = null
    for (let i = lines.length - 1; i >= 0; i--) {
      // 1.10.5：tqdm 刚起步（恢复续跑的首步）会输出 `600/6000 [00:00<?, ?it/s]`——耗时/速率尚为 `?`，
      //         也要识别为最新进度行，否则会回退匹配到日志里更早的旧进度行（显示错误步数/ETA）。
      const m = /(\d+)\/(\d+)\s*\[([0-9:?]+)<([0-9:?]+),\s*([0-9.]+|\?)\s*(s\/it|it\/s|s\/step)([^\]]*)\]/.exec(lines[i])
      if (m) {
        const extra = (m[7] ?? '').replace(/^,\s*/, '').trim()
        const lossM = /(?:avr_loss|loss)=([0-9.]+)/.exec(extra)
        const rawRate = Number(m[5])
        const secPerIt = !Number.isFinite(rawRate) ? null : (m[6] === 'it/s' && rawRate > 0 ? Math.round((1 / rawRate) * 100) / 100 : rawRate)
        step = {
          current: Number(m[1]), total: Number(m[2]), elapsed: m[3], eta: m[4],
          secPerIt, rateUnit: m[6], extra: extra || null,
          loss: lossM ? Number(lossM[1]) : null,
          elapsedSec: parseClockToSec(m[3]), etaSec: parseClockToSec(m[4]),
          pending: !Number.isFinite(rawRate),
        }
        break
      }
    }
    const lastLine = lines.length ? lines[lines.length - 1] : null
    return {
      stage, logFile: displayName, logAgeSec: Math.max(0, Math.round((Date.now() - r.mtimeMs) / 1000)),
      step, lastLine: lastLine ? lastLine.slice(-260) : null,
    }
  }

  // 1) 优先 cwd/logs 最新日志（可选约定；脚本自行写结构化任务日志）
  if (cwdLatest) {
    const act = parse(cwdLatest, cwdLatest.split(/[\\/]/).pop())
    if (act && act.step) return act
    // cwd 日志没解析到进度 → 再试插件捕获的 run.log，谁有进度用谁
    const runLog = dataDir && job.id ? join(dataDir, 'jobs', `${job.id}.run.log`) : null
    if (runLog) {
      const fb = parse(runLog, `${job.id}.run.log`)
      if (fb && fb.step) return fb
    }
    if (act) return act
  }
  // 2) 回退：委托任务自己的 run.log（stdout/stderr 捕获）
  if (!cwd || !cwdLatest) {
    const runLog = dataDir && job.id ? join(dataDir, 'jobs', `${job.id}.run.log`) : null
    if (runLog) {
      const fb = parse(runLog, `${job.id}.run.log`)
      if (fb) return fb
    }
  }
  return stage ? { stage } : null
}

const shortId = (s) => {
  const t = String(s ?? '')
  if (t.length <= 18) return t
  return `${t.slice(0, 8)}…${t.slice(-6)}`
}
const baseName = (p) => String(p ?? '').split(/[\\/]/).pop() || ''

const parseTime = (s) => {
  const t = Date.parse(String(s ?? ''))
  return Number.isFinite(t) ? t : 0
}

function stepTitle(wf, stepId) {
  const s = (wf?.steps ?? []).find((x) => x.id === stepId)
  return s ? `${s.title} [${s.capability}]` : '—'
}

/** 采样 GPU 显存（可选，失败返回 null；缓存 3 秒避免频繁调用 nvidia-smi）。 */
let gpuCache = { at: 0, value: null }
async function sampleGpu() {
  if (Date.now() - gpuCache.at < 3000) return gpuCache.value
  const value = await new Promise((resolve) => {
    try {
      execFile('nvidia-smi', ['--query-gpu=memory.used,memory.free,memory.total,utilization.gpu', '--format=csv,noheader,nounits'],
        { timeout: 1800, windowsHide: true }, (err, stdout) => {
          if (err) return resolve(null)
          const first = String(stdout).trim().split(/\r?\n/)[0]?.split(',').map((x) => Number(x.trim()))
          if (!first || !Number.isFinite(first[0])) return resolve(null)
          resolve({ usedMb: first[0], freeMb: first[1], totalMb: first[2], utilizationPct: Number.isFinite(first[3]) ? first[3] : null })
        })
    } catch { resolve(null) }
  })
  gpuCache = { at: Date.now(), value }
  return value
}

/** 实时端口探测（2 秒缓存；不改 registry，只修正面板上的「运行中/未监听」显示）。 */
const portCache = new Map()
function probePortLive(console_, port, timeoutMs = 350) {
  const key = String(port)
  const hit = portCache.get(key)
  if (hit && Date.now() - hit.at < 2000) return Promise.resolve(hit.open)
  return new Promise((resolve) => {
    let done = false
    const finish = (open) => {
      if (done) return
      done = true
      portCache.set(key, { at: Date.now(), open })
      resolve(open)
    }
    try {
      if (console_?.prober?.tcp) {
        try {
          Promise.resolve(console_.prober.tcp(port, timeoutMs)).then((v) => finish(Boolean(v))).catch(() => finish(false))
          return
        } catch { finish(false); return }
      }
      const sock = connect({ host: '127.0.0.1', port }, () => { sock.destroy(); finish(true) })
      sock.setTimeout(timeoutMs, () => { sock.destroy(); finish(false) })
      sock.on('error', () => finish(false))
    } catch { finish(false) }
  })
}

/** 运行中的委托任务：实时读它正在写的日志尾部（<dataDir>/jobs/<jobId>.run.log），只读末尾字节。 */
function readLiveLogTail(dataDir, jobId, maxBytes = 6000) {
  if (!dataDir || !jobId) return null
  try {
    const r = readTailBytes(join(dataDir, 'jobs', `${jobId}.run.log`), maxBytes)
    return r && r.text ? r.text : null
  } catch { return null }
}

/** 汇总当前状态（纯读取），供 /api/overview 与单测使用。 */
export async function collectOverview(console_, { version = '', dashboardUrl = null, diskVersion = '' } = {}) {
  const st = console_?.state ?? {}
  const leases = Object.values(st.leases ?? {})
  const waiters = st.waiters ?? []
  const sessions = Object.values(st.sessions ?? {})
  const jobs = Object.values(st.jobs ?? {}).sort((a, b) => parseTime(a.createdAt) - parseTime(b.createdAt))
  const workflows = Object.values(st.workflows ?? {})
  const activeJobs = jobs.filter((j) => j.status === 'queued' || j.status === 'running')
  const pausedJobs = jobs.filter((j) => j.status === 'paused')
  const lastJob = jobs.length ? jobs[jobs.length - 1] : null
  const sortedWfs = [...workflows].sort((a, b) => parseTime(b.updatedAt) - parseTime(a.updatedAt))

  let resources = null
  try {
    if (typeof console_?._sampleResources === 'function') resources = await console_._sampleResources()
  } catch { /* 资源采样失败不影响概览 */ }
  const gpu = await sampleGpu()

  // 残留 running 步骤（停在 running 但无租约、无在跑 job、无该步骤终态 job）
  const orphans = []
  for (const w of workflows) {
    let ids = []
    try { ids = typeof console_?._orphanRunningSteps === 'function' ? console_._orphanRunningSteps(w) : [] } catch { ids = [] }
    for (const id of ids) orphans.push({ workflowId: w.id, goal: w.goal, stepId: id })
  }

  // 1.6.3：活动工作流优先取「运行中 job / 租约」所属 → 最近更新的未完成工作流 → 最近的工作流；
  // 1.7.0：没有运行中 job/租约时直接取「最近更新的工作流」（无论完成与否）——
  //        否则最新工作流刚完成后会回落到历史未完成工作流，把旧失败误报成当前状态，且“全部完成”永远不可达。
  // 1.9.2：不再让历史工作流的 paused 任务优先于最新工作流（多个工作流并存时旧 paused 会盖住最新任务）；
  //        仅当“当前活动工作流”本身有 paused 任务时才显示暂停态。
  const activeWorkflow = sortedWfs.find((w) => activeJobs.some((j) => j.workflowId === w.id))
    ?? sortedWfs.find((w) => leases.some((l) => l.workflowId === w.id))
    ?? sortedWfs[0]
    ?? null
  const wfJobs = activeWorkflow ? jobs.filter((j) => j.workflowId === activeWorkflow.id) : []
  const lastWfJob = activeWorkflow ? (wfJobs.length ? wfJobs[wfJobs.length - 1] : null) : lastJob
  // 1.10.3：步骤 running 但对应委托任务已 succeeded（待会话 AI 标 done）不算“中断残留”，否则会误报红色“可能中断了”
  const activeOrphans = orphans.filter((o) => o.workflowId === activeWorkflow?.id &&
    !jobs.some((j) => j.workflowId === o.workflowId && j.stepId === o.stepId && j.status === 'succeeded'))

  let verdict = 'idle'
  const hints = []
  // 1.10.10：磁盘插件代码已更新、但本 dsh 进程加载的仍是旧版 → 明确提示需重启 dsh（插件不热更新，避免误以为修复没生效）
  const versionOutdated = Boolean(diskVersion && version && diskVersion !== version)
  if (versionOutdated) hints.push(`插件代码已更新到 v${diskVersion}，但当前 dsh 进程加载的仍是 v${version}：插件在 dsh 启动时加载、不会热更新，请重启 dsh 后再验证新版本行为（当前进程仍按旧版逻辑运行）。`)
  let progress = null
  let headline = '空闲：当前没有运行中的任务'

  const failedStep = activeWorkflow ? (activeWorkflow.steps ?? []).find((s) => s.status === 'failed') : null
  const blockedGate = activeWorkflow && activeWorkflow.gate?.status === 'blocked' ? activeWorkflow : null
  const leaseOnly = leases.find((l) => !activeJobs.some((j) => j.workflowId === l.workflowId && j.stepId === l.stepId && j.status === 'running'))

  if (activeJobs.length > 0) {
    const j = activeJobs[activeJobs.length - 1]
    verdict = 'running'
    const wf = workflows.find((w) => w.id === j.workflowId) ?? activeWorkflow
    const stepIdx = wf ? (wf.steps ?? []).findIndex((s) => s.id === j.stepId) : -1
    const step = stepIdx >= 0 ? wf.steps[stepIdx] : null
    const stepLabel = step
      ? `第 ${stepIdx + 1}/${(wf.steps ?? []).length} 步「${shortStepTitle(step.title)}」`
      : `步骤 ${j.stepId}`
    const stageText = JOB_STAGE_TEXT[j.stage] ?? (j.status === 'queued' ? '已排队，等本轮会话结束后开始' : '正在执行')
    const act = j.status === 'running' ? readJobActivity(j, console_?.dataDir) : null
    const baseSteps = Number(j.progressBase || 0)
    const totalOverride = Number(j.progressTotal || 0)
    if (act && act.step) {
      const st = act.step
      const dispCur = baseSteps > 0 ? baseSteps + Number(st.current) : Number(st.current)
      const dispTotal = totalOverride > 0 ? totalOverride : (baseSteps > 0 ? baseSteps + Number(st.total) : Number(st.total))
      const pct = dispTotal ? Math.min(100, Math.round((dispCur / dispTotal) * 1000) / 10) : null
      const etaAt = st.etaSec != null ? new Date(Date.now() + st.etaSec * 1000).toISOString() : null
      // 1.10.5：刚起步/恢复首步 tqdm 会显示 `?it/s`，此步没有速率与 ETA——不编造数字，明确提示正在跑首步
      const etaText = (st.secPerIt != null && etaAt)
        ? `约 ${st.secPerIt} 秒/步，预计 ${fmtClock(etaAt)} 完成`
        : (st.pending ? '正在执行当前步，等待首个速率采样刷新' : '速率统计中')
      headline = `${stepLabel}：进度 ${dispCur}/${dispTotal} 步（${pct}%），${etaText}`
      progress = {
        kind: 'training', stepLabel, current: dispCur, total: dispTotal, pct,
        secPerIt: st.secPerIt, etaAt, etaSec: st.etaSec, elapsedSec: st.elapsedSec,
        loss: st.loss, extra: st.extra, stage: act.stage, logFile: act.logFile, logAgeSec: act.logAgeSec,
        lastLine: act.lastLine, baseSteps, pending: Boolean(st.pending),
      }
      if (act.logAgeSec <= 60) hints.push(`进度正常：任务日志 ${act.logAgeSec} 秒前刚更新（${act.logFile}）。`)
      else if (act.logAgeSec > 180) hints.push(`留意：任务日志已 ${Math.round(act.logAgeSec / 60)} 分钟没更新（${act.logFile}），可能卡住了。`)
    } else {
      const elapsed = j.startedAt ? `（已运行 ${fmtDurShort(Date.now() - parseTime(j.startedAt))}）` : ''
      headline = `${stageText}：${stepLabel}${elapsed}`
      progress = {
        kind: 'step', stepLabel, stage: act?.stage ?? null, logFile: act?.logFile ?? null,
        logAgeSec: act?.logAgeSec ?? null, lastLine: act?.lastLine ?? null,
      }
    }
    if (j.resumeCount) { const fromStep = j.resumedFromStep ?? baseSteps; hints.push(`本任务为第 ${j.resumeCount} 次恢复续跑（从第 ${fromStep}${totalOverride ? `/${totalOverride}` : ''} 步继续，续跑方式 ${j.resumePlan?.strategy ?? '默认'}）。`) }
    const stoppedNow = (j.stops ?? []).map((x) => x.capability).filter(Boolean)
    hints.push(`运行期间请勿重启 dsh、不要手动启动${stoppedNow.length ? `被停的让位能力（${stoppedNow.join('、')}）` : '同组让位能力'}或停止任务进程；中途要查看效果/使用其它占用资源的程序请点上方「暂停任务」（或 lrc_pause_task），看完点「恢复任务」继续。`)
  } else if (activeWorkflow && pausedJobs.some((j) => j.workflowId === activeWorkflow.id)) {
    // 1.8.0：暂停态——进度与检查点已保存，进程已停止、显存/内存已释放
    // 1.9.2：只把“当前活动工作流”的暂停任务作为主状态；历史工作流的旧 paused 任务不再盖过最新任务
    const pj = pausedJobs.find((j) => j.workflowId === activeWorkflow.id)
    const pause = pj.pause ?? {}
    const pp = pause.progress ?? null
    const ck = pause.checkpoint ?? { kind: 'none' }
    const wf = workflows.find((w) => w.id === pj.workflowId) ?? activeWorkflow
    const stepIdx = wf ? (wf.steps ?? []).findIndex((s) => s.id === pj.stepId) : -1
    const step = stepIdx >= 0 ? wf.steps[stepIdx] : null
    const stepLabel = step ? `第 ${stepIdx + 1}/${(wf.steps ?? []).length} 步「${shortStepTitle(step.title)}」` : `步骤 ${pj.stepId}`
    verdict = 'paused'
    if (pp && pp.current != null && pp.total) {
      const pct = Math.min(100, Math.round((pp.current / pp.total) * 1000) / 10)
      headline = `已暂停：${stepLabel} — 已保存进度 ${pp.current}/${pp.total} 步（${pct}%）`
      progress = {
        kind: 'training', stepLabel, current: pp.current, total: pp.total, pct,
        secPerIt: pp.secPerIt ?? null, etaAt: null, etaSec: null, elapsedSec: pp.elapsedSec ?? null,
        loss: pp.loss ?? null, extra: pp.extra ?? null, stage: null, logFile: pp.logFile ?? null,
        logAgeSec: pp.logAgeSec ?? null, lastLine: pp.lastLine ?? null, paused: true,
      }
    } else {
      headline = `已暂停：${stepLabel}（尚未开始执行）`
      progress = { kind: 'step', stepLabel, stage: null, logFile: pp?.logFile ?? null, logAgeSec: null, lastLine: pp?.lastLine ?? null, paused: true }
    }
    hints.push('任务已停止，占用的资源已释放：可以安全查看效果或使用其它占用资源的程序。')
    if (ck && ck.kind !== 'none' && ck.path) {
      hints.push(`已保存检查点：${baseName(ck.path)}（第 ${ck.steps ?? '?'}${pp?.total ? `/${pp.total}` : ''} 步，${ck.kind === 'state' ? 'state 状态（含优化器）' : '权重检查点'}）；恢复将从该检查点续跑。`)
    } else if (!pause.queued) {
      hints.push('未找到可用检查点：恢复时会从该步骤开头重跑（暂停前进度已记录，但无法续算）；长任务可在 runCommand 带定期保存检查点参数，或在能力/步骤上配置 resumeCommand 模板。')
    }
    hints.push('查看完成后点击上方「恢复任务」（或调用 lrc_resume_task）：会先自动清理同组占用资源的其它能力并校验资源，再接着进度继续。')
  } else if (leaseOnly) {
    verdict = 'running'
    headline = `有任务正在占用资源：${leaseOnly.capability}${leaseOnly.stepId ? ` · 步骤 ${leaseOnly.stepId}` : ''}（会话 ${shortId(leaseOnly.sessionId)}）`
    hints.push(`有会话持有互斥租约（${leaseOnly.group ?? 'default'} 组，可能正在直接执行步骤）；若该会话已结束而租约仍在，调用 lrc_release 释放。`)
  } else if (lastWfJob && lastWfJob.status === 'failed') {
    verdict = 'failed'
    headline = `上次执行失败：步骤 ${lastWfJob.stepId} 退出码 ${lastWfJob.exitCode ?? '—'}${lastWfJob.error ? `（${String(lastWfJob.error).slice(0, 140)}）` : ''}`
    hints.push('查看「委托任务」里的日志末尾定位原因。修好后：在会话里 lrc_update_workflow 标 failed/pending（或重新 lrc_plan_workflow），再 lrc_delegate 重试。')
    if (lastWfJob.wakeOk === false) hints.push(`上次唤醒会话失败（${lastWfJob.wakeError ?? '未知'}）：重开会话后调用 lrc_resume_session 继续。`)
    if ((lastWfJob.restarts ?? []).some((r) => !r.healthy)) hints.push('被停能力重启后未就绪（端口未开）：检查 startCommand 与引擎日志，会话模型可能不可用。')
  } else if (failedStep || blockedGate) {
    verdict = 'blocked'
    const stp = failedStep
    headline = stp
      ? `工作流阻塞：步骤 ${stp.id}「${stp.title}」已失败${stp.note ? ` — ${String(stp.note).slice(0, 100)}` : ''}`
      : `工作流阻塞：smoke 闸门未通过（${blockedGate?.id ?? '—'}）`
    hints.push('依赖该步骤的后续步骤已被标 blocked；修复后用 lrc_update_workflow 标 pending 重试，或重新编排。')
  } else if (activeOrphans.length > 0) {
    verdict = 'stalled'
    headline = `疑似会话中断：步骤 ${activeOrphans.map((o) => o.stepId).join('、')} 停在 running，但没有任何租约或委托任务`
    hints.push('若对应会话已结束：用 lrc_update_workflow 把该步骤标回 pending，或重新 lrc_plan_workflow；会话恢复后可 lrc_delegate 继续。')
  } else if (activeWorkflow && activeWorkflow.status !== 'completed') {
    // 1.9.2：委托任务已成功结束但步骤仍停在 running（会话还没标记 done，例如唤醒后模型请求失败）→ 明确提示
    const doneStep = (activeWorkflow.steps ?? []).find((st) => st.status === 'running' &&
      jobs.some((j) => j.workflowId === activeWorkflow.id && j.stepId === st.id && j.status === 'succeeded'))
    const pendingSteps = (activeWorkflow.steps ?? []).filter((s) => s.status === 'pending' || s.status === 'blocked').length
    const ageMin = activeWorkflow.updatedAt ? (Date.now() - parseTime(activeWorkflow.updatedAt)) / 60000 : 0
    if (doneStep) {
      const jj = jobs.filter((j) => j.workflowId === activeWorkflow.id && j.stepId === doneStep.id && j.status === 'succeeded').pop()
      verdict = 'waiting'
      headline = `等待继续：步骤 ${doneStep.id}「${shortStepTitle(doneStep.title)}」的委托任务已成功结束（${jj?.id ?? '—'}），但步骤仍为 running`
      hints.push('任务本身已成功（exit 0），不是中断：等待会话 AI 将步骤标记 done 并继续下一步（成功结束默认会自动唤醒会话）；若未自动继续，给会话发一条消息让 AI 调 lrc_status 查看结果后继续即可。')
    } else if (pendingSteps > 0 && ageMin > 10) {
      verdict = 'stalled'
      headline = `疑似中断：工作流 ${activeWorkflow.id} 已约 ${Math.round(ageMin)} 分钟没有进展（下一步 ${activeWorkflow.nextStepId ?? '—'}）`
      hints.push('检查会话是否还在运行、它依赖的本地能力是否仍可用；恢复后继续 lrc_delegate 或 lrc_acquire。')
    } else {
      verdict = 'waiting'
      const nxIdx = (activeWorkflow.steps ?? []).findIndex((s) => s.id === activeWorkflow.nextStepId)
      const nx = nxIdx >= 0 ? activeWorkflow.steps[nxIdx] : null
      headline = nx
        ? `等待继续：下一步 第 ${nxIdx + 1}/${activeWorkflow.steps.length} 步「${shortStepTitle(nx.title)}」`
        : `等待继续：下一步 ${activeWorkflow.nextStepId ?? '—'}`
      if (activeWorkflow.gate?.required && activeWorkflow.gate?.status === 'pending') {
        hints.push(`最小量测试闸门待通过（smoke ${activeWorkflow.gate.done ?? 0}/${activeWorkflow.gate.total ?? 0}）：先完成 smoke 步骤。`)
      }
    }
  } else if (activeWorkflow && activeWorkflow.status === 'completed') {
    verdict = 'done'
    const unfinishedOthers = workflows.filter((w) => w.id !== activeWorkflow.id && w.status !== 'completed')
    headline = unfinishedOthers.length === 0
      ? '全部工作流已完成'
      : `最近工作流已完成：${String(activeWorkflow.goal || activeWorkflow.id).slice(0, 48)}`
    if (unfinishedOthers.length > 0) hints.push(`另有 ${unfinishedOthers.length} 个历史未完成工作流（失败/暂停），不影响本次完成判定；如需继续请在对应会话处理或重新编排。`)
  }

  // 能力健康提示（不改 verdict，只作为附加提示）
  let caps = []
  try { caps = console_?.capabilityList?.() ?? [] } catch { caps = [] }
  const declaredCaps = caps.filter((c) => c.declared)
  // 实时端口探测（registry.probe 可能是旧快照；能力被停掉后仍显示「运行中」会误导）
  const liveOpen = {}
  await Promise.all(declaredCaps.filter((c) => c.port).map(async (c) => {
    liveOpen[String(c.port)] = await probePortLive(console_, Number(c.port))
  }))
  const neededCaps = new Set()
  if (activeWorkflow && activeWorkflow.status !== 'completed') {
    for (const st of activeWorkflow.steps ?? []) {
      if (st.status === 'pending' || st.status === 'running' || st.status === 'blocked' || st.status === 'paused') neededCaps.add(st.capability)
    }
  }
  const down = declaredCaps.filter((c) => c.port && !c.healthy && !liveOpen[String(c.port)] && (neededCaps.size === 0 || neededCaps.has(c.id)))
  if (verdict !== 'running' && verdict !== 'done' && verdict !== 'paused' && down.length > 0) {
    hints.push(`当前未监听的能力：${down.map((c) => `${c.id}(端口 ${c.port})`).join('、')}——若任务依赖它执行下一步，需先按该能力的 startCommand/启动方式恢复它。`)
  }

  return {
    app: APP,
    version,
    diskVersion,
    versionOutdated,
    generatedAt: new Date().toISOString(),
    dashboardUrl,
    verdict,
    verdictLabel: VERDICT_LABEL[verdict] ?? verdict,
    headline,
    hints,
    progress,
    controls: {
      canPause: activeJobs.length > 0,
      canResume: activeJobs.length === 0 && Boolean(activeWorkflow && pausedJobs.some((j) => j.workflowId === activeWorkflow.id)),
      pausedJobId: (activeWorkflow && pausedJobs.find((j) => j.workflowId === activeWorkflow.id)?.id) || null,
    },
    activeWorkflowId: activeWorkflow?.id ?? null,
    activeWorkflowGoal: activeWorkflow?.goal ?? null,
    workflows: sortedWfs.map((w) => ({
      id: w.id, goal: w.goal, status: w.status, dynamic: Boolean(w.dynamic),
      nextStepId: w.nextStepId ?? null,
      gate: w.gate ?? null,
      updatedAt: w.updatedAt ?? null,
      steps: (w.steps ?? []).map((s) => ({
        id: s.id, title: s.title, capability: s.capability, phase: s.phase ?? null,
        status: s.status, feasible: s.feasible !== false, note: s.note ?? null, boundary: s.boundary ?? null,
        dependsOn: s.dependsOn ?? [],
      })),
      boundaries: w.boundaries ?? [],
      orphans: (() => { try { return console_?._orphanRunningSteps?.(w) ?? [] } catch { return [] } })(),
    })),
    leases: leases.map((l) => ({ ...l, sessionId: l.sessionId, sessionShort: shortId(l.sessionId) })),
    waiters,
    sessions: sessions.map((s) => ({
      sessionId: s.sessionId, sessionShort: shortId(s.sessionId), state: s.state, reason: s.reason ?? null,
      wakeOk: s.wakeOk ?? null, checkpoint: s.checkpoint ?? null,
    })),
    jobs: jobs.slice(-8).map((j) => ({
      id: j.id, workflowId: j.workflowId ?? null, stepId: j.stepId ?? null, capability: j.capability ?? null,
      phase: j.phase ?? null, status: j.status, stage: j.stage ?? null, exitCode: j.exitCode ?? null,
      error: j.error ?? null, createdAt: j.createdAt ?? null, startedAt: j.startedAt ?? null, finishedAt: j.finishedAt ?? null,
      durationMs: j.durationMs ?? null, logPath: j.logPath ?? null,
      stops: j.stops ?? [], restarts: j.restarts ?? [],
      wakeOk: j.wakeOk ?? null, wakeError: j.wakeError ?? null, warnings: j.warnings ?? [],
      tail: j.tail ? String(j.tail).slice(-900) : null,
      liveTail: (j.status === 'running' || j.status === 'queued' || j.status === 'paused') ? readLiveLogTail(console_?.dataDir, j.id) : null,
      cwd: j.cwd ?? null,
      activity: (j.status === 'running' || j.status === 'queued') ? readJobActivity(j, console_?.dataDir) : null,
      progressBase: j.progressBase ?? 0,
      progressTotal: j.progressTotal ?? null,
      resumeCount: j.resumeCount ?? 0,
      pausedAt: j.pausedAt ?? null,
      pauseInfo: j.status === 'paused' ? {
        reason: j.pause?.reason ?? null,
        queued: Boolean(j.pause?.queued),
        progress: j.pause?.progress ?? null,
        checkpoint: j.pause?.checkpoint ? { kind: j.pause.checkpoint.kind, name: baseName(j.pause.checkpoint.path), steps: j.pause.checkpoint.steps ?? null, epoch: j.pause.checkpoint.epoch ?? null } : null,
      } : null,
    })),
    capabilities: declaredCaps.map((c) => {
      const portOpenNow = c.port ? Boolean(liveOpen[String(c.port)]) : null
      return {
        id: c.id, label: c.label, kind: c.kind, group: c.group, appPath: c.appPath ?? null, port: c.port ?? null,
        found: c.found, healthy: c.healthy, portOpen: Boolean(c.portOpen),
        portOpenNow,
        aliveNow: portOpenNow != null ? portOpenNow : c.healthy,
        evidence: (c.evidence ?? []).slice(0, 4), checkedAt: c.checkedAt ?? null,
      }
    }),
    resources: {
      totalRamMb: resources?.totalRamMb ?? null,
      freeRamMb: resources?.freeRamMb ?? null,
      gpuUsedMb: gpu?.usedMb ?? null,
      gpuFreeMb: gpu?.freeMb ?? (resources?.gpuFreeMb ?? null),
      gpuTotalMb: gpu?.totalMb ?? (resources?.gpuTotalMb ?? null),
      gpuUtilPct: gpu?.utilizationPct ?? null,
      sampledAt: new Date().toISOString(),
    },
  }
}

function escJson(v) {
  return JSON.stringify(v).replace(/</g, '\\u003c')
}

/** 读取 POST JSON 请求体（面板只监听 127.0.0.1；限制 64KB 防滥用）。 */
function readJsonBody(req, limit = 65536) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size <= limit) chunks.push(c)
    })
    req.on('end', () => {
      if (size === 0) return resolve({})
      if (size > limit) return resolve({})
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(v && typeof v === 'object' ? v : {})
      } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

function renderHtmlPage(version) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>本地资源自动调度控制台 · 任务状态</title>
<style>
  :root { --bg:#eef2f9; --card:#ffffff; --line:#e4e9f2; --text:#0f172a; --muted:#64748b; --soft:#f8fafc; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; }
  body { background: var(--bg); color: var(--text); font: 14px/1.55 "Segoe UI","Microsoft YaHei","PingFang SC",system-ui,-apple-system,sans-serif; -webkit-font-smoothing: antialiased; }
  .wrap { max-width: 1220px; margin: 0 auto; padding: 18px 22px 44px; }
  .top { display:flex; align-items:center; gap:10px; margin-bottom:14px; flex-wrap:wrap; }
  .logo { width: 30px; height: 30px; border-radius: 9px; background: linear-gradient(135deg,#1d4ed8,#38bdf8); display:flex; align-items:center; justify-content:center; color:#fff; font-weight:700; font-size:11px; letter-spacing:.02em; }
  .top h1 { font-size: 17px; margin: 0; letter-spacing:.01em; }
  .top .ver { font-size: 11.5px; color: var(--muted); background:#fff; border:1px solid var(--line); border-radius: 999px; padding: 1px 8px; }
  .top .spacer { flex:1; }
  .conn { font-size: 12px; color: var(--muted); display:flex; align-items:center; gap:6px; }
  .conn i { width:8px; height:8px; border-radius:50%; background:#22c55e; display:inline-block; }
  .conn.bad i { background:#ef4444; } .conn.bad { color:#dc2626; font-weight:600; }

  .ctl { display:flex; align-items:center; gap:10px; margin: 0 0 14px; flex-wrap:wrap; background:#fff; border:1px solid var(--line); border-radius: 12px; padding: 9px 12px; box-shadow: 0 2px 8px rgba(15,23,42,.04); }
  .ctl[hidden] { display:none; }
  .ctl .ctl-msg { flex:1; min-width:180px; font-size:12.5px; color:#475569; }
  .ctl .ctl-msg.ok { color:#166534; font-weight:600; }
  .ctl .ctl-msg.bad { color:#b91c1c; font-weight:600; }
  .btn { border:0; border-radius:10px; padding:9px 16px; font-size:13px; font-weight:650; cursor:pointer; font-family:inherit; box-shadow:0 3px 10px rgba(15,23,42,.12); transition: transform .08s ease, box-shadow .15s ease; white-space:nowrap; }
  .btn:hover { transform: translateY(-1px); } .btn:active { transform: translateY(0); }
  .btn:disabled { opacity:.6; cursor:default; transform:none; }
  .btn.pause { background:#f59e0b; color:#fff; } .btn.resume { background:#0d9488; color:#fff; }

  .hero { border-radius: 18px; padding: 22px 26px 20px; color:#fff; margin-bottom: 16px; position: relative; overflow:hidden; box-shadow: 0 14px 34px rgba(15,23,42,.16); }
  .hero::after { content:''; position:absolute; right:-60px; top:-70px; width: 260px; height: 260px; border-radius:50%; background: rgba(255,255,255,.10); pointer-events:none; }
  .hero::before { content:''; position:absolute; right:40px; bottom:-120px; width: 220px; height: 220px; border-radius:50%; background: rgba(255,255,255,.07); pointer-events:none; }
  .v-running { background: linear-gradient(135deg,#0f3ea8 0%,#2563eb 55%,#3b82f6 100%); }
  .v-paused  { background: linear-gradient(135deg,#115e59 0%,#0d9488 60%,#14b8a6 100%); }
  .v-waiting { background: linear-gradient(135deg,#92400e 0%,#d97706 60%,#f59e0b 100%); }
  .v-stalled { background: linear-gradient(135deg,#7f1d1d 0%,#dc2626 60%,#ef4444 100%); }
  .v-failed  { background: linear-gradient(135deg,#7f1d1d 0%,#b91c1c 60%,#ef4444 100%); }
  .v-blocked { background: linear-gradient(135deg,#7c2d12 0%,#ea580c 60%,#fb923c 100%); }
  .v-done    { background: linear-gradient(135deg,#14532d 0%,#16a34a 60%,#22c55e 100%); }
  .v-idle    { background: linear-gradient(135deg,#334155 0%,#64748b 60%,#94a3b8 100%); }
  .hero-top { display:flex; align-items:center; gap:10px; margin-bottom:8px; position:relative; z-index:1; }
  .pill { display:inline-flex; align-items:center; gap:6px; background: rgba(255,255,255,.20); border:1px solid rgba(255,255,255,.35); color:#fff; border-radius: 999px; padding: 3px 12px; font-size: 12.5px; font-weight:600; letter-spacing:.02em; }
  .pill i { width:7px; height:7px; border-radius:50%; background:#fff; display:inline-block; animation: pulse 1.6s ease-in-out infinite; }
  .hero:not(.v-running) .pill i { animation: none; }
  @keyframes pulse { 0%,100% { opacity:1; transform:scale(1);} 50% { opacity:.35; transform:scale(.8);} }
  .hero .since { font-size: 12.5px; opacity:.85; margin-left:auto; }
  .hero h2 { margin: 0 0 4px; font-size: 22px; line-height:1.4; font-weight:650; position:relative; z-index:1; }
  .hero .subline { font-size: 13px; opacity:.92; position:relative; z-index:1; }
  .hero .prog { margin-top: 12px; position:relative; z-index:1; }
  .hero .prog .track { height: 10px; border-radius: 999px; background: rgba(255,255,255,.25); overflow:hidden; }
  .hero .prog .track > i { display:block; height:100%; border-radius:999px; background:#fff; transition: width .6s ease; }
  .hero .prog .track.indeterminate > i { width: 35% !important; animation: slide 1.4s ease-in-out infinite; }
  @keyframes slide { 0% { margin-left:-35%; } 100% { margin-left:100%; } }
  .hero .prog .meta { display:flex; justify-content:space-between; gap:12px; font-size: 12.5px; margin-top:6px; opacity:.95; flex-wrap:wrap; }
  .hero ul { margin: 10px 0 0; padding-left: 18px; font-size: 13px; position:relative; z-index:1; }
  .hero ul li { margin: 2px 0; }

  .card { background: var(--card); border:1px solid var(--line); border-radius: 14px; padding: 16px 18px; margin-bottom: 16px; box-shadow: 0 2px 8px rgba(15,23,42,.04); }
  .card-head { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom: 12px; }
  .card-head h3 { margin:0; font-size: 14px; font-weight:650; color:#1e293b; letter-spacing:.01em; display:flex; align-items:center; gap:8px; }
  .card-head h3::before { content:''; width:4px; height:14px; border-radius:2px; background:#3b82f6; display:inline-block; }
  .card-head .muted { white-space: nowrap; overflow:hidden; text-overflow:ellipsis; max-width: 60%; }
  .muted { color: var(--muted); font-size: 12px; }

  .stepper { display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
  .st { border:1px solid var(--line); border-radius: 12px; padding: 12px 12px 10px; background: var(--soft); position: relative; min-width:0; }
  .st.done { background:#f0fdf4; border-color:#bbf7d0; }
  .st.running { background:#eff6ff; border-color:#bfdbfe; box-shadow: 0 0 0 3px rgba(59,130,246,.10); }
  .st.paused { background:#f0fdfa; border-color:#99f6e4; box-shadow: 0 0 0 3px rgba(13,148,136,.10); }
  .st.failed { background:#fef2f2; border-color:#fecaca; }
  .st.blocked { background:#fff7ed; border-color:#fed7aa; }
  .st-top { display:flex; align-items:center; gap:8px; margin-bottom: 6px; }
  .st-num { width: 22px; height: 22px; border-radius: 50%; background:#e2e8f0; color:#475569; font-size:12px; font-weight:700; display:flex; align-items:center; justify-content:center; flex:none; }
  .st.done .st-num { background:#16a34a; color:#fff; }
  .st.running .st-num { background:#2563eb; color:#fff; }
  .st.paused .st-num { background:#0d9488; color:#fff; }
  .st.failed .st-num { background:#dc2626; color:#fff; }
  .st.blocked .st-num { background:#ea580c; color:#fff; }
  .st-state { font-size: 11.5px; font-weight:600; padding: 1px 8px; border-radius: 999px; margin-left:auto; white-space:nowrap; }
  .st.done .st-state { background:#dcfce7; color:#166534; }
  .st.running .st-state { background:#dbeafe; color:#1e40af; }
  .st.paused .st-state { background:#ccfbf1; color:#115e59; }
  .st.failed .st-state { background:#fee2e2; color:#991b1b; }
  .st.blocked .st-state { background:#ffedd5; color:#9a3412; }
  .st.pending .st-state, .st.skipped .st-state { background:#f1f5f9; color:#64748b; }
  .st-title { font-size: 13px; font-weight: 600; line-height:1.4; word-break: break-word; }
  .st-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
  .st details { margin-top: 6px; }
  .st summary { font-size: 11.5px; color:#2563eb; cursor:pointer; outline:none; }
  .st details p { margin: 5px 0 0; font-size: 12px; color:#475569; word-break: break-word; white-space: pre-wrap; }
  .gate-line { margin-top: 12px; font-size: 12px; color:#475569; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .gate-line .bar { flex:1; min-width: 120px; height: 7px; border-radius: 999px; background:#e2e8f0; overflow:hidden; }
  .gate-line .bar > i { display:block; height:100%; background:#16a34a; border-radius:999px; }
  .wf-goal { font-size: 12.5px; color:#475569; margin: 0 0 10px; }

  .cols { display:grid; grid-template-columns: 1.25fr 1fr; gap: 16px; align-items:start; }
  @media (max-width: 960px) { .cols { grid-template-columns: 1fr; } }
  .card-inner { color: var(--muted); font-size: 12.5px; }

  pre.log { background:#0b1220; color:#dbe4f3; border-radius: 10px; padding: 12px 13px; font-size: 12px; line-height:1.55; overflow:auto; max-height: 230px; white-space: pre-wrap; word-break: break-all; margin: 0; font-family: ui-monospace, Consolas, "Cascadia Mono", monospace; }
  .live-head { display:flex; align-items:center; gap:8px; margin-bottom: 8px; font-size: 12.5px; color:#475569; flex-wrap:wrap; }
  .dot { width:8px; height:8px; border-radius:50%; display:inline-block; background:#cbd5e1; flex:none; }
  .dot.ok { background:#16a34a; } .dot.warn { background:#f59e0b; } .dot.off { background:#94a3b8; } .dot.run { background:#2563eb; }

  .job-row { display:flex; align-items:center; gap:10px; padding: 8px 0; border-top: 1px solid #f1f5f9; font-size: 12.5px; flex-wrap:wrap; }
  .job-row:first-child { border-top: 0; padding-top: 0; }
  .job-row .when { color: var(--muted); width: 86px; flex:none; font-variant-numeric: tabular-nums; }
  .job-row .what { flex:1; min-width: 120px; font-weight: 600; color:#334155; }
  .job-row .why { color:#991b1b; width:100%; font-size:12px; padding-left: 136px; margin-top:-4px; }
  .badge { display:inline-block; padding: 1px 9px; border-radius: 999px; font-size: 11.5px; font-weight:600; white-space:nowrap; }
  .b-done { background:#dcfce7; color:#166534; } .b-run { background:#dbeafe; color:#1e40af; }
  .b-pause { background:#ccfbf1; color:#115e59; }
  .b-fail { background:#fee2e2; color:#991b1b; } .b-idle { background:#f1f5f9; color:#64748b; }

  .res-item { margin-bottom: 12px; }
  .res-item:last-child { margin-bottom: 0; }
  .res-top { display:flex; justify-content:space-between; font-size: 12.5px; margin-bottom: 4px; gap: 8px; }
  .res-top b { font-weight:600; color:#334155; }
  .track { height: 8px; border-radius: 999px; background:#e8edf5; overflow:hidden; }
  .track > i { display:block; height:100%; border-radius: 999px; background:#3b82f6; transition: width .5s ease; }
  .track.gpu > i { background:#8b5cf6; } .track.ram > i { background:#0ea5e9; }
  .track.warn > i { background:#f59e0b; }

  .cap { display:flex; align-items:flex-start; gap:8px; padding: 7px 0; border-top: 1px solid #f1f5f9; }
  .cap:first-child { border-top: 0; padding-top: 0; }
  .cap .dot { margin-top: 6px; }
  .cap .name { font-weight:600; font-size: 12.5px; color:#334155; }
  .cap .meta { font-size: 11.5px; color: var(--muted); word-break: break-all; }
  .cap .state { margin-left:auto; font-size: 11.5px; color:#475569; white-space:nowrap; }

  footer { text-align:center; color:#94a3b8; font-size: 11.5px; margin-top: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="logo">LRC</div>
    <h1>本地资源自动调度控制台</h1>
    <span class="ver" id="ver">v${version}</span>
    <span class="spacer"></span>
    <span class="conn" id="conn"><i></i><span id="conn-text">连接中…</span></span>
  </div>

  <div class="ctl" id="ctl" hidden>
    <div class="ctl-msg" id="ctl-msg">暂停会保存进度与最新检查点、停止任务并释放占用资源；恢复会先清理同组占用资源的能力，再从检查点/续跑模板继续。</div>
    <button id="btn-pause" class="btn pause" hidden>暂停任务（释放占用资源）</button>
    <button id="btn-resume" class="btn resume" hidden>恢复任务（清理后继续）</button>
  </div>

  <section id="hero" class="hero v-idle">
    <div class="hero-top">
      <span class="pill"><i></i><span id="hero-pill">空闲</span></span>
      <span class="since" id="hero-since"></span>
    </div>
    <h2 id="headline">加载中…</h2>
    <div class="subline" id="subline"></div>
    <div class="prog" id="prog" hidden>
      <div class="track" id="prog-track"><i id="prog-fill" style="width:0%"></i></div>
      <div class="meta"><span id="prog-left"></span><span id="prog-right"></span></div>
    </div>
    <ul id="hints"></ul>
  </section>

  <section class="card">
    <div class="card-head"><h3>任务进度</h3><span class="muted" id="wf-meta"></span></div>
    <p class="wf-goal" id="wf-goal"></p>
    <div class="stepper" id="stepper"></div>
    <div id="wf-extra"></div>
  </section>

  <div class="cols">
    <div>
      <section class="card">
        <div class="card-head"><h3>现在正在做什么</h3><span class="muted" id="live-meta"></span></div>
        <div id="live-body" class="card-inner">加载中…</div>
      </section>
      <section class="card">
        <div class="card-head"><h3>执行记录</h3><span class="muted">最近的委托执行</span></div>
        <div id="jobs-body" class="card-inner">加载中…</div>
      </section>
    </div>
    <div>
      <section class="card">
        <div class="card-head"><h3>电脑资源</h3><span class="muted" id="res-meta"></span></div>
        <div id="res-body" class="card-inner">加载中…</div>
      </section>
      <section class="card">
        <div class="card-head"><h3>本地应用</h3></div>
        <div id="caps-body" class="card-inner">加载中…</div>
      </section>
      <section class="card">
        <div class="card-head"><h3>其它</h3></div>
        <div id="meta-body" class="card-inner">—</div>
      </section>
    </div>
  </div>
  <footer>状态面板 · 支持暂停/恢复 · 每 1.5 秒自动刷新 · 由 dsh-local-resource-console 提供</footer>
</div>
<script>
(function () {
  var STEP_STATE = { done: '已完成', running: '进行中', paused: '已暂停', pending: '等待中', failed: '失败', blocked: '被阻塞', skipped: '已跳过' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function el(id) { return document.getElementById(id); }
  function fmtDur(ms) {
    if (ms == null) return '';
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
    return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分';
  }
  function fmtAge(sec) { if (sec == null) return '—'; if (sec < 60) return sec + ' 秒前'; if (sec < 3600) return Math.round(sec / 60) + ' 分钟前'; return Math.round(sec / 3600) + ' 小时前'; }
  function fmtTime(iso) { if (!iso) return '—'; var t = Date.parse(iso); if (!t) return '—'; var d = new Date(t); return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  function fmtClock(iso) { var t = Date.parse(iso); if (!t) return '—'; var d = new Date(t); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  function shortTitle(t) { var x = String(t || '').replace(/（[^）]*）/g, '').replace(/\\([^)]*\\)/g, '').trim(); return x.length > 24 ? x.slice(0, 24) + '…' : x; }
  // 1.6.5：把日志按“最新在上”重排（倒序、去空行、回车统一成换行），刷新后第一眼就是当前进度
  function logNewestFirst(text) {
    var nl = String.fromCharCode(10);
    var t = String(text == null ? '' : text).split(String.fromCharCode(13)).join(nl);
    var lines = t.split(nl);
    var out = [];
    for (var i = lines.length - 1; i >= 0; i--) {
      var ln = lines[i];
      if (!ln.trim()) continue;
      out.push(ln);
    }
    return out.join(nl);
  }

  function render(d) {
    var hero = el('hero');
    hero.className = 'hero v-' + d.verdict;
    el('hero-pill').textContent = d.verdictLabel || d.verdict;
    el('headline').textContent = d.headline || '';
    el('subline').textContent = d.activeWorkflowGoal ? ('目标：' + d.activeWorkflowGoal) : '';

    // 1.8.0：暂停/恢复按钮（运行中显示暂停，暂停时显示恢复）
    var ctl = d.controls || {};
    var btnP = el('btn-pause'), btnR = el('btn-resume');
    btnP.hidden = !ctl.canPause;
    btnR.hidden = !ctl.canResume;
    el('ctl').hidden = !(ctl.canPause || ctl.canResume);
    btnR.textContent = ctl.canResume && ctl.pausedJobId ? ('恢复任务（' + ctl.pausedJobId + ' · 清理后继续）') : '恢复任务（清理后继续）';

    var prog = d.progress;
    var pg = el('prog');
    if (prog && prog.kind === 'training' && prog.pct != null) {
      pg.hidden = false;
      el('prog-track').className = 'track';
      el('prog-fill').style.width = prog.pct + '%';
      el('prog-left').textContent = '第 ' + prog.current + ' / ' + prog.total + ' 步（' + prog.pct + '%）' + (prog.loss != null ? ' · loss ' + prog.loss : '');
      var right = [];
      if (prog.secPerIt != null) right.push(prog.secPerIt + ' 秒/步');
      if (prog.etaAt) right.push('预计 ' + fmtClock(prog.etaAt) + ' 完成');
      if (prog.logAgeSec != null) right.push('日志 ' + fmtAge(prog.logAgeSec) + ' 更新');
      el('prog-right').textContent = right.join(' · ');
    } else if (prog && prog.kind === 'step' && (d.verdict === 'running' || d.verdict === 'paused')) {
      pg.hidden = false;
      el('prog-track').className = 'track' + (d.verdict === 'running' ? ' indeterminate' : '');
      el('prog-fill').style.width = '35%';
      el('prog-left').textContent = prog.stepLabel || '正在执行';
      var r2 = [];
      if (prog.logAgeSec != null) r2.push('日志 ' + fmtAge(prog.logAgeSec) + ' 更新');
      if (prog.stage && prog.stage.name) r2.push('阶段 ' + prog.stage.name);
      if (d.verdict === 'paused') r2.push('已暂停，等待恢复');
      el('prog-right').textContent = r2.join(' · ');
    } else {
      pg.hidden = true;
    }
    el('hints').innerHTML = (d.hints || []).map(function (h) { return '<li>' + esc(h) + '</li>'; }).join('');
    if (d.versionOutdated) { el('ver').textContent = 'v' + (d.version || '') + '（磁盘 v' + (d.diskVersion || '') + '，重启 dsh 生效）'; }

    var wfs = d.workflows || [];
    var active = null;
    for (var i = 0; i < wfs.length; i++) { if (wfs[i].id === d.activeWorkflowId) { active = wfs[i]; break; } }
    if (!active && wfs.length) active = wfs[0];
    if (!active) {
      el('wf-goal').textContent = '还没有工作流：会话侧 AI 调用 lrc_plan_workflow 动态编排后，这里会显示每一步的进度。';
      el('stepper').innerHTML = '';
      el('wf-extra').innerHTML = '';
      el('wf-meta').textContent = '';
    } else {
      el('wf-goal').textContent = active.goal || '';
      el('wf-meta').textContent = (active.dynamic ? '动态编排 · ' : '') + '状态 ' + (active.status || '—');
      var steps = active.steps || [];
      var html = '';
      for (var k = 0; k < steps.length; k++) {
        var s = steps[k];
        var st = s.status || 'pending';
        var phase = s.phase === 'smoke' ? '冒烟测试' : (s.phase === 'main' ? '正式' : '');
        var extra = phase ? (' · ' + phase) : '';
        var noteHtml = '';
        if (s.note) noteHtml = '<details><summary>详情</summary><p>' + esc(s.note) + '</p></details>';
        if (s.boundary) noteHtml += '<div style="font-size:11.5px;color:#b45309;margin-top:4px">边界：' + esc(s.boundary) + '</div>';
        html += '<div class="st ' + esc(st) + '">' +
          '<div class="st-top"><div class="st-num">' + (k + 1) + '</div>' +
          '<span class="st-state">' + esc(STEP_STATE[st] || st) + '</span></div>' +
          '<div class="st-title">' + esc(shortTitle(s.title)) + '</div>' +
          '<div class="st-sub">' + esc((s.capability || '') + extra) + '</div>' +
          noteHtml + '</div>';
      }
      el('stepper').innerHTML = html;
      var gate = active.gate || {};
      var extraHtml = '';
      if (gate.required) {
        var gp = gate.total ? Math.round((gate.done || 0) / gate.total * 100) : 0;
        var gtxt = gate.status === 'passed' ? '已通过' : (gate.status === 'blocked' ? '未通过（冒烟测试失败）' : '等待通过');
        extraHtml += '<div class="gate-line"><span>最小量测试闸门：' + esc(gtxt) + '（' + (gate.done || 0) + '/' + (gate.total || 0) + '）</span><div class="bar"><i style="width:' + gp + '%"></i></div></div>';
      }
      if (active.orphans && active.orphans.length) extraHtml += '<div style="font-size:12px;color:#b91c1c;margin-top:8px">注意：步骤 ' + esc(active.orphans.join('、')) + ' 停在运行中，但没有对应的任务或资源占用（可能是上次会话中断留下的）。</div>';
      el('wf-extra').innerHTML = extraHtml;
    }

    var jobs = d.jobs || [];
    var last = jobs.length ? jobs[jobs.length - 1] : null;
    var liveHtml = '';
    var liveMeta = '';
    if (last && (last.status === 'running' || last.status === 'queued')) {
      var act = last.activity || null;
      var tailText = (last.liveTail || last.tail || '');
      if (act && act.lastLine && !tailText) tailText = act.lastLine;
      if (act && act.step) {
        liveMeta = '步骤 ' + last.stepId + ' · ' + act.logFile + ' · ' + fmtAge(act.logAgeSec) + '更新';
      } else {
        liveMeta = '步骤 ' + last.stepId + (last.startedAt ? ' · 已运行 ' + fmtDur(Date.now() - Date.parse(last.startedAt)) : '');
      }
      liveHtml = '<div class="live-head"><span class="dot run"></span>任务正在运行' + (last.startedAt ? '（已运行 ' + fmtDur(Date.now() - Date.parse(last.startedAt)) + '）' : '') + '</div>' +
        '<pre class="log">' + esc(tailText ? logNewestFirst(tailText.slice(-2400)) : '（暂未拿到日志输出）') + '</pre>';
    } else if (last && last.status === 'paused') {
      var pi = last.pauseInfo || {};
      var ck2 = pi.checkpoint || {};
      liveMeta = '已暂停' + (ck2.name ? ' · 检查点 ' + ck2.name : '');
      liveHtml = '<div class="live-head"><span class="dot warn"></span><b style="color:#115e59">任务已暂停（占用资源已释放）</b>' + (last.pausedAt ? ' · ' + fmtTime(last.pausedAt) + ' 暂停' : '') + '</div>' +
        '<pre class="log">' + esc(logNewestFirst((last.liveTail || last.tail || '（无日志）').slice(-2000))) + '</pre>';
    } else if (last && last.status === 'failed') {
      liveMeta = '最近一次失败';
      liveHtml = '<div class="live-head"><span class="dot warn"></span><b style="color:#b91c1c">上次执行失败：步骤 ' + esc(last.stepId) + '（退出码 ' + esc(last.exitCode) + '）</b></div>' +
        (last.error ? '<div style="color:#991b1b;margin-bottom:6px">' + esc(last.error) + '</div>' : '') +
        '<pre class="log">' + esc(logNewestFirst((last.tail || '（无日志）').slice(-1600))) + '</pre>';
    } else if (last) {
      liveMeta = '最近一次：' + (last.status === 'succeeded' ? '成功' : last.status);
      liveHtml = '<div class="live-head"><span class="dot ok"></span>最近一次执行：步骤 ' + esc(last.stepId) + ' · ' + (last.status === 'succeeded' ? '成功' : esc(last.status)) + (last.finishedAt ? ' · ' + fmtTime(last.finishedAt) : '') + '</div>' +
        '<pre class="log">' + esc(logNewestFirst((last.tail || '（无日志）').slice(-1200))) + '</pre>';
    } else {
      liveMeta = '';
      liveHtml = '<div class="muted">目前没有执行记录。</div>';
    }
    if (liveMeta) liveMeta += ' · 最新在上';
    el('live-meta').textContent = liveMeta;
    el('live-body').innerHTML = liveHtml;

    if (!jobs.length) {
      el('jobs-body').innerHTML = '<div class="muted">还没有执行记录。委托执行时这里会显示每次的结果。</div>';
    } else {
      var rows = '';
      var rev = jobs.slice().reverse();
      for (var r = 0; r < rev.length; r++) {
        var j = rev[r];
        var cls = j.status === 'succeeded' ? 'b-done' : (j.status === 'failed' ? 'b-fail' : (j.status === 'running' || j.status === 'queued' ? 'b-run' : (j.status === 'paused' ? 'b-pause' : 'b-idle')));
        var label = j.status === 'succeeded' ? '成功' : (j.status === 'failed' ? '失败' : (j.status === 'running' ? '进行中' : (j.status === 'queued' ? '排队中' : (j.status === 'paused' ? '已暂停' : j.status))));
        var dur = j.durationMs != null ? fmtDur(j.durationMs) : (j.status === 'running' && j.startedAt ? fmtDur(Date.now() - Date.parse(j.startedAt)) : '');
        rows += '<div class="job-row">' +
          '<span class="when">' + esc(fmtTime(j.startedAt || j.createdAt)) + '</span>' +
          '<span class="badge ' + cls + '">' + esc(label) + '</span>' +
          '<span class="what">步骤 ' + esc(j.stepId) + (j.phase === 'smoke' ? '（冒烟）' : '') + '</span>' +
          '<span class="muted">' + (j.exitCode != null ? '退出码 ' + esc(j.exitCode) : '') + (dur ? ' · ' + esc(dur) : '') + '</span>' +
          '</div>' +
          (j.status === 'failed' && j.error ? '<div class="why">' + esc(String(j.error).slice(0, 160)) + '</div>' : '');
      }
      el('jobs-body').innerHTML = rows;
    }

    var rs = d.resources || {};
    var rh = '';
    function track(cls, pctVal) { return '<div class="track ' + cls + (pctVal > 90 ? ' warn' : '') + '"><i style="width:' + Math.max(0, Math.min(100, pctVal)) + '%"></i></div>'; }
    function gb(v) { return v == null ? '—' : (v / 1024).toFixed(1) + ' GiB'; }
    if (rs.totalRamMb && rs.freeRamMb != null) {
      var ramUsed = rs.totalRamMb - rs.freeRamMb;
      var ramPct = Math.round(ramUsed / rs.totalRamMb * 100);
      rh += '<div class="res-item"><div class="res-top"><b>内存</b><span>已用 ' + gb(ramUsed) + ' / ' + gb(rs.totalRamMb) + '（' + ramPct + '%）</span></div>' + track('ram', ramPct) + '</div>';
    }
    if (rs.gpuTotalMb && rs.gpuUsedMb != null) {
      var gpuPct = Math.round(rs.gpuUsedMb / rs.gpuTotalMb * 100);
      rh += '<div class="res-item"><div class="res-top"><b>显存</b><span>已用 ' + gb(rs.gpuUsedMb) + ' / ' + gb(rs.gpuTotalMb) + '（' + gpuPct + '%）</span></div>' + track('gpu', gpuPct) + '</div>';
    }
    if (rs.gpuUtilPct != null) {
      rh += '<div class="res-item"><div class="res-top"><b>GPU 利用率</b><span>' + rs.gpuUtilPct + '%</span></div>' + track('gpu', rs.gpuUtilPct) + '</div>';
    }
    if (!rh) rh = '<div class="muted">资源数据暂不可用。</div>';
    el('res-body').innerHTML = rh;

    var caps = d.capabilities || [];
    var ch = '';
    for (var ci = 0; ci < caps.length; ci++) {
      var c = caps[ci];
      var alive = c.aliveNow != null ? c.aliveNow : c.healthy;
      var dt = alive ? 'ok' : (c.found ? 'warn' : 'off');
      var stt = c.port ? (alive ? '运行中' : '未监听') : (c.healthy ? '运行中' : (c.found ? '已找到，未运行' : '未找到'));
      ch += '<div class="cap"><span class="dot ' + dt + '"></span><div><div class="name">' + esc(c.id) + ' · ' + esc(shortTitle(c.label || '')) + '</div>' +
        '<div class="meta">' + (c.appPath ? esc(c.appPath) : '') + '</div></div>' +
        '<span class="state">' + esc(stt) + (c.port ? ' · :' + esc(c.port) : '') + '</span></div>';
    }
    if (!ch) ch = '<div class="muted">尚未声明任何本地能力。</div>';
    el('caps-body').innerHTML = ch;

    el('meta-body').innerHTML =
      '<div style="display:flex;justify-content:space-between;gap:10px"><span>面板地址</span><span>' + esc(d.dashboardUrl || '—') + '</span></div>' +
      '<div style="display:flex;justify-content:space-between;gap:10px"><span>概览生成时间</span><span>' + esc(fmtTime(d.generatedAt)) + '</span></div>' +
      '<div style="display:flex;justify-content:space-between;gap:10px"><span>数据来源</span><span>state.json / registry.json + 实时采样</span></div>';
  }

  var busy = false;
  function tick() {
    if (busy) return;
    busy = true;
    fetch('/api/overview', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      render(d);
      var c = el('conn');
      c.className = 'conn';
      el('conn-text').textContent = '实时连接 · ' + new Date().toLocaleTimeString();
      el('hero-since').textContent = '更新于 ' + new Date().toLocaleTimeString();
    }).catch(function () {
      var c = el('conn');
      c.className = 'conn bad';
      el('conn-text').textContent = '连接断开（dsh / 插件进程可能已退出）';
    }).then(function () { busy = false; });
  }

  // 1.8.0：暂停/恢复控制（POST /api/pause /api/resume；仅本机面板）
  function postAction(path, body) {
    var msg = el('ctl-msg');
    msg.className = 'ctl-msg';
    msg.textContent = path === '/api/pause' ? '正在暂停任务并释放占用资源…' : '正在清理同组占用资源的能力并恢复任务…';
    el('btn-pause').disabled = true;
    el('btn-resume').disabled = true;
    fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.ok) { msg.className = 'ctl-msg ok'; msg.textContent = j.message || '操作成功'; }
        else { msg.className = 'ctl-msg bad'; msg.textContent = (j && (j.message || j.error)) || '操作失败'; }
      })
      .catch(function (e) { msg.className = 'ctl-msg bad'; msg.textContent = '操作失败：' + e; })
      .then(function () { el('btn-pause').disabled = false; el('btn-resume').disabled = false; tick(); });
  }
  el('btn-pause').addEventListener('click', function () {
    if (!confirm('暂停当前任务并释放占用资源？进度与最新检查点会保存，查看完效果后可点「恢复任务」继续。')) return;
    postAction('/api/pause', { reason: 'dashboard_user' });
  });
  el('btn-resume').addEventListener('click', function () {
    if (!confirm('恢复暂停的任务？将先自动清理同组占用资源的其它能力，再从最近检查点/续跑模板继续。')) return;
    postAction('/api/resume', { reason: 'dashboard_user' });
  });

  tick();
  setInterval(tick, 1500);
})();
</script>
</body>
</html>`
}

function pingExisting(port, timeoutMs = 600) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    try {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: timeoutMs }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d) => { body += d; if (body.length > 4096) req.destroy() })
        res.on('end', () => {
          try {
            const j = JSON.parse(body)
            finish(j && j.app === APP ? j : null)
          } catch { finish(null) }
        })
      })
      req.on('timeout', () => { try { req.destroy() } catch {} ; finish(null) })
      req.on('error', () => finish(null))
    } catch { finish(null) }
  })
}

function listen(host, port, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.once('error', (e) => reject(e))
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve(server)
    })
  })
}

/** 用系统默认方式打开浏览器（失败不影响插件）。 */
export function openInBrowser(url) {
  if (process.env.LRC_NO_BROWSER_OPEN === '1') return true // 测试/无头环境：不真的拉起浏览器
  try {
    let cmd
    let args
    if (process.platform === 'win32') { cmd = 'explorer.exe'; args = [url] }
    else if (process.platform === 'darwin') { cmd = 'open'; args = [url] }
    else { cmd = 'xdg-open'; args = [url] }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch { return false }
}

function readVersion() {
  try {
    const p = new URL('../package.json', import.meta.url)
    return JSON.parse(readFileSync(p, 'utf8')).version ?? ''
  } catch { return '' }
}

/**
 * 启动状态面板服务。
 * @returns {Promise<null | { url: string, port: number, reused: boolean, close: () => Promise<void> }>}
 */
export async function startDashboard({ console_, config = {}, dataDir = null, log = () => {}, version = '', openBrowser = openInBrowser } = {}) {
  const cfg = config.dashboard ?? {}
  if (cfg.enabled === false || process.env.LRC_NO_DASHBOARD === '1') return null
  const host = '127.0.0.1'
  const preferred = Number(cfg.port ?? 8790)
  const ver = version || readVersion()
  const startedAt = new Date().toISOString() // 1.7.0：/api/ping 与 dashboard.json 使用同一个真实启动时间

  let server = null
  let port = null
  for (let i = 0; i < 8; i++) {
    const tryPort = preferred + i
    const existing = await pingExisting(tryPort)
    if (existing) {
      // 默认不复用：每个 dsh 进程各自端口，页面显示本进程的真实内存状态（state.json 共享可能不同步）
      // 1.6.4：默认复用同端口已有的本插件面板（不再顺延 8791/8792 并开新窗口）；reuseExisting:false 才强制另起端口
      if (cfg.reuseExisting !== false) {
        // 1.7.0：版本不一致（旧 dsh 进程仍跑着旧版面板）时不复用，避免新进程浏览器看到旧界面/旧路由
        if (existing.version && ver && existing.version !== ver) {
          log(`端口 ${tryPort} 上已有旧版本状态面板（v${existing.version}，本进程 v${ver}），另起端口以免复用旧界面`)
          continue
        }
        const url = `http://${host}:${tryPort}/`
        log(`状态面板已在运行（pid ${existing.pid ?? '?'}），复用 ${url}`)
        if (cfg.autoOpen !== false) setTimeout(() => { try { openBrowser(url) } catch { /* ignore */ } }, 400)
        return { url, port: tryPort, reused: true, close: async () => {} }
      }
      continue
    }
    try {
      const handler = async (req, res) => {
        try {
          const u = new URL(req.url ?? '/', `http://${host}`)
          if (u.pathname === '/api/ping') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(escJson({ app: APP, version: ver, diskVersion: readVersion(), pid: process.pid, port, startedAt }))
            return
          }
          // 1.8.0：暂停/恢复控制（只接受 POST，仅本机 127.0.0.1；暂停=保存进度+检查点并释放显存/内存，恢复=清理后从检查点续跑）
          if (u.pathname === '/api/pause' || u.pathname === '/api/resume') {
            if (req.method !== 'POST') {
              res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }))
              return
            }
            const body = await readJsonBody(req)
            const fnName = u.pathname === '/api/pause' ? 'pauseJob' : 'resumePausedJob'
            const fn = console_?.[fnName]
            if (typeof fn !== 'function') {
              res.writeHead(501, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: 'not_supported' }))
              return
            }
            const r = await fn.call(console_, {
              jobId: body.jobId ?? null,
              workflowId: body.workflowId ?? null,
              stepId: body.stepId ?? null,
              reason: body.reason ?? 'dashboard_user',
            })
            res.writeHead(r?.ok ? 200 : 409, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(escJson(r ?? { ok: false, error: 'empty_result' }))
            return
          }
          if (u.pathname === '/api/overview') {
            const data = await collectOverview(console_, { version: ver, diskVersion: readVersion(), dashboardUrl: url })
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(escJson(data))
            return
          }
          if (u.pathname === '/' || u.pathname === '/index.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(renderHtmlPage(ver))
            return
          }
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'not_found' }))
        } catch (e) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: String(e?.message ?? e) }))
          } catch { /* ignore */ }
        }
      }
      server = await listen(host, tryPort, handler)
      port = server.address()?.port ?? tryPort
      break
    } catch (e) {
      if (e?.code !== 'EADDRINUSE') {
        log(`状态面板启动失败：${e?.message ?? e}`)
        return null
      }
    }
  }
  if (!server || port == null) {
    log('状态面板启动失败：没有可用端口')
    return null
  }

  const url = `http://${host}:${port}/`
  let metaFile = null
  let hbTimer = null
  try {
    if (dataDir) {
      mkdirSync(dataDir, { recursive: true })
      metaFile = join(dataDir, 'dashboard.json')
      const writeMeta = () => {
        try {
          writeFileSync(metaFile, JSON.stringify({ app: APP, url, port, pid: process.pid, version: ver, startedAt, heartbeatAt: new Date().toISOString() }, null, 2))
        } catch { /* ignore */ }
      }
      writeMeta()
      hbTimer = setInterval(writeMeta, 30000)
      if (typeof hbTimer.unref === 'function') hbTimer.unref()
    }
  } catch { /* ignore */ }

  log(`状态面板已启动：${url}`)
  if (cfg.autoOpen !== false) {
    setTimeout(() => {
      try { openBrowser(url) } catch { /* ignore */ }
    }, 500)
  }

  return {
    url,
    port,
    reused: false,
    close: () => new Promise((resolve) => {
      if (hbTimer) clearInterval(hbTimer)
      try { server.close(() => resolve()) } catch { resolve() }
      setTimeout(resolve, 800)
    }),
  }
}

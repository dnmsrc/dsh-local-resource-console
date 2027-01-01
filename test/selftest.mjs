/** 自测：mock 宿主 ctx，验证声明/探测/登记 → 工作流与边界 → 互斥租约 → 挂起与自动唤醒 → 动态调整。 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import netMod from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { apply } from '../lib/index.js'
import { classifyFailure, extractFailureCause } from '../lib/workflow.js'
import { adjustInitialResumeCommand, augmentCheckpointArgs, buildResumePlan, commandText, discoverCheckpoint, parseLastProgress, readAiToolkitConfig, readSafetensorsMeta } from '../lib/resume.js'

// 单测默认不启动状态面板/不弹浏览器（第 15 段单独测面板）；全程禁止真的拉起系统浏览器
process.env.LRC_NO_DASHBOARD = '1'
process.env.LRC_NO_BROWSER_OPEN = '1'

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`) }
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms))

function makeCtx() {
  const tools = new Map()
  const handlers = new Map()
  const sections = []
  const agents = new Map()
  const state = { disposers: [] }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(def) { if (!def?.name) throw new Error('tool without name'); tools.set(def.name, def); return () => tools.delete(def.name) },
    },
    systemPrompt: { section(def) { sections.push(def); return () => {} } },
    on(event, fn) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(fn) },
    effect(fn) { const d = fn(); state.disposers.push(d); return d },
    agents: { get: (id) => agents.get(id) ?? null },
    fire(event, payload) { for (const fn of handlers.get(event) ?? []) fn(payload) },
  }
  return { ctx, tools, sections, agents, state, handlers }
}

function makeAgent(id) {
  const a = {
    id, injected: [], steered: [], followed: [],
    inject(m) { a.injected.push(m) },
    steer(m) { a.steered.push(m) },
    followup(m) { a.followed.push(m) },
  }
  return a
}

const dataDir = mkdtempSync(join(tmpdir(), 'lrc-selftest-'))
const fakeApp = join(dataDir, 'fake-comfy')
mkdirSync(fakeApp, { recursive: true })

// 默认 mock prober：端口/HTTP 恒为不可用，让 selftest 不依赖本机真实服务（如 Strata 1234 此刻是否在跑）
const OFFLINE_PROBER = {
  exists: (p) => { try { return existsSync(p) } catch { return false } },
  isDir: (p) => { try { return existsSync(p) } catch { return false } },
  tcp: async () => false,
  http: async () => ({ ok: false, status: 0 }),
}

function writeFakeCkpt(file, metadata = {}, { valid = true } = {}) {
  const header = { __metadata__: metadata, w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }
  const hb = Buffer.from(JSON.stringify(header), 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(hb.length), 0)
  writeFileSync(file, Buffer.concat([len, hb, Buffer.alloc(valid ? 4 : 0)]))
}

function tcpProbe(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    try {
      const s = netMod.connect({ host: '127.0.0.1', port }, () => { s.destroy(); finish(true) })
      s.setTimeout(timeoutMs, () => { s.destroy(); finish(false) })
      s.on('error', () => finish(false))
    } catch { finish(false) }
  })
}

async function waitFor(fn, timeoutMs = 8000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() >= deadline) return v
    await tick(stepMs)
  }
}

function bashSyntaxOk(text) {
  const r = spawnSync('bash', ['-n', '-c', text], { encoding: 'utf8', timeout: 5000 })
  if (r.error?.code === 'ENOENT') return true
  return r.status === 0
}

try {
  const config = {
    dataDir,
    declaredCapabilities: [],
    autoProbe: true,
    autoRegister: true,
    suspendOnConflict: true,
    probeTimeoutMs: 250,
    // 固定资源采样 + 固定探测（端口恒关），避免测试结果受本机当前内存/显存/真实服务影响
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 60000, gpuFreeMb: 12000, gpuTotalMb: 12282 }),
    __prober: OFFLINE_PROBER,
  }
  const { ctx, tools, sections, agents, handlers } = makeCtx()
  apply(ctx, config)
  await tick(60)

  // ---------- 1. 注册与初始化 ----------
  check('注册 13 个 lrc 工具', tools.size === 13, [...tools.keys()].join(','))
  const requiredTools = ['lrc_declare_capabilities', 'lrc_status', 'lrc_open_dashboard', 'lrc_plan_workflow', 'lrc_acquire', 'lrc_validate_commands', 'lrc_delegate', 'lrc_release', 'lrc_update_workflow', 'lrc_suspend_session', 'lrc_resume_session', 'lrc_pause_task', 'lrc_resume_task']
  check('工具名齐全', requiredTools.every((n) => tools.has(n)), requiredTools.filter((n) => !tools.has(n)).join(','))
  check('注册了系统提示节', sections.length === 1 && sections[0].name === 'local-resource-console:policy', sections[0]?.name ?? 'none')
  check('注册了 agent/created 钩子', (handlers.get('agent/created')?.length ?? 0) === 1)
  const policy0 = sections[0].text()
  check('系统提示说明必须走调度台且通用（不绑定特定软件）', /lrc_plan_workflow/.test(policy0) && /禁止绕过调度台/.test(policy0) && !/Strata|ComfyUI|LoRA/.test(policy0))
  check('1.10.7 规则 7.3：禁止用控制台/切换脚本、卸载端点或后台脚本手工改变资源占用',
    /7\.3/.test(policy0) && /控制台\/切换脚本/.test(policy0) && /HTTP 卸载端点/.test(policy0) && /后台任务里直接调用/.test(policy0) && !/Strata|ComfyUI|LoRA/.test(policy0))
  check('1.10.8 规则 8 说明失败默认也唤醒会话（限首次可修复时重试一次）', /失败\*\*结束默认也会唤醒会话/.test(policy0) && /重试一次/.test(policy0) && /wakeOnFinish/.test(policy0))
  // 1.10.8：Windows 下 'bash' 命令解析必须跳过 WSL 启动器（WindowsApps\bash.exe / System32\bash.exe），选真实 Git Bash
  if (process.platform === 'win32') {
    const fakeWslRoot = mkdtempSync(join(tmpdir(), 'lrc-wslbash-'))
    const waDir = join(fakeWslRoot, 'WindowsApps'); mkdirSync(waDir, { recursive: true })
    const waBash = join(waDir, 'bash.exe'); writeFileSync(waBash, '')
    const oldPathW = process.env.PATH
    try {
      process.env.PATH = waDir
      const gotW = ctx.__lrc._cmdArray(['bash', 'x.sh'])
      check('1.10.8 _cmdArray 跳过 PATH 中的 WSL bash 启动器（WindowsApps\\bash.exe）', gotW[0] !== waBash && !ctx.__lrc._isWslBash(gotW[0]), `${gotW[0]}`)
      process.env.PATH = oldPathW
      const gotN = ctx.__lrc._cmdArray(['bash', 'x.sh'])
      check('1.10.8 _cmdArray 解析到非 WSL bash（Git Bash 或保留 bash）', !ctx.__lrc._isWslBash(gotN[0]), `${gotN[0]}`)
    } finally { process.env.PATH = oldPathW; rmSync(fakeWslRoot, { recursive: true, force: true }) }
  } else {
    check('1.10.8 _isWslBash 识别 WindowsApps/System32 的 bash（平台无关正则）', ctx.__lrc._isWslBash('C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe') && ctx.__lrc._isWslBash('C:\\Windows\\System32\\bash.exe') && !ctx.__lrc._isWslBash('/usr/bin/bash'))
    check('1.10.8 _cmdArray 非 Windows 透传 bash', ctx.__lrc._cmdArray(['bash', 'x.sh'])[0] === 'bash' || !ctx.__lrc._isWslBash(ctx.__lrc._cmdArray(['bash', 'x.sh'])[0]))
  }

  // ---------- 2. 声明 + 探测 + 登记 ----------
  const decl = tools.get('lrc_declare_capabilities')
  const r1 = await decl.execute({ capabilities: [{ id: 'comfyui', appPath: fakeApp }, { id: 'local_llm', appPath: fakeApp }, { id: 'lora_training', appPath: join(dataDir, 'no-such-lora-dir') }] }, { agent: { id: 'sess-A' } })
  check('声明返回已登记', r1.data.capabilities.every((c) => c.ok !== false), r1.text.split('\n')[1]?.trim())
  const regFile = join(dataDir, 'registry.json')
  check('registry.json 已落盘', existsSync(regFile))
  const reg = JSON.parse(readFileSync(regFile, 'utf8'))
  check('登记记录包含应用位置', reg.capabilities.comfyui?.appPath && reg.capabilities.local_llm?.appPath === fakeApp, `comfyui=${reg.capabilities.comfyui?.appPath}`)
  check('探测标记 found=true（路径存在）', reg.capabilities.comfyui?.probe?.found === true, JSON.stringify(reg.capabilities.comfyui?.probe?.evidence?.slice(0, 2)))
  check('lora_training 已登记', Boolean(reg.capabilities.lora_training?.declared))

  // ---------- 3. 工作流生成与边界 ----------
  const plan = tools.get('lrc_plan_workflow')
  // 通用化：不带 steps 不套固定模板，只返回空工作流与“请动态编排”的边界
  const r2b = await plan.execute({ goal: '用本地模型想一个主题，再用 ComfyUI 出图' }, { agent: { id: 'sess-A' } })
  const wfEmpty = ctx.__lrc.state.workflows[r2b.data.workflowId]
  check('通用化：不带 steps 不内置固定流程，返回空工作流与动态编排边界', r2b.data.feasible === false && wfEmpty.steps.length === 0 && /不内置固定流程|动态编排/.test(r2b.text), r2b.data.boundaries?.[0] ?? '')

  // 动态编排：显式 steps（任意能力 id）→ 校验可行性/下一步/文本
  const r2 = await plan.execute({ goal: '主题规划并出图', steps: [
    { title: '主题规划', capability: 'local_llm', phase: 'smoke' },
    { title: '出图', capability: 'comfyui', phase: 'main' },
  ], skipSmoke: true }, { agent: { id: 'sess-A' } })
  const wfId = r2.data.workflowId
  check('动态编排生成 2 步可执行工作流', r2.data.dynamic === true && r2.data.feasible === true && r2.data.nextStepId === 's1', `wf=${wfId} next=${r2.data.nextStepId}`)
  check('工作流文本含步骤', /s1 \[local_llm\]/.test(r2.text) && /s2 \[comfyui\]/.test(r2.text))

  const r2c = await plan.execute({ goal: '三步组合流程', steps: [
    { title: '规划', capability: 'local_llm' }, { title: '执行', capability: 'comfyui' }, { title: '验收', capability: 'local_llm' },
  ], skipSmoke: true }, { agent: { id: 'sess-A' } })
  check('动态编排支持任意多步/自定义标题', Boolean(r2c.data.workflowId) && /s1 \[local_llm\]/.test(r2c.text) && /s2 \[comfyui\]/.test(r2c.text) && /s3 \[local_llm\]/.test(r2c.text), r2c.data.workflowId)

  // 自定义能力（不在内置示例里）同样可编排；未探测到应用 → 边界
  const r3 = await plan.execute({ goal: '自定义能力编排', steps: [{ title: '训练', capability: 'lora_training' }], skipSmoke: true }, { agent: { id: 'sess-A' } })
  check('未探测到应用的能力步骤标边界且阻塞', r3.data.feasible === false && r3.data.boundaries.length > 0, r3.data.boundaries[0] ?? '无边界')
  const wf3 = ctx.__lrc.state.workflows[r3.data.workflowId]
  check('不可行步骤标 blocked+feasible=false', wf3.steps.some((s) => s.feasible === false && s.status === 'blocked'))

  // 自定义 id（通用性）：任意 id + appPath 声明后可编排为可行步骤
  const rCustom = await decl.execute({ capabilities: [{ id: 'custom_video_tool', label: '自定义视频工具', appPath: fakeApp }] }, { agent: { id: 'sess-A' } })
  const r3b = await plan.execute({ goal: '自定义能力单步', steps: [{ title: '自定义处理', capability: 'custom_video_tool' }], skipSmoke: true }, { agent: { id: 'sess-A' } })
  check('自定义能力 id（非内置模板）可声明并编排为可行步骤', rCustom.data.capabilities?.[0]?.ok !== false && r3b.data.feasible === true && /\[custom_video_tool\]/.test(r3b.text), `feasible=${r3b.data.feasible}`)

  // ---------- 4. 租约互斥 + 会话挂起 ----------
  const acq = tools.get('lrc_acquire')
  const rel = tools.get('lrc_release')
  const a1 = await acq.execute({ capability: 'local_llm', workflowId: wfId, stepId: 's1' }, { agent: { id: 'sess-A' } })
  check('会话 A 获取 local_llm → granted', a1.data.status === 'granted' && a1.data.group === 'gpu', a1.data.status)

  const agentB = makeAgent('sess-B'); agents.set('sess-B', agentB)
  const planB = await plan.execute({ goal: '会话 B 出图', steps: [{ title: '出图', capability: 'comfyui' }], skipSmoke: true }, { agent: { id: 'sess-B' } })
  const wfB = planB.data.workflowId
  const b1 = await acq.execute({ capability: 'comfyui', workflowId: wfB, stepId: 's1' }, { agent: { id: 'sess-B' } })
  check('会话 B 请求同组能力 → suspended 并保留进度', b1.data.status === 'suspended' && b1.data.queued === true, b1.data.status)
  check('挂起检查点含工作流与步骤', b1.data.checkpoint?.workflowId === wfB && /已保存检查点/.test(b1.text), JSON.stringify(b1.data.checkpoint?.currentStepId))
  check('等待队列含会话 B', ctx.__lrc.state.waiters.some((w) => w.sessionId === 'sess-B' && w.group === 'gpu'))

  // ---------- 5. 释放 → 弹给等待者 → 自动唤醒 ----------
  const a2 = await rel.execute({ capability: 'local_llm' }, { agent: { id: 'sess-A' } })
  check('A 释放成功', a2.data.status === 'released')
  check('释放后资源授予会话 B 并注入恢复消息', a2.data.grants?.[0]?.waiter?.sessionId === 'sess-B' && a2.data.grants?.[0]?.woken === true, JSON.stringify({ woken: a2.data.grants?.[0]?.woken }))
  check('会话 B 的 agent 收到 steer 恢复消息', agentB.steered.length === 1 && /资源已释放|继续/.test(agentB.steered[0].content?.[0]?.text ?? ''), `${agentB.steered.length} 条`)
  const leaseNow = ctx.__lrc.state.leases.gpu
  check('租约当前属于会话 B 的 comfyui', leaseNow?.sessionId === 'sess-B' && leaseNow?.capability === 'comfyui', JSON.stringify(leaseNow))
  check('会话 B 状态转为 granted', ctx.__lrc.state.sessions['sess-B']?.state === 'granted')

  // ---------- 6. 动态调整工作流 ----------
  const upd = tools.get('lrc_update_workflow')
  const u1 = await upd.execute({ workflowId: wfId, stepId: 's1', status: 'done', note: '主题已生成' }, { agent: { id: 'sess-A' } })
  check('步骤 done 后解锁下一步 s2', u1.data.nextStepId === 's2', JSON.stringify(u1.data.nextStepId))
  const u2 = await upd.execute({ workflowId: wfId, stepId: 's2', status: 'failed', note: 'ComfyUI 内存不足' }, { agent: { id: 'sess-A' } })
  check('步骤 failed 写入边界', u2.data.boundaries.length > 0 && /失败/.test(u2.data.boundaries.join(';')), u2.data.boundaries[0] ?? '')
  const wfAfterFail = ctx.__lrc.state.workflows[wfId]
  check('失败后工作流状态为 blocked', wfAfterFail.status === 'blocked', wfAfterFail.status)

  // ---------- 7. 显式挂起 + 手动恢复 ----------
  const susp = tools.get('lrc_suspend_session')
  const resume = tools.get('lrc_resume_session')
  const agentC = makeAgent('sess-C'); agents.set('sess-C', agentC)
  const r4 = await susp.execute({ reason: '让出 GPU 给 ComfyUI' }, { agent: { id: 'sess-C' } })
  check('显式挂起返回 suspended + checkpoint', r4.data.status === 'suspended' && Boolean(r4.data.checkpoint))
  const rr = await resume.execute({}, { agent: { id: 'sess-C' } })
  check('手动恢复：资源空闲则恢复并唤醒', rr.data.status === 'resumed' && agentC.steered.length === 1, JSON.stringify(rr.data.status))

  // ---------- 8. 未声明能力不可用 + 不挂起 ----------
  await rel.execute({ sessionId: 'sess-B' }, { agent: { id: 'sess-B' } })
  const a3 = await acq.execute({ capability: 'some_unknown_capability' }, { agent: { id: 'sess-X' } })
  check('未声明能力 → unavailable + 边界', a3.data.status === 'unavailable' && /先声明|边界/.test(a3.text), a3.data.reason ?? '')

  // ---------- 9. 1.10.0：新会话默认不再自动注入用户可见消息（能力/面板 URL 已在系统提示）；显式开启才注入 ----------
  const agentD = makeAgent('sess-D'); agents.set('sess-D', agentD)
  ctx.fire('agent/created', { agent: agentD, source: 'startup' })
  await tick(80)
  check('1.10.0 新会话默认不注入用户可见消息（不再自动发「已就绪」气泡）', agentD.injected.length === 0, `${agentD.injected.length} 条`)
  const agentResume9 = makeAgent('sess-R'); agents.set('sess-R', agentResume9)
  ctx.fire('agent/created', { agent: agentResume9, source: 'resume' })
  const agentCompact9 = makeAgent('sess-C'); agents.set('sess-C', agentCompact9)
  ctx.fire('agent/created', { agent: agentCompact9, source: 'compact' })
  await tick(80)
  check('恢复/压缩旧会话（source=resume/compact）也不注入消息', agentResume9.injected.length === 0 && agentCompact9.injected.length === 0, `resume=${agentResume9.injected.length} compact=${agentCompact9.injected.length}`)
  // 显式 injectCapabilitySummary:true 才向新会话注入（且仅 startup）
  const dirInj = mkdtempSync(join(tmpdir(), 'lrc-inj-'))
  const rigInj = makeCtx()
  const agentInj = makeAgent('sess-inj'); rigInj.agents.set('sess-inj', agentInj)
  apply(rigInj.ctx, { dataDir: dirInj, injectCapabilitySummary: true, declaredCapabilities: [{ id: 'comfyui', appPath: fakeApp }], autoProbe: true, probeTimeoutMs: 40, __prober: OFFLINE_PROBER, dashboard: { enabled: false } })
  rigInj.ctx.fire('agent/created', { agent: agentInj, source: 'startup' })
  await tick(80)
  const agentInjR = makeAgent('sess-injR'); rigInj.agents.set('sess-injR', agentInjR)
  rigInj.ctx.fire('agent/created', { agent: agentInjR, source: 'resume' })
  await tick(80)
  check('显式 injectCapabilitySummary:true 才注入能力摘要（startup 注入、resume 不注入）',
    agentInj.injected.length === 1 && /资源调度台已就绪/.test(agentInj.injected[0].content?.[0]?.text ?? '') && agentInjR.injected.length === 0,
    `startup=${agentInj.injected.length} resume=${agentInjR.injected.length}`)
  rmSync(dirInj, { recursive: true, force: true })

  // ---------- 10. 状态文本 ----------
  const st = await tools.get('lrc_status').execute({}, { agent: { id: 'sess-A' } })
  check('status 输出能力/租约/队列/挂起信息', /能力登记/.test(st.text) && /租约/.test(st.text) && /等待队列/.test(st.text))
  check('status 显示已登记能力位置', /comfyui「/.test(st.text) && fakeApp.replace(/\\/g, '/').split('/').pop() !== '' ? st.text.includes('fake-comfy') : true, '')

  // ---------- 11. 配置文件声明能力（会话初始化路径） ----------
  const dir2 = mkdtempSync(join(tmpdir(), 'lrc-selftest2-'))
  const rig2 = makeCtx()
  apply(rig2.ctx, { dataDir: dir2, declaredCapabilities: [{ id: 'comfyui', appPath: fakeApp }], probeTimeoutMs: 250, __prober: OFFLINE_PROBER })
  await tick(150)
  const reg2 = JSON.parse(readFileSync(join(dir2, 'registry.json'), 'utf8'))
  check('config.declaredCapabilities 在初始化时自动探测登记', reg2.capabilities.comfyui?.probe?.found === true && reg2.capabilities.comfyui?.source === 'config')
  rmSync(dir2, { recursive: true, force: true })

  // ---------- 12. 运行态审计 / 内存预检 / 释放复检 / 失败分类（覆盖 2026-12-28 s2 OOM 与 Strata 复活事故） ----------
  const dir3 = mkdtempSync(join(tmpdir(), 'lrc-selftest3-'))
  const net = { 1234: true, 8188: false }
  const prober3 = {
    exists: () => true,
    isDir: () => true,
    tcp: async (p) => Boolean(net[String(p)]),
    http: async () => ({ ok: false, status: 0 }),
  }
  const res3 = { totalRamMb: 65536, freeRamMb: 13000, gpuFreeMb: 2000, gpuTotalMb: 12282 }
  const rig3 = makeCtx()
  apply(rig3.ctx, {
    dataDir: dir3,
    declaredCapabilities: [{ id: 'local_llm', appPath: fakeApp }, { id: 'comfyui', appPath: fakeApp }, { id: 'lora_training', appPath: fakeApp, requiredFreeRamMb: 26000, requiredFreeVramMb: 8000 }],
    autoProbe: true,
    suspendOnConflict: true,
    probeTimeoutMs: 60,
    __prober: prober3,
    __resourcesProvider: async () => ({ ...res3 }),
  })
  await tick(150)
  const T3 = rig3.tools

  // (a) 租约表为空，但 1234 仍在监听（supervisor 复活）→ 拒绝授予 comfyui
  const x1 = await T3.get('lrc_acquire').execute({ capability: 'comfyui' }, { agent: { id: 'sess-X' } })
  check('同组能力仍在运行 → blocked_by_running 拒绝授予', x1.data.status === 'blocked_by_running' && (x1.data.blockers ?? []).some((b) => b.capability === 'local_llm'), x1.data.status)
  check('blocked_by_running 文本给出 supervisor/停止提示', /supervisor|真正停止/.test(x1.text), x1.text.split('\n')[0])

  // (b) 真正停掉 local_llm（端口关闭）后，内存不足 → insufficient_resources
  net[1234] = false
  const x2 = await T3.get('lrc_acquire').execute({ capability: 'lora_training' }, { agent: { id: 'sess-X' } })
  check('内存不足 → insufficient_resources + 边界', x2.data.status === 'insufficient_resources' && /资源不足/.test(x2.text), x2.data.status)
  check('insufficient_resources 带 need/have 数据', x2.data.need?.ramMb === 26000 && x2.data.have?.freeRamMb === 13000, JSON.stringify(x2.data.need))

  // (c) 内存/显存都充足后正常授予
  res3.freeRamMb = 40000
  res3.gpuFreeMb = 12000
  const x3 = await T3.get('lrc_acquire').execute({ capability: 'lora_training' }, { agent: { id: 'sess-X' } })
  check('内存充足后正常授予 lora_training', x3.data.status === 'granted', x3.data.status)

  // (d) 释放后复检：端口又开了（supervisor 拉起）→ stillRunning 警告
  const y1 = await T3.get('lrc_acquire').execute({ capability: 'comfyui' }, { agent: { id: 'sess-X' } })
  check('同会话切换到 comfyui 授予', y1.data.status === 'granted', y1.data.status)
  net[8188] = true
  const y2 = await T3.get('lrc_release').execute({ capability: 'comfyui' }, { agent: { id: 'sess-X' } })
  check('释放后复检：能力仍在线 → stillRunning 警告', (y2.data.stillRunning ?? []).some((s) => s.capability === 'comfyui') && /释放后复检/.test(y2.text), y2.data.stillRunning?.length ?? 0)

  // (e) 失败自动分类
  const wf4 = await T3.get('lrc_plan_workflow').execute({ goal: '出图', steps: [{ title: '出图', capability: 'comfyui' }], skipSmoke: true }, { agent: { id: 'sess-X' } })
  const f1 = await T3.get('lrc_update_workflow').execute({ workflowId: wf4.data.workflowId, stepId: 's1', status: 'failed', note: 'numpy._core._exceptions._ArrayMemoryError: Unable to allocate 125. MiB for an array' }, { agent: { id: 'sess-X' } })
  check('失败自动分类 oom 并给出建议边界', f1.data.failureKind === 'oom' && /建议：.*内存/.test(f1.data.boundaries.join(';')), f1.data.failureKind)
  await T3.get('lrc_update_workflow').execute({ workflowId: wf4.data.workflowId, stepId: 's1', status: 'pending' }, { agent: { id: 'sess-X' } })
  const f3 = await T3.get('lrc_update_workflow').execute({ workflowId: wf4.data.workflowId, stepId: 's1', status: 'failed', note: 'Connection error: AggregateError (ECONNREFUSED)' }, { agent: { id: 'sess-X' } })
  check('失败自动分类 connection 并提示会话断线', f3.data.failureKind === 'connection' && /断线|本地模型/.test(f3.data.boundaries.join(';')), f3.data.failureKind)
  // 1.7.0：根因提取与新增失败类别
  const fCause1 = extractFailureCause("steps:  1%|▏ | 1/100 [00:01<01:39, 1.00s/it, avr_loss=0.5]\nTraceback (most recent call last):\n  File \"x.py\", line 1, in <module>\nValueError: either --sdpa, --flash-attn must be specified\nsubprocess.CalledProcessError: Command '['python.exe', 'krea2_train_network.py']' returned non-zero exit status 1")
  check('根因提取跳过 CalledProcessError 命令清单，取真实异常行', fCause1 === 'ValueError: either --sdpa, --flash-attn must be specified', String(fCause1))
  check('失败分类 config（缺必选参数）并给出建议', classifyFailure(`runCommand 退出码 1 — ${fCause1}`).kind === 'config' && /参数/.test(classifyFailure(fCause1).advice ?? ''), classifyFailure(fCause1).kind)
  const fCause2 = extractFailureCause("RuntimeError: Qwen3-VL text encoder checkpoint did not match the model: missing=[], unexpected=['a', 'b']\n")
  check('失败分类 checkpoint_mismatch（权重与加载器不匹配）', /checkpoint_mismatch/.test(classifyFailure(fCause2).kind) && Boolean(classifyFailure(fCause2).advice), `${classifyFailure(fCause2).kind} | ${String(fCause2).slice(0, 50)}`)
  check('失败分类 interrupted（中断残留）', classifyFailure('上次会话中断残留：步骤停在 running').kind === 'interrupted', classifyFailure('中断残留').kind)

  // (f) status 实时刷新并提示“在线但未被租约持有”的漂移
  net[1234] = true
  const stText = await T3.get('lrc_status').execute({}, { agent: { id: 'sess-X' } })
  check('status 刷新后提示在线但未被租约持有的能力', /在线但未被租约持有/.test(stText.text) && /local_llm/.test(stText.text), '')
  rmSync(dir3, { recursive: true, force: true })

  // ---------- 13. 委托执行（lrc_delegate）：停让位 → runCommand → 重启 → 唤醒 ----------
  const dir4 = mkdtempSync(join(tmpdir(), 'lrc-selftest4-'))
  const net4 = { 1234: true }
  const prober4 = {
    exists: () => true, isDir: () => true,
    tcp: async (p) => Boolean(net4[String(p)]),
    http: async () => ({ ok: false, status: 0 }),
  }
  const nodeExe = process.execPath
  const stopMark = join(dir4, 'stop.txt')
  const runMark = join(dir4, 'run.txt')
  const startMark = join(dir4, 'start.txt')
  const mkEval = (file, text) => [nodeExe, '-e', `require("fs").appendFileSync(process.argv[1], ${JSON.stringify(text)})`, file]
  const rig4 = makeCtx()
  const agentD4 = makeAgent('sess-D')
  rig4.agents.set('sess-D', agentD4)
  apply(rig4.ctx, {
    dataDir: dir4,
    declaredCapabilities: [
      { id: 'local_llm', stopCommand: mkEval(stopMark, 'STOP\n'), startCommand: mkEval(startMark, 'START\n') },
      { id: 'lora_training', appPath: dir4, runCommand: mkEval(runMark, 'TRAIN_OK\n'), runCwd: dir4, requiredFreeRamMb: 1000, requiredFreeVramMb: 0 },
      { id: 'comfyui', appPath: dir4, smokeCommand: [nodeExe, join(dir4, 'missing_script.ps1')] },
    ],
    autoProbe: true,
    probeTimeoutMs: 40,
    __prober: prober4,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 60, injectOnFinish: true, stopWaitSec: 0.1, readyTimeoutSec: 0.6, stopTimeoutSec: 15, startTimeoutSec: 15, runTimeoutSec: 15 },
  })
  await tick(150)
  const T4 = rig4.tools
  const wf4d = await T4.get('lrc_plan_workflow').execute({ goal: '训练一个 LoRA', steps: [{ title: '训练', capability: 'lora_training', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-D' } })
  // dryRun：预演不执行、不建任务、不改租约
  const dry4 = await T4.get('lrc_delegate').execute({ workflowId: wf4d.data.workflowId, dryRun: true }, { agent: { id: 'sess-D' } })
  check('delegate dryRun 预演：返回将停能力与命令校验，不创建任务/不执行命令',
    dry4.data.status === 'dry_run' && (dry4.data.willStop ?? []).includes('local_llm') && /预演/.test(dry4.text) &&
    Object.keys(rig4.ctx.__lrc.state.jobs).length === 0 && !existsSync(stopMark) && !existsSync(runMark) && !rig4.ctx.__lrc.state.leases.gpu,
    JSON.stringify({ status: dry4.data.status, jobs: Object.keys(rig4.ctx.__lrc.state.jobs).length }))
  // lrc_validate_commands：静态校验（不执行）
  const vc4 = await T4.get('lrc_validate_commands').execute({ capabilities: ['local_llm', 'lora_training'] }, { agent: { id: 'sess-D' } })
  check('lrc_validate_commands 静态校验可解析命令（不执行）',
    vc4.data.ok === true && vc4.data.capabilities.every((c) => c.ok) && /未执行任何命令/.test(vc4.text) && !existsSync(stopMark),
    JSON.stringify(vc4.data.capabilities.map((c) => c.issues)))
  const vc4b = await T4.get('lrc_validate_commands').execute({ capabilities: ['comfyui'] }, { agent: { id: 'sess-D' } })
  check('lrc_validate_commands 报出缺失的脚本文件',
    vc4b.data.ok === false && vc4b.data.capabilities[0].issues.some((i) => /missing_script\.ps1/.test(i)),
    JSON.stringify(vc4b.data.capabilities[0].issues))
  const d1 = await T4.get('lrc_delegate').execute({ workflowId: wf4d.data.workflowId }, { agent: { id: 'sess-D' } })
  check('lrc_delegate 接受委托（accepted + jobId + willStop）', d1.data.status === 'accepted' && Boolean(d1.data.jobId) && (d1.data.willStop ?? []).includes('local_llm'), d1.data.jobId ?? d1.text.slice(0, 80))
  await tick(10)
  rig4.ctx.__lrc.notifyTurnEnd('sess-D')
  const jobId = d1.data.jobId
  const deadline4 = Date.now() + 9000
  while (Date.now() < deadline4) {
    const st = rig4.ctx.__lrc.state.jobs[jobId]?.status
    if (st && st !== 'queued' && st !== 'running') break
    await tick(150)
  }
  const job = rig4.ctx.__lrc.state.jobs[jobId] ?? {}
  check('delegate 后台任务完成（succeeded, exit 0）', job.status === 'succeeded' && job.exitCode === 0, job.status)
  check('delegate 依次执行 stopCommand → runCommand → startCommand', existsSync(stopMark) && existsSync(runMark) && existsSync(startMark) && readFileSync(runMark, 'utf8').includes('TRAIN_OK'), `stop=${existsSync(stopMark)} run=${existsSync(runMark)} start=${existsSync(startMark)}`)
  check('delegate 结束释放租约', !rig4.ctx.__lrc.state.leases.gpu, JSON.stringify(rig4.ctx.__lrc.state.leases))
  check('1.10.1 delegate 结束默认只做非唤醒式通知（inject 含结果/jobId），不 steer 自动开启新一轮',
    agentD4.injected.some((m) => /委托任务已结束/.test(m.content?.[0]?.text ?? '') && (m.content?.[0]?.text ?? '').includes(jobId)) && agentD4.steered.length === 0,
    `injected=${agentD4.injected.length} steered=${agentD4.steered.length}`)
  check('delegate 记录 stops/restarts（local_llm 重启就绪）', job.stops?.[0]?.capability === 'local_llm' && job.restarts?.[0]?.healthy === true, JSON.stringify({ stops: job.stops?.length, restarts: job.restarts?.length }))
  // 残留 running 步骤（无租约、无任务、无终态 job）在 status 里给出提示
  rig4.ctx.__lrc.state.workflows['wf-orphan'] = {
    id: 'wf-orphan', goal: '残留测试', status: 'ready', sessionId: 'sess-X', boundaries: [],
    steps: [{ id: 's1', capability: 'lora_training', title: '残留步骤', status: 'running', feasible: true }],
  }
  check('status 提示无租约/任务对应的 running 残留步骤', /疑似上次会话中断残留/.test(rig4.ctx.__lrc.statusText()), '')
  // 未配置 runCommand → 拒绝委托并解释
  const wf4e = await T4.get('lrc_plan_workflow').execute({ goal: '出图', steps: [{ title: '出图', capability: 'comfyui' }], skipSmoke: true }, { agent: { id: 'sess-D' } })
  const d2 = await T4.get('lrc_delegate').execute({ workflowId: wf4e.data.workflowId }, { agent: { id: 'sess-D' } })
  check('未配置 runCommand 的能力拒绝委托并说明', d2.data.status === 'no_run_command' && /runCommand/.test(d2.text), d2.data.status)
  rmSync(dir4, { recursive: true, force: true })

  // ---------- 14. 动态编排（steps 由会话侧 AI 给）+ 最小量测试闸门 ----------
  const dir5 = mkdtempSync(join(tmpdir(), 'lrc-selftest5-'))
  const prober5 = { exists: () => true, isDir: () => true, tcp: async () => false, http: async () => ({ ok: false, status: 0 }) }
  const rig5 = makeCtx()
  apply(rig5.ctx, {
    dataDir: dir5,
    declaredCapabilities: [
      { id: 'local_llm', appPath: dir5 }, { id: 'comfyui', appPath: dir5 },
      { id: 'lora_training', appPath: dir5, runCommand: [process.execPath, '-e', 'console.log("MAIN_RUN")'], smokeCommand: [process.execPath, '-e', 'console.log("SMOKE_RUN")'], requiredFreeRamMb: 1000, requiredFreeVramMb: 0 },
    ],
    autoProbe: true, probeTimeoutMs: 40,
    __prober: prober5,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 30, stopWaitSec: 0.05, readyTimeoutSec: 0.4, stopTimeoutSec: 10, startTimeoutSec: 10, runTimeoutSec: 10 },
  })
  await tick(150)
  const T5 = rig5.tools
  const plan5 = T5.get('lrc_plan_workflow')

  const p1 = await plan5.execute({
    goal: '训练一个 LoRA（先最小量试跑）',
    steps: [
      { title: '冒烟：最小量训练', capability: 'lora_training', phase: 'smoke' },
      { title: '正式训练', capability: 'lora_training', phase: 'main' },
    ],
  }, { agent: { id: 'sess-E' } })
  const wfId5 = p1.data.workflowId
  check('动态 steps 编排生成 smoke+main 工作流且闸门待过', p1.data.dynamic === true && p1.data.gate?.required === true && p1.data.gate?.status === 'pending' && p1.data.nextStepId === 's1', JSON.stringify(p1.data.gate))
  check('编排结果文本标出 smoke 最小量与 main 步骤', /smoke 最小量/.test(p1.text) && /正式训练/.test(p1.text))

  const m1 = await T5.get('lrc_acquire').execute({ capability: 'lora_training', workflowId: wfId5, stepId: 's2' }, { agent: { id: 'sess-E' } })
  check('闸门未过 → main 步骤 acquire 返回 smoke_required', m1.data.status === 'smoke_required' && /最小量测试/.test(m1.text), m1.data.status)

  const s1a = await T5.get('lrc_acquire').execute({ capability: 'lora_training', workflowId: wfId5, stepId: 's1' }, { agent: { id: 'sess-E' } })
  check('smoke 步骤可正常 acquire', s1a.data.status === 'granted', s1a.data.status)
  await T5.get('lrc_release').execute({ capability: 'lora_training' }, { agent: { id: 'sess-E' } })

  const u5 = await T5.get('lrc_update_workflow').execute({ workflowId: wfId5, stepId: 's1', status: 'done', note: '最小量通过' }, { agent: { id: 'sess-E' } })
  check('smoke done → 闸门 passed 且下一步为 main', u5.data.gate?.status === 'passed' && u5.data.nextStepId === 's2', JSON.stringify(u5.data.gate))
  const s2a = await T5.get('lrc_acquire').execute({ capability: 'lora_training', workflowId: wfId5, stepId: 's2' }, { agent: { id: 'sess-E' } })
  check('闸门通过后 main 步骤可 acquire', s2a.data.status === 'granted', s2a.data.status)
  await T5.get('lrc_release').execute({ capability: 'lora_training' }, { agent: { id: 'sess-E' } })

  const p2 = await plan5.execute({ goal: '用 ComfyUI 出图', steps: [{ title: '直接出图', capability: 'comfyui' }] }, { agent: { id: 'sess-E' } })
  check('缺 smoke 步骤 → missing_smoke 并给出边界', p2.data.gate?.status === 'missing_smoke' && /smoke/.test(p2.data.boundaries.join(';')), p2.data.gate?.status)
  const m2 = await T5.get('lrc_acquire').execute({ capability: 'comfyui', workflowId: p2.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-E' } })
  check('缺 smoke 时 main 被拒（smoke_required）', m2.data.status === 'smoke_required', m2.data.status)

  const p3 = await plan5.execute({ goal: '用 ComfyUI 出图', steps: [{ title: '直接出图', capability: 'comfyui' }], skipSmoke: true }, { agent: { id: 'sess-E' } })
  check('skipSmoke 显式跳过闸门 → main 可直接执行', p3.data.gate?.required === false && p3.data.nextStepId === 's1', JSON.stringify(p3.data.gate))

  // smoke 步骤 delegate 应使用 smokeCommand（而非 runCommand）
  const p4 = await plan5.execute({ goal: '冒烟训练', steps: [{ title: '冒烟', capability: 'lora_training', phase: 'smoke' }, { title: '正式', capability: 'lora_training', phase: 'main' }] }, { agent: { id: 'sess-E' } })
  const d5 = await T5.get('lrc_delegate').execute({ workflowId: p4.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-E' } })
  const jid5 = d5.data.jobId
  const deadline5 = Date.now() + 6000
  while (Date.now() < deadline5) {
    const st = rig5.ctx.__lrc.state.jobs[jid5]?.status
    if (st && st !== 'queued' && st !== 'running') break
    await tick(120)
  }
  const job5 = rig5.ctx.__lrc.state.jobs[jid5] ?? {}
  check('smoke 步骤 delegate 使用 smokeCommand', job5.status === 'succeeded' && /SMOKE_RUN/.test(JSON.stringify(job5.command ?? [])), job5.status)
  rmSync(dir5, { recursive: true, force: true })

  // ---------- 15. 状态面板（dashboard）：HTML 页面 + /api/overview 判定 ----------
  const { collectOverview } = await import('../lib/dashboard.js')
  // 判定逻辑（纯读取）：失败 job → failed；空状态 → idle；运行中 job → running
  const ovFail = await collectOverview({ state: { leases: {}, waiters: [], sessions: {}, workflows: {}, jobs: { j1: { id: 'j1', status: 'failed', stepId: 's3', capability: 'lora_training', exitCode: 9, error: 'runCommand 退出码 9', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() } } }, registry: { capabilities: {} }, capabilityList: () => [] }, {})
  check('概览判定：最近委托失败 → verdict=failed 且带 headline', ovFail.verdict === 'failed' && /失败/.test(ovFail.headline), `${ovFail.verdict}: ${ovFail.headline}`)
  const ov4 = await collectOverview(rig4.ctx.__lrc, { version: 'test' })
  check('概览含工作流步骤与 capabilities 字段', Array.isArray(ov4.workflows) && ov4.workflows.length > 0 && ov4.workflows[0].steps.length > 0 && Array.isArray(ov4.capabilities), `${ov4.workflows.length} wf`)
  const capLive = ov4.capabilities.find((c) => c.id === 'local_llm')
  check('概览能力含实时端口探测字段（portOpenNow/aliveNow）', Boolean(capLive) && 'portOpenNow' in capLive && 'aliveNow' in capLive, JSON.stringify({ portOpenNow: capLive?.portOpenNow, aliveNow: capLive?.aliveNow }))
  const ovIdle = await collectOverview({ state: { leases: {}, waiters: [], sessions: {}, workflows: {}, jobs: {} }, registry: { capabilities: {} }, capabilityList: () => [] }, {})
  check('概览判定：无任务 → verdict=idle', ovIdle.verdict === 'idle', ovIdle.verdict)
  const ovRun = await collectOverview({ state: { leases: {}, waiters: [], sessions: {}, workflows: {}, jobs: { j1: { id: 'j1', status: 'running', stage: 'running', stepId: 's1', capability: 'lora_training', createdAt: new Date().toISOString() } } }, registry: { capabilities: {} }, capabilityList: () => [] }, {})
  check('概览判定：有运行中委托 → verdict=running 且含阶段说明', ovRun.verdict === 'running' && /正在执行|进行中/.test(ovRun.headline), ovRun.headline)

  // 1.6.3：旧失败/残留工作流不应污染新任务的状态（活动工作流按“最新未完成”选，失败/残留只看当前活动工作流）
  const nowIso15 = new Date().toISOString()
  const oldIso15 = new Date(Date.now() - 3600 * 1000).toISOString()
  const curWf15 = { id: 'cur', goal: '当前任务', status: 'ready', updatedAt: nowIso15, nextStepId: 's2', gate: { required: true, status: 'passed', done: 1, total: 1 },
    steps: [{ id: 's1', title: '冒烟', capability: 'lora_training', phase: 'smoke', status: 'done' }, { id: 's2', title: '对照', capability: 'lora_training', phase: 'main', status: 'pending' }] }
  const ovMulti = await collectOverview({
    state: {
      leases: {}, waiters: [], sessions: {},
      workflows: {
        old: { id: 'old', goal: '旧任务', status: 'blocked', updatedAt: oldIso15, nextStepId: null, gate: { required: true, status: 'blocked', done: 0, total: 1 },
          steps: [{ id: 's1', title: '旧 smoke', capability: 'lora_training', phase: 'smoke', status: 'failed', note: 'runCommand 退出码 1 — old error' }] },
        cur: curWf15,
      },
      jobs: {
        jold: { id: 'jold', workflowId: 'old', stepId: 's1', capability: 'lora_training', status: 'failed', exitCode: 1, error: 'old fail', createdAt: oldIso15, finishedAt: oldIso15 },
        jcur: { id: 'jcur', workflowId: 'cur', stepId: 's1', capability: 'lora_training', status: 'succeeded', exitCode: 0, createdAt: nowIso15, finishedAt: nowIso15 },
      },
    },
    registry: { capabilities: {} }, capabilityList: () => [], _sampleResources: async () => null,
  }, {})
  check('旧失败工作流不污染新任务：verdict=waiting 且指向当前工作流', ovMulti.verdict === 'waiting' && ovMulti.activeWorkflowId === 'cur' && /等待继续/.test(ovMulti.headline), `${ovMulti.verdict} | ${ovMulti.headline} | ${ovMulti.activeWorkflowId}`)
  const ovOrphan = await collectOverview({
    state: {
      leases: {}, waiters: [], sessions: {},
      workflows: {
        old2: { id: 'old2', goal: '旧残留', status: 'ready', nextStepId: 's1', updatedAt: oldIso15, steps: [{ id: 's1', title: '旧残留步骤', capability: 'lora_training', status: 'running' }] },
        cur: curWf15,
      },
      jobs: {},
    },
    registry: { capabilities: {} }, capabilityList: () => [], _sampleResources: async () => null,
  }, {})
  check('旧工作流残留 running 步骤不会把新任务误判为 stalled', ovOrphan.verdict === 'waiting' && ovOrphan.activeWorkflowId === 'cur', `${ovOrphan.verdict} | ${ovOrphan.activeWorkflowId}`)
  // 1.7.0：最新工作流完成后应为 done，不能回落到历史未完成/失败工作流
  const nowDone15 = new Date().toISOString()
  const oldDone15 = new Date(Date.now() - 7200 * 1000).toISOString()
  const ovDone = await collectOverview({
    state: {
      leases: {}, waiters: [], sessions: {},
      workflows: {
        'wf-old-blocked': { id: 'wf-old-blocked', goal: '旧 Krea2 尝试', status: 'blocked', updatedAt: oldDone15, nextStepId: null, gate: { required: true, status: 'blocked', done: 2, total: 3 },
          steps: [{ id: 's1', title: '旧 smoke', capability: 'lora_training', phase: 'smoke', status: 'failed', note: 'runCommand 退出码 1 — ValueError: either --sdpa must be specified' }] },
        'wf-done': { id: 'wf-done', goal: 'Krea2 正式训练', status: 'completed', updatedAt: nowDone15, nextStepId: null, gate: { required: true, status: 'passed', done: 3, total: 3 },
          steps: [{ id: 's6', title: '正式训练', capability: 'lora_training', phase: 'main', status: 'done' }] },
      },
      jobs: {
        jold2: { id: 'jold2', workflowId: 'wf-old-blocked', stepId: 's1', capability: 'lora_training', status: 'failed', exitCode: 1, error: 'runCommand 退出码 1', createdAt: oldDone15, finishedAt: oldDone15 },
        jdone: { id: 'jdone', workflowId: 'wf-done', stepId: 's6', capability: 'lora_training', status: 'succeeded', exitCode: 0, createdAt: nowDone15, finishedAt: nowDone15 },
      },
    },
    registry: { capabilities: {} }, capabilityList: () => [], _sampleResources: async () => null,
  }, {})
  check('最新工作流完成后 verdict=done（不被历史失败工作流误报为 failed）', ovDone.verdict === 'done' && ovDone.activeWorkflowId === 'wf-done' && /已完成/.test(ovDone.headline), `${ovDone.verdict} | ${ovDone.headline} | ${ovDone.activeWorkflowId}`)

  // 真实起一个面板（随机端口、不自动打开浏览器）
  delete process.env.LRC_NO_DASHBOARD
  const dir6 = mkdtempSync(join(tmpdir(), 'lrc-selftest6-'))
  const rig6 = makeCtx()
  apply(rig6.ctx, { dataDir: dir6, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 50, dashboard: { port: 0, autoOpen: false, enabled: true } })
  const dash6 = await rig6.ctx.__lrc.dashboardReady
  await tick(60)
  check('状态面板启动（随机端口 + 写 dashboard.json）', Boolean(dash6?.url) && existsSync(join(dir6, 'dashboard.json')), dash6?.url ?? 'null')
  if (dash6?.url) {
    const ping = await (await fetch(dash6.url + 'api/ping')).json()
    check('/api/ping 返回本插件标识与端口', ping.app === 'dsh-local-resource-console' && ping.port === dash6.port, JSON.stringify(ping).slice(0, 90))
    check('1.10.10 /api/ping 返回磁盘版本（用于判断需重启 dsh）', typeof ping.diskVersion === 'string' && ping.diskVersion.length > 0, JSON.stringify(ping).slice(0, 120))
    const html = await (await fetch(dash6.url)).text()
    check('面板首页返回 HTML（含标题、自动刷新脚本与最新在上日志）', /本地资源自动调度控制台/.test(html) && /\/api\/overview/.test(html) && /logNewestFirst/.test(html), `${html.length} 字节`)
    const ov = await (await fetch(dash6.url + 'api/overview')).json()
    check('/api/overview 返回可判定状态', ['running', 'waiting', 'stalled', 'failed', 'blocked', 'done', 'idle'].includes(ov.verdict) && typeof ov.headline === 'string', ov.verdict)
    check('1.10.10 运行版本与磁盘版本一致时标记为未过期', ov.versionOutdated === false && ov.diskVersion === ov.version, `v=${ov.version} disk=${ov.diskVersion} outdated=${ov.versionOutdated}`)
    const ovOutdated = await collectOverview({ state: { leases: {}, waiters: [], sessions: {}, workflows: {}, jobs: {} }, registry: { capabilities: {} }, capabilityList: () => [] }, { version: '1.10.8', diskVersion: '1.10.9' })
    check('1.10.10 版本滞后时面板明确提示重启 dsh（插件不热更新）', ovOutdated.versionOutdated === true && (ovOutdated.hints || []).some((h) => /重启 dsh/.test(h) && /不会热更新/.test(h)), JSON.stringify(ovOutdated.hints?.[0] ?? '').slice(0, 200))
    const meta = JSON.parse(readFileSync(join(dir6, 'dashboard.json'), 'utf8'))
    check('dashboard.json 记录端口与 pid', meta.port === dash6.port && meta.pid === process.pid, `${meta.url}`)
    const ping2 = await (await fetch(dash6.url + 'api/ping')).json()
    check('/api/ping 的 startedAt 是固定启动时间且与 dashboard.json 一致', ping.startedAt === meta.startedAt && ping2.startedAt === ping.startedAt, `${ping.startedAt} vs ${meta.startedAt}`)
    // 运行中委托：实时日志尾（liveTail）
    const jobsDir6 = join(dir6, 'jobs')
    mkdirSync(jobsDir6, { recursive: true })
    writeFileSync(join(jobsDir6, 'job-live.run.log'), 'steps: 8/1000 [00:57<2:16:13, 8.24s/it, avr_loss=11.1]\n', 'utf8')
    const c6 = rig6.ctx.__lrc
    c6.state.jobs['job-live'] = { id: 'job-live', status: 'running', stage: 'running', stepId: 's3', capability: 'lora_training', workflowId: 'wf-x', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() }
    const ovLive = await collectOverview(c6, { version: 'test' })
    const liveJob = ovLive.jobs[ovLive.jobs.length - 1] ?? {}
    check('运行中委托返回 liveTail（实时日志尾）且 verdict=running', ovLive.verdict === 'running' && /steps: 8\/1000/.test(liveJob.liveTail ?? ''), `${ovLive.verdict} / ${(liveJob.liveTail ?? '').slice(0, 40)}`)
    // 训练进度解析（job.cwd/logs 最新日志的 tqdm 行 + progress.txt）
    const jobCwd6 = join(dir6, 'jobcwd')
    mkdirSync(join(jobCwd6, 'logs'), { recursive: true })
    writeFileSync(join(jobCwd6, 'logs', 'progress.txt'), 'stage=s3_train state=start t=14:46:10\n', 'utf8')
    writeFileSync(join(jobCwd6, 'logs', 's3_train.log'), '\rsteps:   5%|\u258c         | 56/1000 [07:39<2:11:23,  8.35s/it, avr_loss=6.49]\r\n', 'utf8')
    c6.state.jobs['job-live'].cwd = jobCwd6
    const ovAct = await collectOverview(c6, { version: 'test' })
    check('运行中委托解析训练进度（progress: step/eta/loss）并写入 headline',
      ovAct.progress?.kind === 'training' && ovAct.progress?.current === 56 && ovAct.progress?.total === 1000 && ovAct.progress?.loss === 6.49 && /56\/1000/.test(ovAct.headline),
      `${ovAct.progress?.current}/${ovAct.progress?.total} | ${String(ovAct.headline).slice(0, 70)}`)
    // 1.7.0：cwd 下没有 logs/（或解析不到进度）时回退解析插件捕获的 <dataDir>/jobs/<jobId>.run.log
    writeFileSync(join(jobsDir6, 'job-runlog.run.log'), 'Trying to import sageattention\rLoading... 50%\rsteps:  93%|█████████▎| 970/1036 [4:34:07<18:40, 16.97s/it, avr_loss=0.0651]\rsteps:  94%|█████████▍| 971/1036 [4:34:24<18:23, 16.97s/it, avr_loss=0.0650]\r', 'utf8')
    c6.state.jobs['job-runlog'] = { id: 'job-runlog', status: 'running', stage: 'running', stepId: 's6', capability: 'lora_training', workflowId: 'wf-x', createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), cwd: join(dir6, 'no-logs-here') }
    const ovRunlog = await collectOverview(c6, { version: 'test' })
    const runlogJob = ovRunlog.jobs[ovRunlog.jobs.length - 1] ?? {}
    check('cwd 无 logs/ 时回退解析 job run.log 的 tqdm 进度（进度条/ETA/loss/日志新鲜度）',
      ovRunlog.progress?.kind === 'training' && ovRunlog.progress?.current === 971 && ovRunlog.progress?.total === 1036 &&
      ovRunlog.progress?.logFile === 'job-runlog.run.log' && ovRunlog.progress?.loss === 0.065 && runlogJob.activity?.step?.current === 971 &&
      (ovRunlog.hints ?? []).some((h) => /任务日志 \d+ 秒前刚更新/.test(h)),
      `${ovRunlog.progress?.current}/${ovRunlog.progress?.total} ${ovRunlog.progress?.logFile} | ${String(ovRunlog.headline).slice(0, 80)}`)
    delete c6.state.jobs['job-runlog']
    // 1.10.5：恢复续跑首步 tqdm 输出 `600/6000 [00:00<?, ?it/s]`（速率/ETA 尚为 ?）也要识别为最新进度，
    //        不能回退匹配旧日志行（否则面板误显示旧的 1/6000 与旧速率）
    writeFileSync(join(jobsDir6, 'job-pending.run.log'),
      'shihan_krea2_v11_main: 10%|█ | 600/6000 [04:14<423:21:04, 254.05s/it, lr: 1.0e-04 loss: 1.557e-01]\n' +
      'Skipping first sample due to config setting\n' +
      'shihan_krea2_v11_main: 10%|█ | 600/6000 [00:00<?, ?it/s]', 'utf8')
    c6.state.jobs['job-pending'] = {
      id: 'job-pending', status: 'running', stage: 'running', stepId: 's3', capability: 'lora_training', workflowId: 'wf-x',
      createdAt: new Date(Date.now() + 1000).toISOString(), startedAt: new Date().toISOString(),
      cwd: join(dir6, 'no-logs-here'), progressBase: 0, progressTotal: 6000, resumedFromStep: 600, resumeCount: 2,
      resumePlan: { strategy: 'native' }, command: ['python', 'run.py', 'x.yaml'],
    }
    const ovPend = await collectOverview(c6, { version: 'test' })
    check('1.10.5 恢复续跑首步（?it/s）不回退匹配旧进度行：显示 600/6000、不编造速率/ETA',
      ovPend.progress?.kind === 'training' && ovPend.progress?.current === 600 && ovPend.progress?.total === 6000 &&
      ovPend.progress?.pct === 10 && ovPend.progress?.secPerIt == null && ovPend.progress?.etaAt == null &&
      !/254\.05|null|NaN/.test(String(ovPend.headline)) &&
      (ovPend.hints ?? []).some((h) => /从第 600/.test(h)),
      `${ovPend.progress?.current}/${ovPend.progress?.total} | ${String(ovPend.headline).slice(0, 90)}`)
    delete c6.state.jobs['job-pending']
  }
  await dash6?.close?.()

  // ---------- 16. 1.5.0：面板默认 on-demand（空闲不启动；有活动才启动；lrc_open_dashboard 按需打开） ----------
  const dir7 = mkdtempSync(join(tmpdir(), 'lrc-selftest7-'))
  const rig7 = makeCtx()
  apply(rig7.ctx, { dataDir: dir7, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 50, dashboard: { port: 0, autoOpen: false } })
  check('isActive：空状态 → false', rig7.ctx.__lrc.isActive() === false, String(rig7.ctx.__lrc.isActive()))
  const d7auto = await rig7.ctx.__lrc.dashboardReady
  check('默认 auto 模式：空闲启动 dsh 时面板不自动启动', d7auto === null && rig7.ctx.__lrc.dashboard === null, String(d7auto))
  const open7 = await rig7.tools.get('lrc_open_dashboard').execute({ open: false }, { agent: { id: 'sess-7' } })
  check('lrc_open_dashboard 按需启动并返回 URL', open7.data.ok === true && String(open7.data.url ?? '').startsWith('http://127.0.0.1:') && Boolean(rig7.ctx.__lrc.dashboard?.url), open7.data.url ?? open7.text.slice(0, 60))
  await rig7.ctx.__lrc.dashboard?.close?.()
  rmSync(dir7, { recursive: true, force: true })

  // 1.6.1：auto 模式启动时一律不启动面板（即使 state.json 里有历史 running job/未完成工作流）；
  //        仅本进程内发生任务状态变化后才懒启动。残留/陈旧工作流不算活动。
  const dir8 = mkdtempSync(join(tmpdir(), 'lrc-selftest8-'))
  writeFileSync(join(dir8, 'state.json'), JSON.stringify({
    leases: {}, waiters: [], sessions: {},
    workflows: { 'wf-x': { id: 'wf-x', goal: '测试', status: 'ready', updatedAt: new Date().toISOString(), steps: [{ id: 's1', title: '步骤一', capability: 'lora_training', status: 'pending' }] } },
    jobs: { 'job-x': { id: 'job-x', status: 'running', stage: 'running', stepId: 's1', capability: 'lora_training', createdAt: new Date().toISOString() } },
  }), 'utf8')
  const rig8 = makeCtx()
  apply(rig8.ctx, { dataDir: dir8, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 50, dashboard: { port: 0, autoOpen: false } })
  const d8boot = await rig8.ctx.__lrc.dashboardReady
  check('auto 模式：启动 dsh 时不因历史活动任务自动启动面板', d8boot === null && rig8.ctx.__lrc.dashboard === null && rig8.ctx.__lrc.isActive() === true, `boot=${d8boot} active=${rig8.ctx.__lrc.isActive()}`)
  rig8.ctx.__lrc._saveState() // 模拟本进程内任务状态变化（plan/acquire/delegate/update）
  for (let i = 0; i < 30 && !rig8.ctx.__lrc.dashboard?.url; i++) await tick(50)
  check('auto 模式：本进程发生状态变化后懒启动面板', Boolean(rig8.ctx.__lrc.dashboard?.url), rig8.ctx.__lrc.dashboard?.url ?? 'null')
  await rig8.ctx.__lrc.dashboard?.close?.()
  rmSync(dir8, { recursive: true, force: true })

  // 陈旧/残留工作流（18:49 失败遗留那种）：s1 停在 running 无 job/租约、updatedAt 2 小时前 → 不算活动、不启动
  const dir8b = mkdtempSync(join(tmpdir(), 'lrc-selftest8b-'))
  const oldIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
  writeFileSync(join(dir8b, 'state.json'), JSON.stringify({
    leases: {}, waiters: [], sessions: {},
    workflows: { 'wf-old': { id: 'wf-old', goal: '旧失败任务', status: 'ready', nextStepId: 's1', updatedAt: oldIso, createdAt: oldIso,
      steps: [{ id: 's1', title: '旧 smoke', capability: 'lora_training', phase: 'smoke', status: 'running' }, { id: 's2', title: '旧正式', capability: 'lora_training', phase: 'main', status: 'pending' }] } },
    jobs: { 'job-old': { id: 'job-old', status: 'failed', exitCode: 1, stepId: 's1', capability: 'lora_training', createdAt: oldIso } },
  }), 'utf8')
  const rig8b = makeCtx()
  apply(rig8b.ctx, { dataDir: dir8b, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 50, dashboard: { port: 0, autoOpen: false } })
  await rig8b.ctx.__lrc.dashboardReady
  const active8b = rig8b.ctx.__lrc.isActive()
  rig8b.ctx.__lrc._saveState()
  await tick(180)
  check('残留/陈旧工作流不算活动：保存状态也不启动面板', active8b === false && rig8b.ctx.__lrc.dashboard === null, `active=${active8b} dash=${rig8b.ctx.__lrc.dashboard}`)

  // 近期新编排的 ready 工作流（下一步 pending）算活动
  writeFileSync(join(dir8b, 'state.json'), JSON.stringify({
    leases: {}, waiters: [], sessions: {},
    workflows: { 'wf-new': { id: 'wf-new', goal: '新任务', status: 'ready', nextStepId: 's1', updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(),
      steps: [{ id: 's1', title: '新 smoke', capability: 'lora_training', phase: 'smoke', status: 'pending' }] } },
    jobs: {},
  }), 'utf8')
  const rig8c = makeCtx()
  apply(rig8c.ctx, { dataDir: dir8b, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 50, dashboard: { port: 0, autoOpen: false } })
  await rig8c.ctx.__lrc.dashboardReady
  check('近期 ready 工作流（下一步 pending）算活动', rig8c.ctx.__lrc.isActive() === true, String(rig8c.ctx.__lrc.isActive()))
  rmSync(dir8b, { recursive: true, force: true })

  // ---------- 17. 1.6.0：等 Agent 空闲再停模型（防 ECONNREFUSED）+ sessionId 占位符纠正 + 失败自动标步骤 ----------
  process.env.LRC_NO_DASHBOARD = '1' // 本段不测面板：避免自动起面板/弹浏览器
  const dir9 = mkdtempSync(join(tmpdir(), 'lrc-selftest9-'))
  const stopMark9 = join(dir9, 'stop.txt')
  const runMark9 = join(dir9, 'run.txt')
  const startMark9 = join(dir9, 'start.txt')
  const rig9 = makeCtx()
  const agent9 = makeAgent('sess-9')
  agent9.status = 'running' // 模拟：本轮回复结束但模型仍在生成 / 下一轮在途
  rig9.agents.set('sess-9', agent9)
  const net9 = { 1234: true }
  const prober9 = { exists: () => true, isDir: () => true, tcp: async (p) => Boolean(net9[String(p)]), http: async () => ({ ok: false, status: 0 }) }
  apply(rig9.ctx, {
    dataDir: dir9,
    dashboard: { enabled: false },
    declaredCapabilities: [
      { id: 'local_llm', stopCommand: mkEval(stopMark9, 'STOP\n'), startCommand: mkEval(startMark9, 'START\n') },
      { id: 'lora_training', appPath: dir9, runCommand: mkEval(runMark9, 'RUN\n'), runCwd: dir9, requiredFreeRamMb: 100, requiredFreeVramMb: 0 },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: prober9,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 40, busyPollMs: 40, maxBusyWaitSec: 5, injectOnFinish: true, stopWaitSec: 0.1, readyTimeoutSec: 0.5, stopTimeoutSec: 10, startTimeoutSec: 10, runTimeoutSec: 10 },
  })
  await tick(120)
  const T9 = rig9.tools
  const p9 = await T9.get('lrc_plan_workflow').execute({ goal: '训练一个 LoRA', sessionId: 'current', steps: [{ title: '训练', capability: 'lora_training', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-9' } })
  check('sessionId 占位符 current 被纠正为真实会话 id', rig9.ctx.__lrc.state.workflows[p9.data.workflowId]?.sessionId === 'sess-9', String(rig9.ctx.__lrc.state.workflows[p9.data.workflowId]?.sessionId))
  const d9 = await T9.get('lrc_delegate').execute({ workflowId: p9.data.workflowId }, { agent: { id: 'sess-9' } })
  const job9id = d9.data.jobId
  const d9dup = await T9.get('lrc_delegate').execute({ workflowId: p9.data.workflowId }, { agent: { id: 'sess-9' } })
  check('同一工作流已有排队/运行中委托任务时拒绝重复委托（already_running）', d9dup.data.status === 'already_running' && Boolean(d9dup.data.jobId), `${d9dup.data.status} | ${String(d9dup.text).slice(0, 60)}`)
  await tick(260) // 远超 fallbackMs(40ms)
  check('Agent running 时到点也不停模型（job 仍 queued、未执行 stop）', rig9.ctx.__lrc.state.jobs[job9id]?.status === 'queued' && !existsSync(stopMark9), `${rig9.ctx.__lrc.state.jobs[job9id]?.status} stop=${existsSync(stopMark9)}`)
  agent9.status = 'idle'
  rig9.ctx.fire('agent/status', { agent: agent9, status: 'idle' })
  const deadline9 = Date.now() + 8000
  while (Date.now() < deadline9) {
    const st = rig9.ctx.__lrc.state.jobs[job9id]?.status
    if (st && st !== 'queued' && st !== 'running') break
    await tick(100)
  }
  const job9 = rig9.ctx.__lrc.state.jobs[job9id] ?? {}
  check('收到 agent/status=idle 后才停模型并执行（succeeded）', job9.status === 'succeeded' && existsSync(stopMark9) && existsSync(runMark9) && existsSync(startMark9), `${job9.status} stop=${existsSync(stopMark9)} run=${existsSync(runMark9)}`)
  check('1.10.1 空闲触发后结果通知送达原会话（inject，不 steer 自动触发新一轮）', job9.wakeOk === true && agent9.injected.length > 0 && agent9.steered.length === 0, `wakeOk=${job9.wakeOk} injected=${agent9.injected.length} steered=${agent9.steered.length}`)
  // 委托失败 → 步骤自动标 failed（不再停 running），并带退出码
  const p9b = await T9.get('lrc_plan_workflow').execute({ goal: '再训练一个 LoRA', steps: [{ title: '会失败', capability: 'lora_training', phase: 'smoke', runCommand: [process.execPath, '-e', 'process.exit(3)'] }] }, { agent: { id: 'sess-9' } })
  const d9b = await T9.get('lrc_delegate').execute({ workflowId: p9b.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-9' } })
  const job9bId = d9b.data.jobId
  const deadline9b = Date.now() + 8000
  while (Date.now() < deadline9b) {
    const st = rig9.ctx.__lrc.state.jobs[job9bId]?.status
    if (st && st !== 'queued' && st !== 'running') break
    await tick(100)
  }
  const wf9b = rig9.ctx.__lrc.state.workflows[p9b.data.workflowId] ?? {}
  check('委托失败自动把步骤标 failed（不残留 running）并写明退出码', wf9b.steps?.[0]?.status === 'failed' && /退出码 3/.test(wf9b.steps?.[0]?.note ?? ''), `${wf9b.steps?.[0]?.status} | ${wf9b.steps?.[0]?.note ?? ''}`)
  // 1.7.0：失败备注提取根因行（不是 tqdm/命令清单残片），并按完整日志分类 config
  const failScript9 = "console.error('steps:  1%|  | 1/100 [00:01<01:39, 1.00s/it, avr_loss=0.5]'); console.error('Traceback (most recent call last):'); console.error('  File \\\"krea2_train_network.py\\\", line 614, in main'); console.error('ValueError: either --sdpa, --flash-attn, --flash3 must be specified'); console.error('subprocess.CalledProcessError: Command ' + JSON.stringify(Array(40).fill('--some-long-argument')).slice(1, -1) + ' returned non-zero exit status 1'); process.exit(1)"
  const p9c = await T9.get('lrc_plan_workflow').execute({ goal: '失败根因提取', steps: [{ title: '缺参数失败', capability: 'lora_training', phase: 'smoke', runCommand: [process.execPath, '-e', failScript9] }] }, { agent: { id: 'sess-9' } })
  const d9c = await T9.get('lrc_delegate').execute({ workflowId: p9c.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-9' } })
  const job9cId = d9c.data.jobId
  const deadline9c = Date.now() + 8000
  while (Date.now() < deadline9c) {
    const st = rig9.ctx.__lrc.state.jobs[job9cId]?.status
    if (st && st !== 'queued' && st !== 'running') break
    await tick(100)
  }
  const job9c = rig9.ctx.__lrc.state.jobs[job9cId] ?? {}
  const wf9c = rig9.ctx.__lrc.state.workflows[p9c.data.workflowId] ?? {}
  const st9c = wf9c.steps?.[0] ?? {}
  check('委托失败备注写入根因行（ValueError: …）而不是包装层命令清单', /ValueError: either --sdpa/.test(st9c.note ?? '') && !/some-long-argument/.test(st9c.note ?? '') && /ValueError: either --sdpa/.test(job9c.rootCause ?? ''), `note=${String(st9c.note ?? '').slice(0, 110)} | rootCause=${String(job9c.rootCause ?? '').slice(0, 60)}`)
  check('委托失败按完整日志分类 config 并附建议（步骤与 job 一致）', st9c.failureKind === 'config' && job9c.failureKind === 'config' && /参数/.test(st9c.advice ?? '') && /失败原因：ValueError/.test(agent9.injected.at(-1)?.content?.[0]?.text ?? ''), `${st9c.failureKind}/${job9c.failureKind}`)
  rmSync(dir9, { recursive: true, force: true })

  // ---------- 17b. 1.7.0：启动自愈（上次进程退出遗留的 running job / 孤儿 running 步骤） ----------
  const dir9d = mkdtempSync(join(tmpdir(), 'lrc-selftest9d-'))
  const dead = spawnSync(process.execPath, ['-e', '']) // 已退出的进程 pid
  const deadPid = dead.pid || 4000000
  const oldIso9d = new Date(Date.now() - 3600 * 1000).toISOString()
  writeFileSync(join(dir9d, 'state.json'), JSON.stringify({
    leases: { gpu: { capability: 'lora_training', sessionId: 'sess-old', workflowId: 'wf-crash', stepId: 's1', acquiredAt: oldIso9d, delegatedJobId: 'job-crash' } },
    waiters: [], sessions: {},
    workflows: {
      'wf-crash': { id: 'wf-crash', goal: '崩溃遗留', status: 'ready', sessionId: 'sess-old', updatedAt: oldIso9d, nextStepId: 's1', steps: [{ id: 's1', title: '训练', capability: 'lora_training', phase: 'smoke', status: 'running' }] },
      'wf-zombie': { id: 'wf-zombie', goal: '历史残留', status: 'ready', sessionId: 'current', updatedAt: oldIso9d, nextStepId: 's1', steps: [{ id: 's1', title: '残留步骤', capability: 'lora_training', phase: 'smoke', status: 'running' }] },
    },
    jobs: { 'job-crash': { id: 'job-crash', workflowId: 'wf-crash', stepId: 's1', capability: 'lora_training', status: 'running', createdAt: oldIso9d, startedAt: oldIso9d, ownerPid: deadPid } },
  }), 'utf8')
  const rig9d = makeCtx()
  apply(rig9d.ctx, {
    dataDir: dir9d, dashboard: { enabled: false },
    declaredCapabilities: [{ id: 'lora_training', appPath: dir9d, runCommand: [process.execPath, '-e', '0'] }],
    autoProbe: false, probeTimeoutMs: 30, __prober: prober9,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
  })
  await tick(80)
  const st9d = rig9d.ctx.__lrc.state
  const jobCrash = st9d.jobs['job-crash'] ?? {}
  const stepCrash = st9d.workflows['wf-crash']?.steps?.[0] ?? {}
  const stepZombie = st9d.workflows['wf-zombie']?.steps?.[0] ?? {}
  check('启动自愈：已退出进程遗留的 running job 标 failed/interrupted 并释放其租约',
    jobCrash.status === 'failed' && jobCrash.failureKind === 'interrupted' && /宿主进程已退出/.test(jobCrash.error ?? '') && !st9d.leases.gpu && stepCrash.status === 'failed' && stepCrash.failureKind === 'interrupted',
    `${jobCrash.status}/${jobCrash.failureKind} lease=${Boolean(st9d.leases.gpu)} step=${stepCrash.status}/${stepCrash.failureKind}`)
  check('启动自愈：孤儿 running 步骤标 failed/interrupted，且保留原 updatedAt（不冒充最新活动）',
    stepZombie.status === 'failed' && stepZombie.failureKind === 'interrupted' && st9d.workflows['wf-zombie']?.updatedAt === oldIso9d && /中断残留/.test(stepZombie.note ?? ''),
    `${stepZombie.status}/${stepZombie.failureKind} updatedAt=${st9d.workflows['wf-zombie']?.updatedAt}`)
  rmSync(dir9d, { recursive: true, force: true })

  // ---------- 18. 1.6.2：状态面板在“开始编排/调度任务”时主动弹浏览器（含静默启动后补弹、不重复） ----------
  delete process.env.LRC_NO_DASHBOARD
  process.env.LRC_NO_BROWSER_OPEN = '1' // 不真的拉浏览器
  const dir10 = mkdtempSync(join(tmpdir(), 'lrc-selftest10-'))
  const prober10 = { exists: () => true, isDir: () => true, tcp: async () => false, http: async () => ({ ok: false, status: 0 }) }
  const rig10 = makeCtx()
  apply(rig10.ctx, {
    dataDir: dir10,
    declaredCapabilities: [{ id: 'comfyui', appPath: dir10 }],
    autoProbe: true, probeTimeoutMs: 40, __prober: prober10,
    dashboard: { port: 0, autoOpen: true, enabled: 'auto' },
  })
  const T10 = rig10.tools
  // 模拟 AI 先用 open:false 静默启动面板（例如版本核对）→ 不弹浏览器
  const od10 = await T10.get('lrc_open_dashboard').execute({ open: false }, { agent: { id: 'sess-10' } })
  check('静默启动面板（open:false）不打开浏览器', od10.data.ok === true && Boolean(rig10.ctx.__lrc.dashboard?.url) && rig10.ctx.__lrc.browserOpens === 0, `opens=${rig10.ctx.__lrc.browserOpens}`)
  // 开始编排任务（状态变化 + 活跃）→ 补弹一次
  const pw10 = await T10.get('lrc_plan_workflow').execute({ goal: '出图', steps: [{ title: '冒烟出图', capability: 'comfyui', phase: 'smoke' }] }, { agent: { id: 'sess-10' } })
  await tick(120)
  check('开始编排任务（lrc_plan_workflow）时主动弹出控制台一次', rig10.ctx.__lrc.browserOpens === 1, `opens=${rig10.ctx.__lrc.browserOpens} wf=${pw10.data.workflowId}`)
  rig10.ctx.__lrc._saveState()
  await tick(80)
  check('同一进程内不会重复弹浏览器', rig10.ctx.__lrc.browserOpens === 1, `opens=${rig10.ctx.__lrc.browserOpens}`)
  await rig10.ctx.__lrc.dashboard?.close?.()
  rmSync(dir10, { recursive: true, force: true })

  // 正常路径：启动时不弹；第一次编排任务时启动面板并弹浏览器
  const dir11 = mkdtempSync(join(tmpdir(), 'lrc-selftest11-'))
  const rig11 = makeCtx()
  apply(rig11.ctx, {
    dataDir: dir11,
    declaredCapabilities: [{ id: 'comfyui', appPath: dir11 }],
    autoProbe: true, probeTimeoutMs: 40, __prober: prober10,
    dashboard: { port: 0, enabled: 'auto' }, // autoOpen 默认 true
  })
  await rig11.ctx.__lrc.dashboardReady
  await tick(150) // 等 declareFromConfig 探测登记完成（异步）
  check('autoOpen 默认 true 时启动仍不弹（dashboard 为 null、browserOpens=0）', rig11.ctx.__lrc.dashboard === null && rig11.ctx.__lrc.browserOpens === 0, `opens=${rig11.ctx.__lrc.browserOpens}`)
  await rig11.tools.get('lrc_plan_workflow').execute({ goal: '出图', steps: [{ title: '冒烟出图', capability: 'comfyui', phase: 'smoke' }] }, { agent: { id: 'sess-11' } })
  for (let i = 0; i < 40 && !rig11.ctx.__lrc.dashboard?.url; i++) await tick(50)
  await tick(80)
  check('开始编排任务时自动启动面板并主动弹浏览器', Boolean(rig11.ctx.__lrc.dashboard?.url) && rig11.ctx.__lrc.browserOpens === 1, `opens=${rig11.ctx.__lrc.browserOpens}`)
  await rig11.ctx.__lrc.dashboard?.close?.()
  rmSync(dir11, { recursive: true, force: true })

  // 1.6.4：目标端口已有本插件面板时默认复用（不再顺延端口并重复弹浏览器窗口）
  const dir12 = mkdtempSync(join(tmpdir(), 'lrc-selftest12-'))
  const rig12a = makeCtx()
  apply(rig12a.ctx, { dataDir: dir12, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 40, dashboard: { port: 0, enabled: true, autoOpen: false, reuseExisting: false } })
  const da12 = await rig12a.ctx.__lrc.dashboardReady
  const port12 = da12?.port
  const rig12b = makeCtx()
  apply(rig12b.ctx, { dataDir: dir12, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 40, dashboard: { port: port12, enabled: 'auto', autoOpen: false } })
  const od12 = await rig12b.tools.get('lrc_open_dashboard').execute({ open: false }, { agent: { id: 'sess-12' } })
  check('端口已有本插件面板时默认复用（不漂移到下一个端口）', Boolean(port12) && od12.data.ok === true && od12.data.reused === true && od12.data.port === port12, JSON.stringify({ reused: od12.data.reused, port: od12.data.port, expect: port12 }))
  // 1.7.0：目标端口是旧版本面板（version 不一致）时不复用，另起端口
  const oldSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ app: 'dsh-local-resource-console', version: '0.0.1-old', pid: 1, port: 0 }))
  })
  await new Promise((resolve) => oldSrv.listen(0, '127.0.0.1', resolve))
  const oldPort12 = oldSrv.address().port
  const dir12c = mkdtempSync(join(tmpdir(), 'lrc-selftest12c-'))
  const rig12c = makeCtx()
  apply(rig12c.ctx, { dataDir: dir12c, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 40, dashboard: { port: oldPort12, enabled: true, autoOpen: false, reuseExisting: true } })
  const dc12c = await rig12c.ctx.__lrc.dashboardReady
  check('目标端口是旧版本面板时不复用（版本不一致另起端口）', Boolean(dc12c?.url) && dc12c.port !== oldPort12 && dc12c.reused === false, `${dc12c?.port} vs old ${oldPort12}`)
  await rig12c.ctx.__lrc.dashboard?.close?.()
  await new Promise((resolve) => oldSrv.close(resolve))
  rmSync(dir12c, { recursive: true, force: true })
  await rig12a.ctx.__lrc.dashboard?.close?.()
  rmSync(dir12, { recursive: true, force: true })

  // ---------- 20. 1.8.0：暂停/恢复（保存进度与检查点、停止任务释放显存/内存、清理后断点续跑） ----------
  process.env.LRC_NO_DASHBOARD = '1'
  process.env.LRC_NO_BROWSER_OPEN = '1'

  // 20a. resume.js：检查点发现 / 续训命令规划 / --resume 预算修正 / 检查点参数自动追加
  const dirR = mkdtempSync(join(tmpdir(), 'lrc-resume-'))
  const outR = join(dirR, 'out'); mkdirSync(outR, { recursive: true })
  writeFakeCkpt(join(outR, 'demo-000004.safetensors'), { ss_steps: '120', ss_epoch: '4' })
  writeFakeCkpt(join(outR, 'demo-000005.safetensors'), { ss_steps: '150', ss_epoch: '5' }, { valid: false }) // 半截文件应跳过
  writeFakeCkpt(join(outR, 'demo-000002.safetensors'), { ss_steps: '60', ss_epoch: '2' })
  const pastR = new Date(Date.now() - 3600 * 1000)
  utimesSync(join(outR, 'demo-000002.safetensors'), pastR, pastR)
  const cmdR = ['bash', '-lc', `export HF_HOME='D:/tmp/hf'; "$PY" -m accelerate.commands.launch --mixed_precision bf16 krea2_train_network.py --max_train_epochs 20 --save_every_n_epochs 2 --output_dir '${outR}' --output_name demo --seed 42`]
  const dR = discoverCheckpoint({ command: cmdR, afterMs: Date.now() - 5000, baseSteps: 240, baseEpochs: 8 })
  check('检查点发现：跳过半截/过期文件，按元数据算绝对步数（含恢复基准）与 stepsPerEpoch',
    dR.kind === 'weights' && dR.steps === 360 && dR.epoch === 12 && dR.stepsPerEpoch === 30 && dR.totalSteps === 600 && /demo-000004\.safetensors$/.test(dR.path),
    JSON.stringify({ kind: dR.kind, steps: dR.steps, epoch: dR.epoch, spe: dR.stepsPerEpoch, total: dR.totalSteps, name: dR.name }))
  const stDirR = join(outR, 'demo-000006-state'); mkdirSync(stDirR, { recursive: true })
  writeFakeCkpt(join(stDirR, 'model.safetensors'), {}); writeFileSync(join(stDirR, 'optimizer.bin'), 'y')
  const dStateR = discoverCheckpoint({ command: cmdR, afterMs: Date.now() - 5000 })
  check('检查点发现：state 目录（accelerate save_state）优先于旧权重，按 epoch 名换算步数',
    dStateR.kind === 'state' && dStateR.steps === 180 && dStateR.path === stDirR,
    JSON.stringify({ kind: dStateR.kind, steps: dStateR.steps, path: dStateR.path }))
  const augR = augmentCheckpointArgs(cmdR, { everySteps: 20, keep: 1 })
  const augTextR = commandText(augR.command)
  check('自动追加可暂停的定期检查点参数（--save_every_n_steps 20 --save_last_n_steps 1，bash 语法有效）',
    augR.added.includes('--save_every_n_steps') && /--save_every_n_steps 20/.test(augTextR) && /--save_last_n_steps 1/.test(augTextR) && bashSyntaxOk(augTextR),
    augTextR.slice(-100))
  const augAgain = augmentCheckpointArgs(augR.command, { everySteps: 20, keep: 1 })
  const cmdH3R = ['python', 'minimax_h3_generate_video.py', '--task', 't2va', '--output_dir', outR]
  const augH3 = augmentCheckpointArgs(cmdH3R, { everySteps: 20, keep: 1 })
  check('已有 --save_every_n_steps 不重复追加；非训练命令（H3 生成）不改命令',
    augAgain.added.length === 0 && augH3.added.length === 0 && commandText(augH3.command) === commandText(cmdH3R), `${augAgain.added.length}/${augH3.added.length}`)

  const dirAdj = mkdtempSync(join(tmpdir(), 'lrc-resume-adj-'))
  const outAdj = join(dirAdj, 'out'); mkdirSync(outAdj, { recursive: true })
  const stateAdj = join(outAdj, 'foo-state'); mkdirSync(stateAdj, { recursive: true })
  writeFakeCkpt(join(stateAdj, 'model.safetensors'), { ss_steps: '100', ss_epoch: '10' }); writeFileSync(join(stateAdj, 'optimizer.bin'), 'o')
  const cmdAdj = ['bash', '-lc', `"$PY" -m accelerate.commands.launch krea2_train_network.py --max_train_epochs 20 --resume '${stateAdj}' --output_dir '${outAdj}' --output_name foo`]
  const adjR = adjustInitialResumeCommand({ command: cmdAdj })
  const adjTextR = commandText(adjR.command)
  check('--resume 预算修正：state 已完成 100/200 步 → 改写为 --max_train_steps 100（musubi 不会自动跳过已完成步数）',
    adjR.adjusted === true && adjR.progressBase === 100 && adjR.totalSteps === 200 && adjR.remainingSteps === 100 &&
    /--max_train_steps 100/.test(adjTextR) && !/--max_train_epochs/.test(adjTextR) && /--resume /.test(adjTextR) && bashSyntaxOk(adjTextR),
    adjTextR.slice(-150))
  const planW = buildResumePlan({ command: cmdR, checkpoint: { kind: 'weights', path: join(outR, 'demo-000004.safetensors'), steps: 100, epoch: 5 }, totalSteps: 600 })
  const planWText = commandText(planW.command)
  check('恢复规划（weights）：--network_weights + 剩余 --max_train_steps，移除 --max_train_epochs/--resume',
    planW.strategy === 'weights' && planW.progressBase === 100 && planW.remainingSteps === 500 &&
    /--network_weights /.test(planWText) && /demo-000004\.safetensors/.test(planWText) && /--max_train_steps 500/.test(planWText) && !/--max_train_epochs/.test(planWText) && !/--resume /.test(planWText) && bashSyntaxOk(planWText),
    planWText.slice(-180))
  const planS = buildResumePlan({ command: cmdR, checkpoint: { kind: 'state', path: stDirR, steps: 180, epoch: 6 }, totalSteps: 600 })
  const planSText = commandText(planS.command)
  check('恢复规划（state）：--resume <stateDir> + 剩余 --max_train_steps',
    planS.strategy === 'state' && planS.progressBase === 180 && planS.remainingSteps === 420 &&
    /--resume /.test(planSText) && /--max_train_steps 420/.test(planSText) && !/--network_weights /.test(planSText) && bashSyntaxOk(planSText),
    planSText.slice(-160))
  const planRestart = buildResumePlan({ command: cmdH3R, checkpoint: { kind: 'none' }, totalSteps: null })
  check('恢复规划（无检查点/非训练命令）：明确降级为从头重跑并说明', planRestart.strategy === 'restart' && /从该步骤开头重新执行|从头重跑/.test(planRestart.note), planRestart.note)
  const planCustom = buildResumePlan({ command: cmdH3R, checkpoint: { kind: 'weights', path: 'C:/x/ck.safetensors', steps: 5 }, totalSteps: 10, overrideCommand: [process.execPath, 'resume.js', '--ck', '{checkpoint}', '--remain', '{remainingSteps}'] })
  check('恢复规划（自定义 resumeCommand 模板）：{checkpoint}/{remainingSteps} 替换生效',
    planCustom.strategy === 'custom' && planCustom.command.includes('C:/x/ck.safetensors') && planCustom.command.includes('5'), JSON.stringify(planCustom.command))
  const parsedProgR = parseLastProgress('steps:  93%|██| 970/1036 [4:34:07<18:40, 16.97s/it, avr_loss=0.0651]')
  check('parseLastProgress 解析 tqdm 进度（暂停快照用）', parsedProgR?.current === 970 && parsedProgR?.total === 1036 && parsedProgR?.loss === 0.0651 && parsedProgR?.secPerIt === 16.97, JSON.stringify(parsedProgR))
  const parsedPendR = parseLastProgress('old: 1/6000 [04:14<423:21:04, 254.05s/it]\nshihan: 10%|█ | 600/6000 [00:00<?, ?it/s]\n')
  check('parseLastProgress 识别 tqdm 起步行（?it/s）：取最新步数，速率/ETA 为 null', parsedPendR?.current === 600 && parsedPendR?.total === 6000 && parsedPendR?.secPerIt === null && parsedPendR?.etaSec === null && parsedPendR?.pending === true, JSON.stringify(parsedPendR))
  const badMeta = readSafetensorsMeta(join(outR, 'demo-000005.safetensors'))
  check('readSafetensorsMeta：半截 safetensors 判为无效（暂停时不会把写了一半的检查点当可用）', Boolean(badMeta) && badMeta.valid === false, JSON.stringify(badMeta))
  rmSync(dirR, { recursive: true, force: true }); rmSync(dirAdj, { recursive: true, force: true })

  // 20b. 引擎暂停：长任务被进程树结束、进度/检查点记录、显存/内存释放（不重启被停的 local_llm）
  const dirP = mkdtempSync(join(tmpdir(), 'lrc-pause-'))
  const outP = join(dirP, 'out'); mkdirSync(outP, { recursive: true })
  const strataUpP = join(dirP, 'strata.up')
  writeFileSync(strataUpP, 'up')
  const stopStrataP = [process.execPath, '-e', `try{require('fs').unlinkSync(${JSON.stringify(strataUpP)})}catch{}`]
  const startStrataP = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(strataUpP)},'up')`]
  const proberP = {
    exists: (p) => { try { return existsSync(p) } catch { return false } },
    isDir: (p) => { try { return existsSync(p) } catch { return false } },
    tcp: async (p) => (Number(p) === 1234 ? existsSync(strataUpP) : false),
    http: async () => ({ ok: false, status: 0 }),
  }
  const longScriptP = "let n=0; setInterval(function(){ n++; process.stdout.write('steps: '+n+'/1000 [00:01<01:00, 1.50s/it, avr_loss=0.5]' + String.fromCharCode(13)); }, 70); setInterval(function(){}, 1000);"
  const longCmdP = [process.execPath, '-e', longScriptP, 'pause_train_network.py', '--output_dir', outP, '--output_name', 'pausejob', '--max_train_epochs', '100']
  const rigP = makeCtx()
  const agentP = makeAgent('sess-P'); rigP.agents.set('sess-P', agentP)
  apply(rigP.ctx, {
    dataDir: dirP,
    declaredCapabilities: [
      { id: 'local_llm', appPath: dirP, port: 1234, stopCommand: stopStrataP, startCommand: startStrataP },
      { id: 'lora_training', appPath: dirP, runCommand: [process.execPath, '-e', 'process.exit(0)'], requiredFreeRamMb: 100, requiredFreeVramMb: 100 },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: proberP,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000, gpuTotalMb: 12282 }),
    delegate: { fallbackMs: 30, stopWaitSec: 0.2, readyTimeoutSec: 0.3, stopTimeoutSec: 10, startTimeoutSec: 10, runTimeoutSec: 60 },
  })
  await tick(120)
  const TP = rigP.tools; const cP = rigP.ctx.__lrc
  const pP = await TP.get('lrc_plan_workflow').execute({ goal: '暂停测试', steps: [{ title: '长训练（可暂停）', capability: 'lora_training', phase: 'smoke', runCommand: longCmdP, runCwd: dirP }] }, { agent: { id: 'sess-P' } })
  const dP = await TP.get('lrc_delegate').execute({ workflowId: pP.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-P' } })
  const jobP = dP.data.jobId
  const startedP = await waitFor(() => {
    const j = cP.state.jobs[jobP]
    const lp = join(dirP, 'jobs', `${jobP}.run.log`)
    return j && j.status === 'running' && existsSync(lp) && readFileSync(lp, 'utf8').includes('steps:')
  }, 6000, 60)
  check('暂停测试任务已启动（local_llm 被停让位，训练日志出现 tqdm 进度）', Boolean(startedP) && !existsSync(strataUpP) && cP.activeProcs.has(jobP), String(startedP))
  check('首次运行自动追加可暂停检查点参数（effectiveCommand 含 --save_every_n_steps 20）', /--save_every_n_steps 20/.test(commandText(cP.state.jobs[jobP]?.effectiveCommand ?? [])), commandText(cP.state.jobs[jobP]?.effectiveCommand ?? []).slice(-110))
  await tick(240)
  writeFakeCkpt(join(outP, 'pausejob-000001.safetensors'), { ss_steps: '10', ss_epoch: '1' })
  const pausedP = await cP.pauseJob({ reason: 'selftest_pause' })
  const jP = cP.state.jobs[jobP] ?? {}
  const wfP = cP.state.workflows[pP.data.workflowId] ?? {}
  check('pauseJob：记录进度+检查点，job/step/workflow 标 paused，释放租约',
    pausedP.ok === true && pausedP.status === 'paused' && jP.status === 'paused' && jP.pause?.checkpoint?.kind === 'weights' && jP.pause?.checkpoint?.steps === 10 &&
    wfP.steps?.[0]?.status === 'paused' && wfP.status === 'paused' && !cP.state.leases.gpu &&
    jP.pause?.progress?.total === 1000 && (jP.pause?.progress?.current ?? 0) >= 1,
    JSON.stringify({ job: jP.status, ck: jP.pause?.checkpoint?.kind, steps: jP.pause?.checkpoint?.steps, prog: jP.pause?.progress?.current, total: jP.pause?.progress?.total, lease: Boolean(cP.state.leases.gpu) }))
  await tick(220)
  const sizeA = readFileSync(join(dirP, 'jobs', `${jobP}.run.log`)).length
  await tick(260)
  const sizeB = readFileSync(join(dirP, 'jobs', `${jobP}.run.log`)).length
  check('pauseJob：进程树已结束（日志不再增长、activeProcs 清空），未重启被停的 local_llm（显存/内存保持空闲）',
    sizeA === sizeB && !cP.activeProcs.has(jobP) && !existsSync(strataUpP) && (jP.restarts?.length ?? 0) === 0, `size ${sizeA}->${sizeB} strataUp=${existsSync(strataUpP)}`)
  const ovPausedP = await collectOverview(cP, { version: '1.8.0-test' })
  check('暂停概览：verdict=paused、进度保留、controls 可恢复、提示检查点与恢复方式',
    ovPausedP.verdict === 'paused' && ovPausedP.progress?.kind === 'training' && ovPausedP.progress?.current >= 1 && ovPausedP.progress?.total === 1000 &&
    ovPausedP.controls?.canPause === false && ovPausedP.controls?.canResume === true && ovPausedP.controls?.pausedJobId === jobP &&
    (ovPausedP.hints ?? []).some((h) => /已保存检查点：pausejob-000001\.safetensors/.test(h)) && (ovPausedP.hints ?? []).some((h) => /恢复任务/.test(h)),
    `${ovPausedP.verdict} | ${ovPausedP.headline} | ${ovPausedP.hints?.[1] ?? ''}`)
  const dP2 = await TP.get('lrc_delegate').execute({ workflowId: pP.data.workflowId }, { agent: { id: 'sess-P' } })
  check('暂停期间同一工作流拒绝重复委托（status=paused）', dP2.data.status === 'paused', dP2.data.status)
  // 用户暂停期间启动本地模型看效果 → 恢复时自动清理（stopCommand）并从检查点以 weights 续跑
  writeFileSync(strataUpP, 'up')
  const resumedP = await cP.resumePausedJob({ reason: 'selftest_resume' })
  const jP2 = cP.state.jobs[jobP] ?? {}
  check('resumePausedJob：自动清理同组占用（local_llm stopCommand），从权重检查点续跑（progressBase=10, 剩余 990 步）',
    resumedP.ok === true && resumedP.status === 'resumed' && resumedP.strategy === 'weights' && resumedP.progressBase === 10 && resumedP.remainingSteps === 990 &&
    resumedP.cleaned?.[0]?.capability === 'local_llm' && resumedP.cleaned?.[0]?.method === 'stopCommand' &&
    !existsSync(strataUpP) && /--network_weights /.test(commandText(jP2.effectiveCommand ?? [])) && /--max_train_steps 990/.test(commandText(jP2.effectiveCommand ?? [])) && !/--max_train_epochs/.test(commandText(jP2.effectiveCommand ?? [])),
    JSON.stringify({ ok: resumedP.ok, strategy: resumedP.strategy, base: resumedP.progressBase, rem: resumedP.remainingSteps, cleaned: resumedP.cleaned?.map((x) => x.capability + ':' + x.method) }))
  const runningP2 = await waitFor(() => cP.activeProcs.has(jobP) && cP.state.jobs[jobP]?.status === 'running', 4000, 60)
  await tick(2300)
  const pausedP2 = await cP.pauseJob({ reason: 'selftest_cleanup' })
  check('恢复后任务继续运行（base 进度叠加展示）并可再次暂停清理', Boolean(runningP2) && pausedP2.ok === true && cP.state.jobs[jobP]?.status === 'paused', `${Boolean(runningP2)} / ${pausedP2.status}`)
  const jP3 = cP.state.jobs[jobP] ?? {}
  check('第二次暂停保留累计进度基准（progressBase=10），且不会把上次残留检查点误算到本次',
    jP3.pause?.checkpoint?.kind === 'none' && jP3.progressBase === 10 && jP3.pause?.progress?.total === 1000 && jP3.pause?.progress?.current >= 10,
    JSON.stringify({ ck: jP3.pause?.checkpoint?.kind, base: jP3.progressBase, cur: jP3.pause?.progress?.current }))
  rmSync(dirP, { recursive: true, force: true })

  // 20c. 恢复自动清理无 stopCommand 的同组应用（按声明端口结束进程树）+ 断点续跑命令真正执行
  const dirQ = mkdtempSync(join(tmpdir(), 'lrc-resume-run-'))
  const freePortQ = await new Promise((resolve) => {
    const s = netMod.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const dummyCodeQ = "require('net').createServer(function(s){s.on('error',function(){});try{s.end('ok')}catch(e){}}).on('error',function(){}).listen(" + freePortQ + ",'127.0.0.1',function(){})"
  const dummyChildQ = spawn(process.execPath, ['-e', dummyCodeQ], { stdio: 'ignore', windowsHide: true })
  const upQ = await waitFor(() => tcpProbe(freePortQ), 4000, 60)
  const strataUpQ = join(dirQ, 'strata.up')
  writeFileSync(strataUpQ, 'up')
  const stopStrataQ = [process.execPath, '-e', `try{require('fs').unlinkSync(${JSON.stringify(strataUpQ)})}catch{}`]
  const startStrataQ = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(strataUpQ)},'up')`]
  const realProberQ = {
    exists: (p) => { try { return existsSync(p) } catch { return false } },
    isDir: (p) => { try { return existsSync(p) } catch { return false } },
    tcp: (p) => (Number(p) === 1234 ? Promise.resolve(existsSync(strataUpQ)) : tcpProbe(Number(p), 300)),
    http: async () => ({ ok: false, status: 0 }),
  }
  const rigQ = makeCtx()
  const agentQ = makeAgent('sess-Q'); rigQ.agents.set('sess-Q', agentQ)
  apply(rigQ.ctx, {
    dataDir: dirQ,
    declaredCapabilities: [
      { id: 'comfyui', appPath: dirQ, port: freePortQ },
      { id: 'local_llm', appPath: dirQ, port: 1234, stopCommand: stopStrataQ, startCommand: startStrataQ },
      { id: 'lora_training', appPath: dirQ, runCommand: [process.execPath, '-e', 'process.exit(0)'], requiredFreeRamMb: 0, requiredFreeVramMb: 0 },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: realProberQ,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000, gpuTotalMb: 12282 }),
    delegate: { fallbackMs: 30, injectOnFinish: true, stopWaitSec: 0.5, readyTimeoutSec: 0.3, stopTimeoutSec: 10, startTimeoutSec: 10, runTimeoutSec: 20 },
  })
  await tick(150)
  const cQ = rigQ.ctx.__lrc
  const markerQ = join(dirQ, 'run-argv.json')
  const scriptQ = "require('fs').writeFileSync(" + JSON.stringify(markerQ) + ", JSON.stringify(process.argv.slice(1)))"
  const cmdQ = [process.execPath, '-e', scriptQ, 'q_train_network.py', '--output_dir', dirQ, '--output_name', 'q', '--max_train_epochs', '10']
  const ckQ = join(dirQ, 'q-000004.safetensors')
  writeFakeCkpt(ckQ, { ss_steps: '40', ss_epoch: '4' })
  const nowQ = new Date().toISOString()
  const wfQId = 'wf-pausedq'
  cQ.state.workflows[wfQId] = { id: wfQId, goal: '恢复清理测试', sessionId: 'sess-Q', dynamic: true, status: 'paused', updatedAt: nowQ, nextStepId: 's1', boundaries: [], gate: { required: false, status: 'not_required', done: 0, total: 0 }, steps: [{ id: 's1', title: '假训练', capability: 'lora_training', phase: 'main', status: 'paused', feasible: true, dependsOn: [] }] }
  cQ.state.jobs['job-pausedq'] = { id: 'job-pausedq', workflowId: wfQId, stepId: 's1', capability: 'lora_training', sessionId: 'sess-Q', phase: 'main', status: 'paused', createdAt: nowQ, startedAt: nowQ, attemptStartedAt: nowQ, pausedAt: nowQ, command: cmdQ, cwd: dirQ, env: {}, progressBase: 40, progressTotal: 100, restoreCaps: ['local_llm'], pause: { reason: 'test', queued: false, progress: { current: 42, total: 100 }, checkpoint: { kind: 'weights', path: ckQ, steps: 40, epoch: 4, totalSteps: 100, stepsPerEpoch: 10 }, restoreCaps: ['local_llm'], attemptStartedAt: nowQ } }
  cQ._saveState()
  const resQ = await cQ.resumePausedJob({ reason: 'test' })
  const finishedQ = await waitFor(() => { const j = cQ.state.jobs['job-pausedq']; return j && (j.status === 'succeeded' || j.status === 'failed') }, 5000, 80)
  const jQ = cQ.state.jobs['job-pausedq'] ?? {}
  const argvQ = existsSync(markerQ) ? JSON.parse(readFileSync(markerQ, 'utf8')) : []
  const portClosedQ = !(await tcpProbe(freePortQ))
  const cleanedNamesQ = (resQ.cleaned ?? []).map((x) => x.capability + ':' + x.method)
  check('恢复前清理同组占用：无 stopCommand 的 ComfyUI 按端口结束进程树，local_llm 用 stopCommand',
    Boolean(upQ) && resQ.ok === true && portClosedQ && cleanedNamesQ.includes('comfyui:port_kill') && cleanedNamesQ.includes('local_llm:stopCommand') && (resQ.cleaned ?? []).every((x) => x.ok === true),
    JSON.stringify({ up: Boolean(upQ), ok: resQ.ok, cleaned: resQ.cleaned?.map((x) => ({ c: x.capability, m: x.method, p: x.pids, ok: x.ok })), closed: portClosedQ }))
  check('恢复续跑真正执行：传入 --network_weights <ckpt> 与 --max_train_steps 60（无 --max_train_epochs），任务成功、重开 local_llm 并唤醒会话',
    resQ.ok === true && resQ.strategy === 'weights' && resQ.remainingSteps === 60 && Boolean(finishedQ) && jQ.status === 'succeeded' &&
    argvQ.includes('--network_weights') && argvQ.some((a) => String(a).replace(/\\/g, '/').endsWith('q-000004.safetensors')) && argvQ.includes('--max_train_steps') && argvQ[argvQ.indexOf('--max_train_steps') + 1] === '60' && !argvQ.includes('--max_train_epochs') &&
    existsSync(strataUpQ) && (jQ.restarts ?? []).some((r) => r.capability === 'local_llm' && r.healthy === true) &&
    agentQ.injected.some((m) => /委托任务已结束/.test(m.content?.[0]?.text ?? '')),
    JSON.stringify({ strategy: resQ.strategy, rem: resQ.remainingSteps, job: jQ.status, strataRestored: existsSync(strataUpQ), argvTail: argvQ.slice(-8) }))
  try { dummyChildQ.kill() } catch { /* ignore */ }
  rmSync(dirQ, { recursive: true, force: true })

  // 20d. 面板控制端点与内嵌脚本：POST /api/pause|resume 转发给引擎，GET 405，页面含暂停/恢复按钮且脚本语法有效
  delete process.env.LRC_NO_DASHBOARD
  const { startDashboard } = await import('../lib/dashboard.js')
  const dirD = mkdtempSync(join(tmpdir(), 'lrc-dashctl-'))
  const callsD = []
  const fakeD = {
    state: { leases: {}, waiters: [], sessions: {}, workflows: {}, jobs: {} },
    dataDir: dirD, registry: { capabilities: {} }, capabilityList: () => [], _sampleResources: async () => null,
    pauseJob: async (a) => { callsD.push(['pause', a.reason]); return { ok: true, status: 'paused', message: 'fake paused' } },
    resumePausedJob: async (a) => { callsD.push(['resume', a.reason]); return { ok: true, status: 'resumed', message: 'fake resumed' } },
  }
  const dashD = await startDashboard({ console_: fakeD, config: { dashboard: { port: 0, enabled: true, autoOpen: false, reuseExisting: false } }, dataDir: dirD, log: () => {}, version: '1.8.0-test' })
  const htmlD = await (await fetch(dashD.url)).text()
  const smD = htmlD.match(/<script>([\s\S]*?)<\/script>/)
  let syntaxD = true
  try { new Function(smD[1]) } catch { syntaxD = false }
  const postP = await (await fetch(dashD.url + 'api/pause', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'dash_test' }) })).json()
  const postR = await (await fetch(dashD.url + 'api/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()
  const getP = await fetch(dashD.url + 'api/pause', { method: 'GET' })
  check('面板控制：HTML 含暂停/恢复按钮与脚本（语法正确），POST /api/pause|resume 转发到引擎，GET 返回 405',
    /btn-pause/.test(htmlD) && /btn-resume/.test(htmlD) && /\/api\/pause/.test(htmlD) && /\/api\/resume/.test(htmlD) && /v-paused/.test(htmlD) && syntaxD &&
    postP.ok === true && postP.message === 'fake paused' && postR.ok === true && postR.message === 'fake resumed' && getP.status === 405 && callsD.length === 2 && callsD[0][1] === 'dash_test',
    JSON.stringify({ syntaxD, postP: postP.status, postR: postR.status, get: getP.status, calls: callsD }))
  await dashD.close()
  rmSync(dirD, { recursive: true, force: true })

  // 20e. 1.8.2：启动时已有 paused 任务 → auto 模式只静默起面板服务（不弹窗，可能在 dsh 里做别的事）；
  //      概览 verdict=paused、恢复按钮可达；只有会话真正使用插件（调用 lrc_* 工具）时才弹出浏览器。
  process.env.LRC_NO_DASHBOARD = '1'
  process.env.LRC_NO_BROWSER_OPEN = '1'
  const dirE = mkdtempSync(join(tmpdir(), 'lrc-pausedboot-'))
  const nowE = new Date().toISOString()
  writeFileSync(join(dirE, 'state.json'), JSON.stringify({
    leases: {}, waiters: [], sessions: {},
    workflows: { wfE: { id: 'wfE', goal: '暂停后重启恢复测试', status: 'paused', updatedAt: nowE, nextStepId: 's1', boundaries: [], gate: null, steps: [{ id: 's1', title: '训练', capability: 'lora_training', phase: 'main', status: 'paused', feasible: true, dependsOn: [] }] } },
    jobs: { jobE: { id: 'jobE', workflowId: 'wfE', stepId: 's1', capability: 'lora_training', status: 'paused', createdAt: nowE, pausedAt: nowE, progressTotal: 100, pause: { reason: 'test', queued: false, progress: { current: 40, total: 100 }, checkpoint: { kind: 'weights', path: 'C:/x/e-000004.safetensors', steps: 40 } } } },
  }), 'utf8')
  delete process.env.LRC_NO_DASHBOARD
  const rigE = makeCtx()
  apply(rigE.ctx, { dataDir: dirE, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 40, dashboard: { port: 0, enabled: 'auto' } }) // autoOpen 默认 true
  const dashE = await rigE.ctx.__lrc.dashboardReady
  await tick(700) // 超过 startDashboard 延迟开浏览器的 400/500ms，确认没有弹窗
  check('1.8.2 启动时已有 paused 任务：静默起面板服务但不弹浏览器（不打扰 dsh 里的其它工作）',
    Boolean(dashE?.url) && rigE.ctx.__lrc.dashboard === dashE && rigE.ctx.__lrc.browserOpens === 0,
    `${dashE?.url ?? 'null'} | opens=${rigE.ctx.__lrc.browserOpens}`)
  rigE.ctx.__lrc._saveState() // 模拟启动初始化/其它无关状态保存
  await tick(120)
  check('1.8.2 启动相关状态保存不会弹浏览器', rigE.ctx.__lrc.browserOpens === 0, `opens=${rigE.ctx.__lrc.browserOpens}`)
  const ovE = await collectOverview(rigE.ctx.__lrc, { version: '1.8.2-test' })
  check('1.8.2 paused 任务概览仍可恢复（verdict=paused/canResume）',
    ovE.verdict === 'paused' && ovE.controls?.canResume === true && ovE.controls?.pausedJobId === 'jobE',
    `${ovE.verdict} | canResume=${ovE.controls?.canResume}`)
  const odE = await rigE.tools.get('lrc_open_dashboard').execute({ open: true }, { agent: { id: 'sess-E' } })
  await tick(120)
  check('1.8.2 会话真正需要插件（lrc_open_dashboard）时才弹出界面，且复用已静默启动的面板服务',
    odE.data.ok === true && odE.data.port === dashE?.port && rigE.ctx.__lrc.browserOpens === 1,
    `opens=${rigE.ctx.__lrc.browserOpens} port=${odE.data.port} expect=${dashE?.port}`)
  await dashE?.close?.()
  rmSync(dirE, { recursive: true, force: true })

  // ---------- 21. 1.8.3：子智能体委托后父会话被“子智能体完成”通知触发新一轮（真实事故 10:03） ----------
  //    停本地模型前必须：① 等安静窗口 settleMs；② 所有在线 Agent 都 idle（不只委托会话）；
  //    任务结束唤醒优先回根会话（父会话），不是已结束/离线的子智能体。
  const dirS = mkdtempSync(join(tmpdir(), 'lrc-settle-'))
  const stopS = join(dirS, 'stop.txt'), runS = join(dirS, 'run.txt'), startS = join(dirS, 'start.txt')
  const rigS = makeCtx()
  const subS = makeAgent('sess-sub')
  subS.session = { header: { id: 'sess-sub', origin: 'subagent', delegationDepth: 1, parentSession: 'sess-parent' } }
  subS.status = 'idle'
  const parentS = makeAgent('sess-parent')
  parentS.session = { header: { id: 'sess-parent' } }
  parentS.status = 'idle'
  rigS.agents.set('sess-sub', subS)
  rigS.agents.set('sess-parent', parentS)
  const netS = { 1234: true } // local_llm 在线 → 委托时会被审计到并需要停让位/重启恢复
  const proberS = { exists: () => true, isDir: () => true, tcp: async (p) => Boolean(netS[String(p)]), http: async () => ({ ok: false, status: 0 }) }
  apply(rigS.ctx, {
    dataDir: dirS, dashboard: { enabled: false },
    declaredCapabilities: [
      { id: 'local_llm', stopCommand: mkEval(stopS, 'STOP\n'), startCommand: mkEval(startS, 'START\n') },
      { id: 'lora_training', appPath: dirS, runCommand: mkEval(runS, 'RUN\n'), runCwd: dirS, requiredFreeRamMb: 100, requiredFreeVramMb: 0 },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: proberS,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 2000, settleMs: 140, busyPollMs: 30, maxBusyWaitSec: 5, injectOnFinish: true, stopWaitSec: 0.1, readyTimeoutSec: 0.5, stopTimeoutSec: 10, startTimeoutSec: 10, runTimeoutSec: 10 },
  })
  await tick(100)
  const TS = rigS.tools
  const pS = await TS.get('lrc_plan_workflow').execute({ goal: '子智能体委托回归测试', steps: [{ title: 'smoke 任务', capability: 'lora_training', phase: 'smoke' }] }, { agent: subS })
  const dS = await TS.get('lrc_delegate').execute({ workflowId: pS.data.workflowId, stepId: 's1' }, { agent: subS })
  const jobS = dS.data.jobId
  check('1.8.3 子智能体委托：任务记录根会话（父会话）', rigS.ctx.__lrc.state.jobs[jobS]?.rootSessionId === 'sess-parent' && rigS.ctx.__lrc.state.jobs[jobS]?.parentSessionId === 'sess-parent',
    `root=${rigS.ctx.__lrc.state.jobs[jobS]?.rootSessionId} parent=${rigS.ctx.__lrc.state.jobs[jobS]?.parentSessionId}`)
  rigS.ctx.__lrc.notifyTurnEnd('sess-sub')
  await tick(40)
  check('1.8.3 turn/end 后安静窗口（settleMs）内不立即停模型',
    rigS.ctx.__lrc.state.jobs[jobS]?.status === 'queued' && !existsSync(stopS),
    `status=${rigS.ctx.__lrc.state.jobs[jobS]?.status} stop=${existsSync(stopS)}`)
  // 父会话收到“子智能体已完成”通知 → 触发新一轮模型请求
  parentS.status = 'running'
  rigS.ctx.fire('agent/status', { agent: parentS, status: 'running' })
  await tick(340) // 远超 settleMs(140ms) + 多个 busyPollMs(30ms)
  check('1.8.3 其它会话（父会话）running 时不停模型（job 仍 queued、未执行 stop）',
    rigS.ctx.__lrc.state.jobs[jobS]?.status === 'queued' && !existsSync(stopS),
    `status=${rigS.ctx.__lrc.state.jobs[jobS]?.status} stop=${existsSync(stopS)}`)
  parentS.status = 'idle'
  rigS.ctx.fire('agent/status', { agent: parentS, status: 'idle' })
  const finishedS = await waitFor(() => {
    const j = rigS.ctx.__lrc.state.jobs[jobS]
    return j && (j.status === 'succeeded' || j.status === 'failed')
  }, 8000, 50)
  const jS = rigS.ctx.__lrc.state.jobs[jobS] ?? {}
  check('1.8.3 所有 Agent 空闲且安静窗口结束后才停模型、执行并重启恢复',
    Boolean(finishedS) && jS.status === 'succeeded' && existsSync(stopS) && existsSync(runS) && existsSync(startS),
    `status=${jS.status} stop=${existsSync(stopS)} run=${existsSync(runS)} start=${existsSync(startS)}`)
  check('1.8.3 任务结束通知优先送达根会话（父会话，inject 非唤醒式），不投递给已结束的子智能体',
    jS.wakeOk === true && jS.wakeTarget === 'sess-parent' && parentS.injected.length > 0 && parentS.steered.length === 0 && subS.steered.length === 0,
    `wakeOk=${jS.wakeOk} target=${jS.wakeTarget} parentInjected=${parentS.injected.length} parentSteered=${parentS.steered.length} subSteered=${subS.steered.length}`)
  check('失败分类：输入/工作流参数校验错误（如模型文件名不在可用列表）归为 config 并给通用建议',
    (() => { const c = classifyFailure('HTTP 400 prompt_outputs_failed_validation value_not_in_list clip_name'); return c.kind === 'config' && /可用列表|工作流参数/.test(c.advice ?? '') })(), '')
  rmSync(dirS, { recursive: true, force: true })

  // ---------- 20e. 1.10.4：ai-toolkit（run.py + YAML 配置）检查点发现 + 原生续跑；恢复任务等会话空闲后再启动 ----------
  const dirA = mkdtempSync(join(tmpdir(), 'lrc-aitk-'))
  const runDirA = join(dirA, 'output', 'demo_v12'); mkdirSync(runDirA, { recursive: true })
  const cfgA = join(dirA, 'train.yaml')
  writeFileSync(cfgA, ['job: extension', 'config:', '  name: "demo_v12"', '  process:', '    - type: sd_trainer', '      training_folder: "output"', '      train:', '        steps: 500', '      save:', '        save_every: 200', '      sample:', '        sample_every: 200', ''].join(String.fromCharCode(10)), 'utf8')
  writeFileSync(join(dirA, 'run.py'), '', 'utf8')
  const ckA = join(runDirA, 'demo_v12_000000200.safetensors')
  writeFakeCkpt(ckA, { training_info: JSON.stringify({ step: 200, epoch: 4 }) })
  const cmdA = [process.execPath, join(dirA, 'run.py'), cfgA]
  const cfgParsedA = readAiToolkitConfig(cmdA, dirA)
  const ckFoundA = discoverCheckpoint({ command: cmdA, cwd: dirA, afterMs: 0, progress: { current: 250, total: 500 }, totalStepsHint: 500 })
  const planA = buildResumePlan({ command: cmdA, cwd: dirA, checkpoint: ckFoundA, totalSteps: 500 })
  check('1.10.4 ai-toolkit 配置解析 + 检查点发现（training_info.step=200）+ 原生续跑（命令不变/progressBase=0/resumedFrom=200）',
    cfgParsedA?.name === 'demo_v12' && cfgParsedA?.totalSteps === 500 && ckFoundA.kind === 'weights' && ckFoundA.steps === 200 && ckFoundA.totalSteps === 500 &&
    planA.strategy === 'native' && planA.progressBase === 0 && planA.resumedFrom === 200 && planA.remainingSteps === 300 && JSON.stringify(planA.command) === JSON.stringify(cmdA),
    JSON.stringify({ cfg: cfgParsedA && { name: cfgParsedA.name, total: cfgParsedA.totalSteps }, ck: ckFoundA.kind + ':' + ckFoundA.steps, plan: planA.strategy + ':' + planA.progressBase + '/' + planA.resumedFrom }))
  rmSync(dirA, { recursive: true, force: true })

  // 恢复任务不在调用回合立刻启动：等本轮结束/所有 Agent 空闲 + 安静窗口（避免停本地模型让同一轮 ECONNREFUSED）
  const dirRS = mkdtempSync(join(tmpdir(), 'lrc-resume-defer-'))
  const runMarkRS = join(dirRS, 'run.txt')
  const rigRS = makeCtx()
  const agentRS = makeAgent('sess-RS'); agentRS.status = 'running'; rigRS.agents.set('sess-RS', agentRS)
  apply(rigRS.ctx, {
    dataDir: dirRS, dashboard: { enabled: false },
    declaredCapabilities: [{ id: 'job_runner_rs', appPath: dirRS, runCommand: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(runMarkRS)}, '1')`], requiredFreeRamMb: 0 }],
    autoProbe: true, probeTimeoutMs: 40, __prober: OFFLINE_PROBER,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 60000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 20, settleMs: 80, busyPollMs: 20, maxBusyWaitSec: 5, stopWaitSec: 0.1, stopTimeoutSec: 5, startTimeoutSec: 5, runTimeoutSec: 5 },
  })
  await tick(100)
  const cRS = rigRS.ctx.__lrc; const nowRS = new Date().toISOString()
  cRS.state.workflows['wf-rs'] = { id: 'wf-rs', goal: '恢复延迟测试', sessionId: 'sess-RS', dynamic: true, status: 'paused', updatedAt: nowRS, nextStepId: 's1', boundaries: [], gate: { required: false, status: 'not_required', done: 0, total: 0 }, steps: [{ id: 's1', title: '任务', capability: 'job_runner_rs', phase: 'main', status: 'paused', feasible: true, dependsOn: [] }] }
  cRS.state.jobs['job-rs'] = { id: 'job-rs', workflowId: 'wf-rs', stepId: 's1', capability: 'job_runner_rs', sessionId: 'sess-RS', status: 'paused', createdAt: nowRS, pausedAt: nowRS, command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(runMarkRS)}, '1')`], env: {}, cwd: dirRS, pause: { reason: 'test', queued: false, progress: { current: 1, total: 10 }, checkpoint: { kind: 'none' } } }
  cRS._saveState()
  rigRS.ctx.fire('agent/status', { agent: agentRS, status: 'running' })
  const resRS = await rigRS.tools.get('lrc_resume_task').execute({ jobId: 'job-rs' }, { agent: agentRS })
  await tick(280)
  const deferredOk = resRS.data?.status === 'resumed' && cRS.state.jobs['job-rs']?.status === 'queued' && !existsSync(runMarkRS)
  agentRS.status = 'idle'
  rigRS.ctx.fire('agent/status', { agent: agentRS, status: 'idle' })
  const doneRS = await waitFor(() => cRS.state.jobs['job-rs']?.status === 'succeeded', 5000, 40)
  check('1.10.4 lrc_resume_task 在会话 Agent 仍 running 时不立刻启动任务（保持 queued、未执行命令），idle 后才开始并成功',
    deferredOk && Boolean(doneRS) && existsSync(runMarkRS),
    `resumed=${resRS.data?.status} deferred=${deferredOk} final=${cRS.state.jobs['job-rs']?.status}`)
  rmSync(dirRS, { recursive: true, force: true })

  // ---------- 21b. 1.9.2：历史 paused 不盖过最新任务 + 步骤 job 已成功但未标 done 的提示 ----------
  const now212 = new Date().toISOString()
  const old212 = new Date(Date.now() - 3600 * 1000).toISOString()
  const ovDoneStuck = await collectOverview({
    state: {
      leases: {}, waiters: [], sessions: {},
      workflows: {
        wfOld: { id: 'wfOld', goal: '旧暂停工作流', status: 'paused', updatedAt: old212, nextStepId: 's1', steps: [{ id: 's1', title: '旧步骤', capability: 'cap_x', phase: 'main', status: 'paused', feasible: true }] },
        wfNew: { id: 'wfNew', goal: '最新工作流', status: 'ready', updatedAt: now212, nextStepId: 's2', steps: [{ id: 's2', title: '新步骤', capability: 'cap_x', phase: 'main', status: 'running', feasible: true }] },
      },
      jobs: {
        jOld: { id: 'jOld', workflowId: 'wfOld', stepId: 's1', capability: 'cap_x', status: 'paused', createdAt: old212, pausedAt: old212 },
        jNew: { id: 'jNew', workflowId: 'wfNew', stepId: 's2', capability: 'cap_x', status: 'succeeded', exitCode: 0, createdAt: now212, finishedAt: now212 },
      },
    },
    registry: { capabilities: {} }, capabilityList: () => [], _orphanRunningSteps: () => ['s2'],
  }, { version: '1.10.3-test' })
  check('1.9.2 历史 paused 工作流不盖过最新任务；最新步骤 job 已 succeeded 仍 running → waiting 并提示标记 done',
    ovDoneStuck.verdict === 'waiting' && ovDoneStuck.activeWorkflowId === 'wfNew' && ovDoneStuck.controls?.pausedJobId === null && /已成功结束/.test(ovDoneStuck.headline),
    `${ovDoneStuck.verdict} | active=${ovDoneStuck.activeWorkflowId} | pausedJob=${ovDoneStuck.controls?.pausedJobId} | ${String(ovDoneStuck.headline).slice(0, 60)}`)

  // ---------- 22. 1.9.1：startCommand 启动守护进程后持有 stdio 管道不卡死 + 重启失败自动重试 ----------
  const dirG = mkdtempSync(join(tmpdir(), 'lrc-spawngrace-'))
  const rigG = makeCtx()
  apply(rigG.ctx, { dataDir: dirG, declaredCapabilities: [], autoProbe: false, probeTimeoutMs: 40, dashboard: { enabled: false } })
  // 模拟 startCommand 启动后台守护进程后主脚本退出、但孙进程仍持有 stdout/stderr 管道（Windows cmd `start /b`）
  const bgBat = join(dirG, 'bg-holder.cmd')
  writeFileSync(bgBat, `@echo off\r\nstart /b "" "${process.execPath}" -e "setTimeout(function(){},2500)"\r\n`, 'utf8')
  const tg0 = Date.now()
  const rG = await rigG.ctx.__lrc._spawnStage(['cmd.exe', '/c', bgBat], { timeoutSec: 10, logFile: join(dirG, 'grandchild.log') })
  const elapsedG = Date.now() - tg0
  check('1.9.1 主进程退出后不因后台孙进程持有 stdio 管道而卡住（600ms 收尾退出）',
    rG.code === 0 && elapsedG >= 400 && elapsedG < 2000 && rG.stdioHeldByChild === true,
    `code=${rG.code} elapsed=${elapsedG}ms stdioHeld=${Boolean(rG.stdioHeldByChild)}`)
  const tT0 = Date.now()
  const rT = await rigG.ctx.__lrc._spawnStage([process.execPath, '-e', 'setInterval(function(){}, 1000)'], { timeoutSec: 0.4, logFile: join(dirG, 'timeout.log') })
  check('1.9.3 超时强杀保留 timedOut=true 与明确超时错误（不再把被杀 exit code 当普通失败）',
    rT.timedOut === true && /超时/.test(rT.error ?? '') && (Date.now() - tT0) < 4000,
    `timedOut=${rT.timedOut} code=${rT.code} err=${String(rT.error ?? '').slice(0, 40)} elapsed=${Date.now() - tT0}`)
  rmSync(dirG, { recursive: true, force: true })

  const dirR2 = mkdtempSync(join(tmpdir(), 'lrc-restart-retry-'))
  const stopR2 = join(dirR2, 'stop.flag')
  const upR2 = join(dirR2, 'up.flag')
  const failR2 = join(dirR2, 'fail.flag')
  const proberR2 = {
    exists: () => true, isDir: () => true,
    tcp: async (p) => (Number(p) === 7777 ? (!existsSync(stopR2) || existsSync(upR2)) : false),
    http: async () => ({ ok: false, status: 0 }),
  }
  const startScriptR2 = "const fs=require('fs'); if(!fs.existsSync(process.argv[1])){fs.writeFileSync(process.argv[1],'1'); process.exit(1)} fs.writeFileSync(process.argv[2],'1'); process.exit(0)"
  const rigR2 = makeCtx()
  apply(rigR2.ctx, {
    dataDir: dirR2, dashboard: { enabled: false },
    declaredCapabilities: [
      { id: 'svc_local', kind: 'llm', paths: [dirR2], ports: [7777], freedRamMb: 1000,
        stopCommand: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'1')", stopR2],
        startCommand: [process.execPath, '-e', startScriptR2, failR2, upR2] },
      { id: 'job_runner', appPath: dirR2, runCommand: [process.execPath, '-e', 'process.exit(0)'], requiredFreeRamMb: 0 },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: proberR2,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 30, settleMs: 0, stopWaitSec: 0.1, startTimeoutSec: 5, readyTimeoutSec: 0.25, restoreRetries: 1, restoreRetryDelaySec: 0.5, stopTimeoutSec: 10, runTimeoutSec: 10 },
  })
  await tick(100)
  const TR2 = rigR2.tools
  const pR2 = await TR2.get('lrc_plan_workflow').execute({ goal: '重启重试测试', steps: [{ title: '执行', capability: 'job_runner', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-R2' } })
  const dR2 = await TR2.get('lrc_delegate').execute({ workflowId: pR2.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-R2' } })
  const jR2id = dR2.data.jobId
  rigR2.ctx.__lrc.notifyTurnEnd('sess-R2')
  const doneR2 = await waitFor(() => { const j = rigR2.ctx.__lrc.state.jobs[jR2id]; return j && (j.status === 'succeeded' || j.status === 'failed') }, 9000, 60)
  const jR2 = rigR2.ctx.__lrc.state.jobs[jR2id] ?? {}
  check('1.9.1 重启首次失败（exit 1 未就绪）自动重试并最终就绪，job 成功',
    Boolean(doneR2) && jR2.status === 'succeeded' && (jR2.restarts ?? []).length === 2 && jR2.restarts[0].healthy === false && jR2.restarts[1].healthy === true &&
    (jR2.warnings ?? []).some((x) => /第 1 次重启未就绪.*重试/.test(x)) && !(jR2.warnings ?? []).some((x) => /已尝试 2 次/.test(x)),
    `status=${jR2.status} restarts=${JSON.stringify((jR2.restarts ?? []).map((r) => [r.code, r.healthy, r.attempt]))} warns=${JSON.stringify(jR2.warnings)}`)
  rmSync(dirR2, { recursive: true, force: true })

  // ---------- 22a. 1.10.6：被停能力（如承载会话的本地模型）重启后仍未就绪 → 成功通知降级为 inject，不 steer（避免必定的 ECONNREFUSED） ----------
  const dirSD = mkdtempSync(join(tmpdir(), 'lrc-still-down-'))
  const stopSD = join(dirSD, 'stop.flag')
  const proberSD = {
    exists: () => true, isDir: () => true,
    tcp: async (p) => (Number(p) === 7777 ? !existsSync(stopSD) : false),
    http: async () => ({ ok: false, status: 0 }),
  }
  const rigSD = makeCtx(); const agentSD = makeAgent('sess-SD'); rigSD.agents.set('sess-SD', agentSD)
  apply(rigSD.ctx, {
    dataDir: dirSD, dashboard: { enabled: false },
    declaredCapabilities: [
      { id: 'svc_local', kind: 'llm', paths: [dirSD], ports: [7777], freedRamMb: 1000,
        stopCommand: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'1')", stopSD],
        startCommand: [process.execPath, '-e', 'process.exit(1)'] },
      { id: 'job_runner', appPath: dirSD, runCommand: [process.execPath, '-e', 'process.exit(0)'], requiredFreeRamMb: 0 },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: proberSD,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 30, settleMs: 0, stopWaitSec: 0.1, startTimeoutSec: 5, readyTimeoutSec: 0.2, restoreRetries: 0, stopTimeoutSec: 10, runTimeoutSec: 10 },
  })
  await tick(120)
  const TSD = rigSD.tools
  const pSD = await TSD.get('lrc_plan_workflow').execute({ goal: '未就绪降级测试', steps: [{ title: '执行', capability: 'job_runner', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-SD' } })
  const dSD = await TSD.get('lrc_delegate').execute({ workflowId: pSD.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-SD' } })
  rigSD.ctx.__lrc.notifyTurnEnd('sess-SD')
  const doneSD = await waitFor(() => { const j = rigSD.ctx.__lrc.state.jobs[dSD.data.jobId]; return j && (j.status === 'succeeded' || j.status === 'failed') }, 9000, 60)
  const jSD = rigSD.ctx.__lrc.state.jobs[dSD.data.jobId] ?? {}
  check('1.10.6 被停能力重启后未就绪：成功通知降级 inject（不 steer，避免 ECONNREFUSED）',
    Boolean(doneSD) && jSD.status === 'succeeded' && jSD.wakeMode === 'inject' && jSD.wakeOk === true &&
    agentSD.steered.length === 0 && agentSD.injected.length === 1 &&
    (jSD.warnings ?? []).some((x) => /未就绪.*非唤醒式注入/.test(x)),
    `status=${jSD.status} mode=${jSD.wakeMode} ok=${jSD.wakeOk} steered=${agentSD.steered.length} injected=${agentSD.injected.length} warns=${JSON.stringify(jSD.warnings)}`)
  rmSync(dirSD, { recursive: true, force: true })

  // ---------- 22a2. 1.10.9：恢复被停能力（本地模型）前先释放本任务的步骤能力（常驻服务），避免恢复后两者抢显存/内存 ----------
  const dirRL = mkdtempSync(join(tmpdir(), 'lrc-release-step-'))
  const upLocalRL = join(dirRL, 'local.up')
  const stepUpRL = join(dirRL, 'step.up')
  const stepStopRL = join(dirRL, 'step.stopped')
  writeFileSync(upLocalRL, '1') // 初始：local_llm 在运行 → 任务开始时应被停让位、结束后恢复
  const proberRL = {
    exists: () => true, isDir: () => true,
    tcp: async (p) => {
      const n = Number(p)
      if (n === 7777) return existsSync(upLocalRL)
      if (n === 7788) return existsSync(stepUpRL) && !existsSync(stepStopRL)
      return false
    },
    http: async () => ({ ok: false, status: 0 }),
  }
  const rigRL = makeCtx(); const agentRL = makeAgent('sess-RL'); rigRL.agents.set('sess-RL', agentRL)
  apply(rigRL.ctx, {
    dataDir: dirRL, dashboard: { enabled: false },
    declaredCapabilities: [
      { id: 'svc_local', kind: 'llm', paths: [dirRL], ports: [7777], freedRamMb: 1000,
        stopCommand: [process.execPath, '-e', "require('fs').unlinkSync(process.argv[1])", upLocalRL],
        startCommand: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'1')", upLocalRL] },
      { id: 'svc_step', paths: [dirRL], ports: [7788],
        runCommand: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'1')", stepUpRL],
        stopCommand: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'1')", stepStopRL] },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: proberRL,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 50000, gpuFreeMb: 12000 }),
    delegate: { fallbackMs: 30, settleMs: 0, stopWaitSec: 0.1, startTimeoutSec: 5, readyTimeoutSec: 0.25, restoreRetries: 0, stopTimeoutSec: 5, runTimeoutSec: 10 },
  })
  await tick(120)
  const TRL = rigRL.tools
  const pRL = await TRL.get('lrc_plan_workflow').execute({ goal: '释放步骤能力测试', steps: [{ title: '出图', capability: 'svc_step', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-RL' } })
  const dRL = await TRL.get('lrc_delegate').execute({ workflowId: pRL.data.workflowId, stepId: 's1' }, { agent: { id: 'sess-RL' } })
  rigRL.ctx.__lrc.notifyTurnEnd('sess-RL')
  const doneRL = await waitFor(() => { const j = rigRL.ctx.__lrc.state.jobs[dRL.data.jobId]; return j && (j.status === 'succeeded' || j.status === 'failed') }, 9000, 60)
  const jRL = rigRL.ctx.__lrc.state.jobs[dRL.data.jobId] ?? {}
  check('1.10.9 恢复被停能力前先释放步骤能力（stopCommand）：避免恢复后的本地模型与常驻服务抢显存/内存',
    Boolean(doneRL) && jRL.status === 'succeeded' && existsSync(stepStopRL) && existsSync(upLocalRL) &&
    (jRL.released ?? []).some((r) => r.capability === 'svc_step' && r.ok === true) &&
    (jRL.restarts ?? []).some((r) => r.capability === 'svc_local' && r.healthy === true),
    `status=${jRL.status} released=${JSON.stringify(jRL.released)} restarts=${JSON.stringify((jRL.restarts ?? []).map((r) => [r.capability, r.healthy]))}`)
  rmSync(dirRL, { recursive: true, force: true })

  // ---------- 22b. 1.10.3：成功结束默认自动唤醒（继续已授权流程）；失败结束默认静默（不唤醒/不注入，防自动重试）；injectOnFinish/wakeOnFinish 可覆盖 ----------
  const mkNotifyRig = (suffix, { extraDelegate = {}, runCode = 'process.exit(0)' } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), `lrc-notify-${suffix}-`))
    const rig = makeCtx()
    const agent = makeAgent(`sess-${suffix}`); rig.agents.set(`sess-${suffix}`, agent)
    apply(rig.ctx, {
      dataDir: dir, dashboard: { enabled: false },
      declaredCapabilities: [{ id: 'job_w', appPath: dir, runCommand: [process.execPath, '-e', runCode] }],
      autoProbe: true, probeTimeoutMs: 40, __prober: OFFLINE_PROBER,
      __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 60000, gpuFreeMb: 12000 }),
      delegate: { fallbackMs: 20, settleMs: 0, stopWaitSec: 0.1, stopTimeoutSec: 5, startTimeoutSec: 5, runTimeoutSec: 5, ...extraDelegate },
    })
    return { dir, rig, agent, sid: `sess-${suffix}` }
  }
  const runNotify = async ({ rig, sid }) => {
    await tick(100)
    const p = await rig.tools.get('lrc_plan_workflow').execute({ goal: '通知测试', steps: [{ title: '冒烟', capability: 'job_w', phase: 'smoke' }], skipSmoke: true }, { agent: { id: sid } })
    const d = await rig.tools.get('lrc_delegate').execute({ workflowId: p.data.workflowId, stepId: 's1' }, { agent: { id: sid } })
    rig.ctx.__lrc.notifyTurnEnd(sid)
    const done = await waitFor(() => { const j = rig.ctx.__lrc.state.jobs[d.data.jobId]; return j && (j.status === 'succeeded' || j.status === 'failed') }, 6000, 40)
    return { done: Boolean(done), job: rig.ctx.__lrc.state.jobs[d.data.jobId] ?? {} }
  }

  // 默认：成功 → steer 唤醒（以便继续已授权流程）
  const rW = mkNotifyRig('W')
  const outW = await runNotify(rW)
  const noteW = rW.agent.steered.at(-1)?.content?.[0]?.text ?? ''
  check('1.10.3 默认：成功结束自动唤醒会话（steer）且通知含“已授权才继续/未授权只汇报等待”',
    outW.done && outW.job.status === 'succeeded' && outW.job.wakeMode === 'wake' && outW.job.wakeOk === true &&
    rW.agent.steered.length === 1 && rW.agent.injected.length === 0 &&
    /委托任务已结束/.test(noteW) && /不是用户指令/.test(noteW) && /已明确要求自动推进/.test(noteW),
    `mode=${outW.job.wakeMode} ok=${outW.job.wakeOk} steered=${rW.agent.steered.length} injected=${rW.agent.injected.length}`)
  rmSync(rW.dir, { recursive: true, force: true })

  // 1.10.8：默认失败也唤醒会话（steer），文案要求先诊断根因、最多重试一次、否则汇报等待；步骤自动标 failed
  const rWF = mkNotifyRig('WF', { runCode: 'process.exit(3)' })
  const outWF = await runNotify(rWF)
  const noteWF = rWF.agent.steered.at(-1)?.content?.[0]?.text ?? ''
  check('1.10.8 默认：失败结束也唤醒会话（steer），步骤自动标 failed，文案要求诊断/最多重试一次/否则汇报等待',
    outWF.done && outWF.job.status === 'failed' && outWF.job.wakeMode === 'wake' && outWF.job.wakeOk === true &&
    rWF.agent.steered.length === 1 && rWF.agent.injected.length === 0 &&
    /委托任务已结束/.test(noteWF) && /任务失败/.test(noteWF) && /重试一次/.test(noteWF) && /不要反复自动重试/.test(noteWF) &&
    rWF.rig.ctx.__lrc.state.workflows[outWF.job.workflowId]?.steps?.[0]?.status === 'failed',
    `mode=${outWF.job.wakeMode} ok=${outWF.job.wakeOk} steered=${rWF.agent.steered.length} injected=${rWF.agent.injected.length}`)
  rmSync(rWF.dir, { recursive: true, force: true })

  // 显式 wakeOnFinish:'success' → 只成功唤醒，失败仍静默（保留 1.10.3 的旧默认行为可选）
  const rWS = mkNotifyRig('WS', { runCode: 'process.exit(3)', extraDelegate: { wakeOnFinish: 'success' } })
  const outWS = await runNotify(rWS)
  check('1.10.8 显式 wakeOnFinish:"success"：失败结束静默（不 steer 不 inject）',
    outWS.done && outWS.job.status === 'failed' && outWS.job.wakeMode === 'silent' && rWS.agent.steered.length === 0 && rWS.agent.injected.length === 0,
    `mode=${outWS.job.wakeMode} steered=${rWS.agent.steered.length} injected=${rWS.agent.injected.length}`)
  rmSync(rWS.dir, { recursive: true, force: true })

  // 成功但显式 wakeOnFinish:false → 静默；显式 injectOnFinish:true → 只 inject 不 steer
  const rW0 = mkNotifyRig('W0', { extraDelegate: { wakeOnFinish: false } })
  const outW0 = await runNotify(rW0)
  check('1.10.3 显式 wakeOnFinish:false 时成功结束也静默（不 steer 不 inject）',
    outW0.done && outW0.job.wakeMode === 'silent' && rW0.agent.steered.length === 0 && rW0.agent.injected.length === 0,
    `mode=${outW0.job.wakeMode} steered=${rW0.agent.steered.length} injected=${rW0.agent.injected.length}`)
  rmSync(rW0.dir, { recursive: true, force: true })

  const rW1 = mkNotifyRig('W1', { extraDelegate: { injectOnFinish: true } })
  const outW1 = await runNotify(rW1)
  const noteW1 = rW1.agent.injected.at(-1)?.content?.[0]?.text ?? ''
  check('1.10.3 显式 injectOnFinish:true 成功结束只 inject 通知（不 steer）',
    outW1.done && outW1.job.wakeMode === 'inject' && outW1.job.wakeOk === true && rW1.agent.steered.length === 0 && /委托任务已结束/.test(noteW1),
    `mode=${outW1.job.wakeMode} steered=${rW1.agent.steered.length} injected=${rW1.agent.injected.length}`)
  rmSync(rW1.dir, { recursive: true, force: true })

  // ---------- 23. 1.10.0：会话隔离——每个会话的编排/任务互相独立，不能跨会话查看/修改/委托/释放/暂停/恢复 ----------
  const dirIso = mkdtempSync(join(tmpdir(), 'lrc-isolation-'))
  const isoProber = {
    exists: () => true, isDir: () => true,
    tcp: async () => false, http: async () => ({ ok: false, status: 0 }),
  }
  const rigIso = makeCtx()
  apply(rigIso.ctx, {
    dataDir: dirIso, dashboard: { enabled: false },
    declaredCapabilities: [
      { id: 'cap_iso', appPath: dirIso, runCommand: [process.execPath, '-e', 'process.exit(0)'], group: 'gpu' },
    ],
    autoProbe: true, probeTimeoutMs: 40, __prober: isoProber,
    __resourcesProvider: async () => ({ totalRamMb: 65536, freeRamMb: 60000, gpuFreeMb: 12000 }),
  })
  await tick(120)
  const TI = rigIso.tools; const cI = rigIso.ctx.__lrc
  const pA = await TI.get('lrc_plan_workflow').execute({ goal: '会话 A 的独立任务', steps: [{ title: 'A 步骤', capability: 'cap_iso', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-iso-A' } })
  const pB = await TI.get('lrc_plan_workflow').execute({ goal: '会话 B 的独立任务', steps: [{ title: 'B 步骤', capability: 'cap_iso', phase: 'smoke' }], skipSmoke: true }, { agent: { id: 'sess-iso-B' } })
  const wfIA = pA.data.workflowId; const wfIB = pB.data.workflowId
  check('1.10.0 工作流按会话 id 绑定（各自 rootSessionId 独立）',
    cI.state.workflows[wfIA]?.sessionId === 'sess-iso-A' && cI.state.workflows[wfIA]?.rootSessionId === 'sess-iso-A' &&
    cI.state.workflows[wfIB]?.sessionId === 'sess-iso-B' && cI.state.workflows[wfIB]?.rootSessionId === 'sess-iso-B' && wfIA !== wfIB,
    `A=${cI.state.workflows[wfIA]?.sessionId} B=${cI.state.workflows[wfIB]?.sessionId}`)
  const stB = await TI.get('lrc_status').execute({}, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 lrc_status 只显示本会话工作流/任务（看不到其它会话的编排与目标）',
    stB.text.includes(wfIB) && !stB.text.includes(wfIA) && !/会话 A 的独立任务/.test(stB.text) && /会话 B 的独立任务/.test(stB.text) &&
    (stB.data.workflows ?? []).every((w) => w.id !== wfIA) && (stB.data.workflows ?? []).some((w) => w.id === wfIB) && stB.data.scoped === true,
    `hasA=${stB.text.includes(wfIA)} hasB=${stB.text.includes(wfIB)} wfs=${JSON.stringify((stB.data.workflows ?? []).map((w) => w.id))}`)
  const bUpdA = await TI.get('lrc_update_workflow').execute({ workflowId: wfIA, stepId: 's1', status: 'done' }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 会话 B 修改会话 A 的工作流 → wrong_session 被拒，A 的步骤未被改动',
    bUpdA.data?.status === 'wrong_session' && /不属于当前会话/.test(bUpdA.text) && cI.state.workflows[wfIA].steps[0].status === 'pending',
    `${bUpdA.data?.status} | ${String(bUpdA.text).slice(0, 60)}`)
  const bDelA = await TI.get('lrc_delegate').execute({ workflowId: wfIA }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 会话 B 委托会话 A 的工作流 → wrong_session 被拒，不创建任务',
    bDelA.data?.status === 'wrong_session' && /不属于当前会话/.test(bDelA.text) && !Object.values(cI.state.jobs ?? {}).some((j) => j.workflowId === wfIA),
    `${bDelA.data?.status} | ${String(bDelA.text).slice(0, 70)}`)
  const bAcqA = await TI.get('lrc_acquire').execute({ capability: 'cap_iso', workflowId: wfIA, stepId: 's1' }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 会话 B 用 A 的 workflowId 申请资源 → wrong_session', bAcqA.data?.status === 'wrong_session' && !cI.state.leases.gpu, bAcqA.data?.status ?? '')
  const bDelB = await TI.get('lrc_delegate').execute({ workflowId: wfIB }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 会话 B 委托自己的工作流正常接受', bDelB.data?.status === 'accepted' && Boolean(bDelB.data?.jobId), bDelB.data?.status ?? '')
  // 结束 B 的测试任务，避免其 queued 干扰后续暂停/恢复用例
  if (bDelB.data?.jobId && cI.state.jobs[bDelB.data.jobId]) {
    cI._cancelAfterTurn('sess-iso-B')
    cI.state.jobs[bDelB.data.jobId].status = 'succeeded'
    cI.state.workflows[wfIB].steps[0].status = 'done'
    cI._saveState()
  }
  // 资源租约：B 不能释放 A 持有的租约
  const aAcq = await TI.get('lrc_acquire').execute({ capability: 'cap_iso', workflowId: wfIA, stepId: 's1' }, { agent: { id: 'sess-iso-A' } })
  const bRel = await TI.get('lrc_release').execute({ capability: 'cap_iso' }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 租约全局互斥且只能释放本会话的：B 释放 A 持有 → no_lease，A 租约保留',
    aAcq.data?.status === 'granted' && bRel.data?.status === 'no_lease' && /其它会话占用/.test(bRel.text) && cI.state.leases.gpu?.sessionId === 'sess-iso-A',
    `acq=${aAcq.data?.status} relB=${bRel.data?.status} holder=${cI.state.leases.gpu?.sessionId}`)
  await TI.get('lrc_release').execute({ capability: 'cap_iso' }, { agent: { id: 'sess-iso-A' } })
  // 暂停/恢复只作用于本会话的任务：A 的暂停任务对 B 不可见、不能恢复/暂停
  const nowIsoIso = new Date().toISOString()
  cI.state.workflows[wfIA].status = 'paused'; cI.state.workflows[wfIA].steps[0].status = 'paused'
  cI.state.jobs['job-iso-paused-A'] = { id: 'job-iso-paused-A', workflowId: wfIA, stepId: 's1', capability: 'cap_iso', sessionId: 'sess-iso-A', rootSessionId: 'sess-iso-A', status: 'paused', createdAt: nowIsoIso, pausedAt: nowIsoIso, command: [process.execPath, '-e', 'process.exit(0)'], env: {}, cwd: dirIso, pause: { reason: 'test', queued: false, progress: { current: 1, total: 10 }, checkpoint: { kind: 'none' } } }
  cI._saveState()
  const bResumeNoArg = await TI.get('lrc_resume_task').execute({}, { agent: { id: 'sess-iso-B' } })
  const bResumeA = await TI.get('lrc_resume_task').execute({ jobId: 'job-iso-paused-A' }, { agent: { id: 'sess-iso-B' } })
  const bPauseA = await TI.get('lrc_pause_task').execute({ jobId: 'job-iso-paused-A' }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 会话 B 无参数 lrc_resume_task 不会碰 A 的暂停任务；显式 A 的 jobId → wrong_session',
    bResumeNoArg.data?.status === 'no_paused_job' && bResumeA.data?.status === 'wrong_session' && bPauseA.data?.status === 'wrong_session' && cI.state.jobs['job-iso-paused-A']?.status === 'paused',
    `noArg=${bResumeNoArg.data?.status} explicit=${bResumeA.data?.status} pause=${bPauseA.data?.status} job=${cI.state.jobs['job-iso-paused-A']?.status}`)
  // 子智能体与根会话共享编排作用域（同一用户任务），但其它会话仍然隔离
  const subIso = makeAgent('sess-iso-sub')
  subIso.session = { header: { id: 'sess-iso-sub', origin: 'subagent', delegationDepth: 1, parentSession: 'sess-iso-P' } }
  rigIso.agents.set('sess-iso-sub', subIso)
  rigIso.ctx.fire('agent/created', { agent: subIso, source: 'startup' })
  await tick(40)
  const pSub = await TI.get('lrc_plan_workflow').execute({ goal: '子智能体任务', steps: [{ title: '子步骤', capability: 'cap_iso', phase: 'smoke' }], skipSmoke: true }, { agent: subIso })
  const wfSub = pSub.data.workflowId
  const parentUpd = await TI.get('lrc_update_workflow').execute({ workflowId: wfSub, stepId: 's1', status: 'done', note: '父会话代确认' }, { agent: { id: 'sess-iso-P' } })
  const otherUpd = await TI.get('lrc_update_workflow').execute({ workflowId: wfSub, stepId: 's1', status: 'pending' }, { agent: { id: 'sess-iso-B' } })
  check('1.10.0 子智能体与其根会话同属一个任务作用域（根会话可更新），其它会话仍 wrong_session',
    cI.state.workflows[wfSub]?.rootSessionId === 'sess-iso-P' && cI.state.workflows[wfSub]?.steps?.[0]?.status === 'done' && otherUpd.data?.status === 'wrong_session',
    `root=${cI.state.workflows[wfSub]?.rootSessionId} parentWf=${parentUpd.data?.status} step=${cI.state.workflows[wfSub]?.steps?.[0]?.status} other=${otherUpd.data?.status}`)
  rmSync(dirIso, { recursive: true, force: true })
  process.env.LRC_NO_DASHBOARD = '1'
  rmSync(dir6, { recursive: true, force: true })
} finally {
  rmSync(dataDir, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) {
  for (const f of failed) console.log(`  FAILED: ${f.name} — ${f.detail}`)
  process.exitCode = 1
}

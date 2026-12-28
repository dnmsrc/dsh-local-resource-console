/** 自测：mock 宿主 ctx，验证声明/探测/登记 → 工作流与边界 → 互斥租约 → 挂起与自动唤醒 → 动态调整。 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { apply } from '../lib/index.js'
import { classifyFailure, extractFailureCause } from '../lib/workflow.js'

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
  check('注册 11 个 lrc 工具', tools.size === 11, [...tools.keys()].join(','))
  const requiredTools = ['lrc_declare_capabilities', 'lrc_status', 'lrc_open_dashboard', 'lrc_plan_workflow', 'lrc_acquire', 'lrc_validate_commands', 'lrc_delegate', 'lrc_release', 'lrc_update_workflow', 'lrc_suspend_session', 'lrc_resume_session']
  check('工具名齐全', requiredTools.every((n) => tools.has(n)), requiredTools.filter((n) => !tools.has(n)).join(','))
  check('注册了系统提示节', sections.length === 1 && sections[0].name === 'local-resource-console:policy', sections[0]?.name ?? 'none')
  check('注册了 agent/created 钩子', (handlers.get('agent/created')?.length ?? 0) === 1)
  const policy0 = sections[0].text()
  check('系统提示说明必须走调度台', /lrc_plan_workflow/.test(policy0) && /禁止自行启动/.test(policy0))

  // ---------- 2. 声明 + 探测 + 登记 ----------
  const decl = tools.get('lrc_declare_capabilities')
  const r1 = await decl.execute({ capabilities: ['comfyui', { id: 'local_llm', appPath: fakeApp }, { id: 'lora_training', appPath: join(dataDir, 'no-such-lora-dir') }] }, { agent: { id: 'sess-A' } })
  check('声明返回已登记', r1.data.capabilities.every((c) => c.ok !== false), r1.text.split('\n')[1]?.trim())
  const regFile = join(dataDir, 'registry.json')
  check('registry.json 已落盘', existsSync(regFile))
  const reg = JSON.parse(readFileSync(regFile, 'utf8'))
  check('登记记录包含应用位置', reg.capabilities.comfyui?.appPath && reg.capabilities.local_llm?.appPath === fakeApp, `comfyui=${reg.capabilities.comfyui?.appPath}`)
  check('探测标记 found=true（路径存在）', reg.capabilities.comfyui?.probe?.found === true, JSON.stringify(reg.capabilities.comfyui?.probe?.evidence?.slice(0, 2)))
  check('lora_training 已登记', Boolean(reg.capabilities.lora_training?.declared))

  // ---------- 3. 工作流生成与边界 ----------
  const plan = tools.get('lrc_plan_workflow')
  const r2 = await plan.execute({ goal: '用本地模型想一个主题，再用 ComfyUI 出图' }, { agent: { id: 'sess-A' } })
  const wfId = r2.data.workflowId
  check('主题→出图 生成 2 步可执行工作流', r2.data.feasible === true && r2.data.nextStepId === 's1', `wf=${wfId} next=${r2.data.nextStepId}`)
  check('工作流文本含步骤与边界说明', /s1 \[local_llm\]/.test(r2.text) && /s2 \[comfyui\]/.test(r2.text))

  const r2b = await plan.execute({ goal: '完整流程：本地模型规划、ComfyUI 出图并验收' }, { agent: { id: 'sess-A' } })
  check('组合流程识别 3 步（plan/run/review）', r2b.data.workflowId && /\[local_llm\].*\[comfyui\].*\[local_llm\]/s.test(r2b.text), r2b.data.workflowId)

  // 目标提到 LoRA 训练：lora_training 未找到应用 → 边界
  const r3 = await plan.execute({ goal: '训练一个 LoRA 并验收' }, { agent: { id: 'sess-A' } })
  check('LoRA 训练流程生成并标边界', r3.data.feasible === false && r3.data.boundaries.length > 0, r3.data.boundaries[0] ?? '无边界')
  const wf3 = ctx.__lrc.state.workflows[r3.data.workflowId]
  check('不可行步骤标 blocked+feasible=false', wf3.steps.some((s) => s.feasible === false && s.status === 'blocked'))

  // 已声明且找到应用的图像目标 → 单步可行
  const r3b = await plan.execute({ goal: '把图片做高清修复' }, { agent: { id: 'sess-A' } })
  check('图像目标识别为单步 comfyui 且可行', r3b.data.feasible === true && /\[comfyui\]/.test(r3b.text), `feasible=${r3b.data.feasible}`)

  // ---------- 4. 租约互斥 + 会话挂起 ----------
  const acq = tools.get('lrc_acquire')
  const rel = tools.get('lrc_release')
  const a1 = await acq.execute({ capability: 'local_llm', workflowId: wfId, stepId: 's1' }, { agent: { id: 'sess-A' } })
  check('会话 A 获取 local_llm → granted', a1.data.status === 'granted' && a1.data.group === 'gpu', a1.data.status)

  const agentB = makeAgent('sess-B'); agents.set('sess-B', agentB)
  const planB = await plan.execute({ goal: '用本地模型整理素材并出图' }, { agent: { id: 'sess-B' } })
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

  // ---------- 9. agent/created 注入能力摘要（仅新会话；resume/compact 不注入） ----------
  const agentD = makeAgent('sess-D'); agents.set('sess-D', agentD)
  ctx.fire('agent/created', { agent: agentD, source: 'startup' })
  await tick(80)
  check('新会话（source=startup）收到能力摘要注入', agentD.injected.length >= 1 && /资源调度台已就绪/.test(agentD.injected[0].content?.[0]?.text ?? ''), `${agentD.injected.length} 条`)
  const agentResume9 = makeAgent('sess-R'); agents.set('sess-R', agentResume9)
  ctx.fire('agent/created', { agent: agentResume9, source: 'resume' })
  const agentCompact9 = makeAgent('sess-C'); agents.set('sess-C', agentCompact9)
  ctx.fire('agent/created', { agent: agentCompact9, source: 'compact' })
  await tick(80)
  check('恢复/压缩旧会话（source=resume/compact）不注入消息', agentResume9.injected.length === 0 && agentCompact9.injected.length === 0, `resume=${agentResume9.injected.length} compact=${agentCompact9.injected.length}`)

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
    declaredCapabilities: ['local_llm', 'comfyui', { id: 'lora_training', appPath: fakeApp }],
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
  const wf4 = await T3.get('lrc_plan_workflow').execute({ goal: '用 ComfyUI 出图' }, { agent: { id: 'sess-X' } })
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
    delegate: { fallbackMs: 60, stopWaitSec: 0.1, readyTimeoutSec: 0.6, stopTimeoutSec: 15, startTimeoutSec: 15, runTimeoutSec: 15 },
  })
  await tick(150)
  const T4 = rig4.tools
  const wf4d = await T4.get('lrc_plan_workflow').execute({ goal: '训练一个 LoRA' }, { agent: { id: 'sess-D' } })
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
  check('delegate 唤醒会话并带结果/jobId', agentD4.steered.some((m) => /委托任务已结束/.test(m.content?.[0]?.text ?? '') && (m.content?.[0]?.text ?? '').includes(jobId)), String(agentD4.steered.length))
  check('delegate 记录 stops/restarts（local_llm 重启就绪）', job.stops?.[0]?.capability === 'local_llm' && job.restarts?.[0]?.healthy === true, JSON.stringify({ stops: job.stops?.length, restarts: job.restarts?.length }))
  // 残留 running 步骤（无租约、无任务、无终态 job）在 status 里给出提示
  rig4.ctx.__lrc.state.workflows['wf-orphan'] = {
    id: 'wf-orphan', goal: '残留测试', status: 'ready', sessionId: 'sess-X', boundaries: [],
    steps: [{ id: 's1', capability: 'lora_training', title: '残留步骤', status: 'running', feasible: true }],
  }
  check('status 提示无租约/任务对应的 running 残留步骤', /疑似上次会话中断残留/.test(rig4.ctx.__lrc.statusText()), '')
  // 未配置 runCommand → 拒绝委托并解释
  const wf4e = await T4.get('lrc_plan_workflow').execute({ goal: '用 ComfyUI 出图' }, { agent: { id: 'sess-D' } })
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
      'local_llm', 'comfyui',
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
    const html = await (await fetch(dash6.url)).text()
    check('面板首页返回 HTML（含标题、自动刷新脚本与最新在上日志）', /本地资源自动调度控制台/.test(html) && /\/api\/overview/.test(html) && /logNewestFirst/.test(html), `${html.length} 字节`)
    const ov = await (await fetch(dash6.url + 'api/overview')).json()
    check('/api/overview 返回可判定状态', ['running', 'waiting', 'stalled', 'failed', 'blocked', 'done', 'idle'].includes(ov.verdict) && typeof ov.headline === 'string', ov.verdict)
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
      (ovRunlog.hints ?? []).some((h) => /训练日志 \d+ 秒前刚更新/.test(h)),
      `${ovRunlog.progress?.current}/${ovRunlog.progress?.total} ${ovRunlog.progress?.logFile} | ${String(ovRunlog.headline).slice(0, 80)}`)
    delete c6.state.jobs['job-runlog']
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
    delegate: { fallbackMs: 40, busyPollMs: 40, maxBusyWaitSec: 5, stopWaitSec: 0.1, readyTimeoutSec: 0.5, stopTimeoutSec: 10, startTimeoutSec: 10, runTimeoutSec: 10 },
  })
  await tick(120)
  const T9 = rig9.tools
  const p9 = await T9.get('lrc_plan_workflow').execute({ goal: '训练一个 LoRA', sessionId: 'current' }, { agent: { id: 'sess-9' } })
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
  check('空闲触发后唤醒送达原会话 Agent', job9.wakeOk === true && agent9.steered.length > 0, `wakeOk=${job9.wakeOk} steered=${agent9.steered.length}`)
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
  check('委托失败按完整日志分类 config 并附建议（步骤与 job 一致）', st9c.failureKind === 'config' && job9c.failureKind === 'config' && /参数/.test(st9c.advice ?? '') && /失败原因：ValueError/.test(agent9.steered.at(-1)?.content?.[0]?.text ?? ''), `${st9c.failureKind}/${job9c.failureKind}`)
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

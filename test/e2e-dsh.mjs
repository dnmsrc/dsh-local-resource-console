/** 一键端到端验证（真实 dsh + 独立 DSH_HOME 沙箱 + mock LLM，不占 GPU、不碰 ~/.dsh）：
 *   1) 准备 test-home/profiles/headless（复制 headless 配置 + 联接 @deepseek-ai 包 + dsh plugin add 本插件）
 *   2) 起 mock LLM（18791，避开本机面板端口 8790-8798）
 *   3) 以 DSH_HOME=test-home 跑 `dsh --profile headless --patch test/e2e-mock.patch.yml "任务"`
 *   4) 断言：插件激活、模型成功调用 lrc_status 工具、初始化探测登记落盘
 *
 * 用法：node test/e2e-dsh.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMockLlm } from './mock-llm.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TEST_HOME = join(ROOT, 'test-home')
const PROFILE = join(TEST_HOME, 'profiles', 'headless')
const SRC_HEADLESS = join(homedir(), '.dsh', 'profiles', 'headless')
const SHARED_AI = join(homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai')
const MOCK_PORT = 18791
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`) }

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32', ...opts })
}

// ---------- 1. 准备沙箱 profile（已存在则复用，幂等） ----------
mkdirSync(PROFILE, { recursive: true })
for (const f of ['cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'package.json']) {
  const dst = join(PROFILE, f)
  if (!existsSync(dst) && existsSync(join(SRC_HEADLESS, f))) cpSync(join(SRC_HEADLESS, f), dst)
}
// 覆盖测试配置：声明两个能力（初始化自动探测登记）
const fakeLocal = join(TEST_HOME, 'fake-local-llm')
const fakeComfy = join(TEST_HOME, 'fake-comfyui')
mkdirSync(fakeLocal, { recursive: true }); mkdirSync(fakeComfy, { recursive: true })
writeFileSync(join(PROFILE, 'cordis.patch.yml'), [
  '- id: local-resource-console',
  '  config:',
  '    declaredCapabilities:',
  '      - id: local_llm',
  `        appPath: ${JSON.stringify(fakeLocal)}`,
  '      - id: comfyui',
  `        appPath: ${JSON.stringify(fakeComfy)}`,
  '    autoProbe: true',
  '    suspendOnConflict: true',
  '    probeTimeoutMs: 400',
  '    dashboard:',
  '      enabled: false',
  '      autoOpen: false',
  '',
].join('\n'), 'utf8')
const linkDir = join(TEST_HOME, 'profiles', 'node_modules', '@deepseek-ai')
if (!existsSync(linkDir)) {
  mkdirSync(dirname(linkDir), { recursive: true })
  symlinkSync(SHARED_AI, linkDir, 'junction')
}
if (!readFileSync(join(PROFILE, 'package.json'), 'utf8').includes('dsh-local-resource-console')) {
  const add = run('dsh', ['plugin', '--profile', 'headless', 'add', ROOT], { env: { ...process.env, DSH_HOME: TEST_HOME } })
  check('dsh plugin add 本插件（link 到 test-home profile）', add.status === 0, (add.stderr || add.stdout || '').trim().split('\n').slice(-2).join(' '))
} else {
  check('test-home profile 已含本插件（复用）', true)
}

// 清掉上次探测登记，验证本次初始化确实重新探测
const dataDir = join(TEST_HOME, 'data', 'dsh-local-resource-console')
rmSync(dataDir, { recursive: true, force: true })

// ---------- 2. 起 mock LLM ----------
const mock = createMockLlm()
await new Promise((resolve, reject) => {
  mock.once('error', reject)
  mock.listen(MOCK_PORT, '127.0.0.1', resolve)
})

// ---------- 3. 跑真实 dsh headless 会话 ----------
const env = {
  ...process.env,
  DSH_HOME: TEST_HOME,
  DSH_PERMISSION_MODE: 'danger-full-access',
  LOCAL_API_KEY: 'mock',
  PYTHONUTF8: '1',
  LRC_NO_BROWSER_OPEN: '1',
}
const task = '请查询本地资源调度台状态并汇报'
const child = spawn('dsh', ['--profile', 'headless', '--patch', 'test/e2e-mock.patch.yml', task], {
  cwd: ROOT, env, shell: process.platform === 'win32',
})
let out = ''
let err = ''
child.stdout.on('data', (d) => { out += String(d) })
child.stderr.on('data', (d) => { err += String(d) })
const code = await new Promise((resolve) => {
  const timer = setTimeout(() => { try { child.kill() } catch {} resolve('timeout') }, 120000)
  child.on('close', (c) => { clearTimeout(timer); resolve(c) })
})
mock.close()

const log = `--- stdout ---\n${out}\n--- stderr ---\n${err}\n`
writeFileSync(join(TEST_HOME, 'e2e-run.log'), log, 'utf8')
console.log(`dsh exit=${code}`)

// ---------- 4. 断言 ----------
check('dsh 会话正常退出（exit 0）', code === 0, String(code))
check('模型成功调用 lrc_status 并收到工具结果', /MOCK_FINAL: 已调用 lrc_status 并收到结果/.test(out), out.trim().split('\n').slice(-1)[0]?.slice(0, 120))
check('日志无插件加载失败/跳过告警', !/skipping profile bundle|did not activate|failed to apply loader entry|already registered/i.test(log))
const regFile = join(dataDir, 'registry.json')
check('会话初始化探测并登记 registry.json', existsSync(regFile))
if (existsSync(regFile)) {
  const reg = JSON.parse(readFileSync(regFile, 'utf8'))
  check('registry 登记 local_llm 应用位置', Boolean(reg.capabilities?.local_llm?.appPath), reg.capabilities?.local_llm?.appPath ?? '')
  check('registry 登记 comfyui 应用位置', Boolean(reg.capabilities?.comfyui?.appPath), reg.capabilities?.comfyui?.appPath ?? '')
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) process.exitCode = 1

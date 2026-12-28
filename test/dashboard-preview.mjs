/** 预览用脚本：把真实 `~/.dsh/data/dsh-local-resource-console` 的 state.json / registry.json
 * 复制到临时目录（不修改源），起一个只读状态面板，方便检查页面效果。
 * 用法：node test/dashboard-preview.mjs [port]
 */
import { copyFileSync, cpSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResourceConsole } from '../lib/engine.js'
import { startDashboard, collectOverview } from '../lib/dashboard.js'

const port = Number(process.argv[2] ?? 8795)
const srcDir = process.env.LRC_SRC_DATA || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'data', 'dsh-local-resource-console')
const dir = mkdtempSync(join(tmpdir(), 'lrc-dashboard-preview-'))
for (const f of ['state.json', 'registry.json']) {
  const p = join(srcDir, f)
  if (existsSync(p)) copyFileSync(p, join(dir, f))
}
const jobsSrc = join(srcDir, 'jobs')
if (existsSync(jobsSrc)) cpSync(jobsSrc, join(dir, 'jobs'), { recursive: true })
const config = { dataDir: dir, probeGpu: false, dashboard: { port, autoOpen: false } }
const c = new ResourceConsole({ config, wake: null, log: () => {} })
const dash = await startDashboard({ console_: c, config, dataDir: dir, version: 'preview', openBrowser: () => false, log: (m) => console.log(m) })
console.log('DASHBOARD', dash?.url ?? '(failed)')
const ov = await collectOverview(c, { version: 'preview', dashboardUrl: dash?.url })
console.log('VERDICT', ov.verdict, '|', ov.headline)
console.log('HINTS', JSON.stringify(ov.hints))

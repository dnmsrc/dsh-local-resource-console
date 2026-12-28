/** 结构自检：文件齐全、manifest 字段合规、模块可导入且导出 name/inject/apply。 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`) }

const files = [
  'package.json', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE',
  'lib/index.js', 'lib/engine.js', 'lib/registry.js', 'lib/workflow.js', 'lib/tools.js', 'lib/store.js',
  'test/selftest.mjs', 'test/selfcheck.mjs',
]
for (const f of files) check(`文件存在 ${f}`, existsSync(join(ROOT, f)))

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
check('package.json: type=module', pkg.type === 'module')
check('package.json: main 指向 lib/index.js', pkg.main === './lib/index.js')
check('package.json: dsh.bundle.patch 已声明', pkg.dsh?.bundle?.patch === './cordis.patch.yml')
check('package.json: files 含 lib 与 cordis.patch.yml', Array.isArray(pkg.files) && pkg.files.includes('lib') && pkg.files.includes('cordis.patch.yml'))
const kw = pkg.keywords ?? []
check('package.json: keywords 含 dsh / dsh-plugin / deepseek-harness', ['dsh', 'dsh-plugin', 'deepseek-harness'].every((k) => kw.includes(k)))
check('package.json: 名称为 dsh-local-resource-console', pkg.name === 'dsh-local-resource-console')

const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
check('cordis.patch.yml 含 insert 与包名/插件 id', /-\s*insert:/.test(patch) && patch.includes(pkg.name) && patch.includes('id: local-resource-console'))
check('cordis.patch.yml 含 declaredCapabilities 配置项', /declaredCapabilities/.test(patch))

const mod = await import('../lib/index.js')
check('lib/index.js 导出 name = local-resource-console', mod.name === 'local-resource-console')
check('lib/index.js 导出 inject 含 tools', Array.isArray(mod.inject) && mod.inject.includes('tools'))
check('lib/index.js 导出 apply 函数', typeof mod.apply === 'function')

const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
check('README 含安装段与工具说明', /## 安装|## 安裝/.test(readme) && /lrc_plan_workflow/.test(readme))

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) process.exitCode = 1

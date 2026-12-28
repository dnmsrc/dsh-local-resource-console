/** 轻量 JSON 持久化（原子写、容错读）。所有状态都落在 dataDir 下，不碰宿主与用户目录之外的文件。 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export function resolveDataDir(config = {}) {
  if (typeof config.dataDir === 'string' && config.dataDir.trim() !== '') return config.dataDir
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'data', 'dsh-local-resource-console')
}

export class JsonStore {
  constructor(file, fallback) {
    this.file = file
    this.fallback = fallback
  }

  read() {
    try {
      if (!existsSync(this.file)) return structuredClone(this.fallback)
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : structuredClone(this.fallback)
    } catch {
      return structuredClone(this.fallback)
    }
  }

  write(value) {
    mkdirSync(dirname(this.file), { recursive: true })
    const text = JSON.stringify(value, null, 2)
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, this.file)
    return value
  }

  update(mutator) {
    const next = this.read()
    mutator(next)
    return this.write(next)
  }
}

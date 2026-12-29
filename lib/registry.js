/** 能力声明、应用位置自动探测与登记表。
 *
 * 能力（capability）由用户/会话按需声明，**不限定具体软件或任务类型**：id 可任意自定义
 * （例如模型服务、图像/视频引擎、训练脚本、批处理工具……）。内置模板只是几个常见示例的
 * 占位默认值（不含任何本机路径、机型阈值或项目配置）；路径/端口/阈值/启停命令等一律由
 * 声明项或 profile 的 candidates / declaredCapabilities 提供。
 * 探测只做存在性 / 端口 / HTTP 健康检查，不读取任何业务数据/素材内容。
 */
import { existsSync, statSync } from 'node:fs'
import { connect } from 'node:net'

/** 可选示例模板（id → 通用默认值）。任何未列出的自定义 id 同样可用，缺省字段走 FALLBACK_CAPABILITY。 */
export const BUILTIN = {
  local_llm: {
    id: 'local_llm',
    label: '本地模型服务（OpenAI 兼容端点）',
    kind: 'llm',
    group: 'gpu',
    vramMb: 0,
    freedRamMb: 0,
    freedVramMb: 0,
    requiredFreeRamMb: 0,
    requiredFreeVramMb: 0,
    supervisorHint: null,
    paths: [],
    bins: [],
    ports: [1234],
    healthUrls: ['http://127.0.0.1:1234/v1/models'],
    command: null,
  },
  comfyui: {
    id: 'comfyui',
    label: 'ComfyUI（图像/工作流引擎）',
    kind: 'image',
    group: 'gpu',
    vramMb: 0,
    freedRamMb: 0,
    freedVramMb: 0,
    requiredFreeRamMb: 0,
    requiredFreeVramMb: 0,
    supervisorHint: null,
    paths: [],
    bins: ['main.py'],
    ports: [8188],
    healthUrls: ['http://127.0.0.1:8188/system_stats'],
    command: null,
  },
  lora_training: {
    id: 'lora_training',
    label: '训练脚本',
    kind: 'train',
    group: 'gpu',
    vramMb: 0,
    freedRamMb: 0,
    freedVramMb: 0,
    requiredFreeRamMb: 0,
    requiredFreeVramMb: 0,
    supervisorHint: null,
    paths: [],
    bins: [],
    ports: [],
    healthUrls: [],
    command: null,
  },
}

export const FALLBACK_CAPABILITY = {
  label: null, kind: 'other', group: 'gpu', vramMb: 0,
  freedRamMb: 0, freedVramMb: 0, requiredFreeRamMb: 0, requiredFreeVramMb: 0,
  supervisorHint: null, paths: [], bins: [], ports: [], healthUrls: [], command: null,
}

/** 能力 id 归一：内置示例 id 不区分大小写；自定义 id 原样保留（仅去首尾空白），不强行映射到某个固定软件。 */
export function normalizeCapabilityId(raw) {
  const original = String(raw ?? '').trim()
  if (!original) return ''
  const lower = original.toLowerCase()
  if (BUILTIN[lower]) return lower
  return original
}

export function normalizeDeclaration(item) {
  const d = typeof item === 'string' ? { id: item } : { ...(item ?? {}) }
  const id = normalizeCapabilityId(d.id)
  if (!id) return null
  const base = { ...FALLBACK_CAPABILITY, ...(BUILTIN[id] ?? {}), id, label: BUILTIN[id]?.label ?? id }
  const decl = {
    ...base,
    ...d,
    id,
    label: d.label || base.label,
    declared: true,
    source: d.source || 'declared',
  }
  if (d.appPath) decl.paths = [d.appPath, ...(d.paths ?? [])]
  decl.ports = toIntList(decl.ports)
  decl.pendingProbe = true
  return decl
}

function toIntList(v) {
  const out = []
  for (const x of Array.isArray(v) ? v : v == null ? [] : [v]) {
    const n = Number(x)
    if (Number.isInteger(n) && n > 0 && n < 65536) out.push(n)
  }
  return out
}

function tcpProbe(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port })
    let done = false
    const finish = (open) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolve(open)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

async function httpProbe(url, timeoutMs, fetchImpl) {
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) })
    return { ok: Boolean(res && (res.ok || res.status < 500)), status: res?.status ?? 0 }
  } catch {
    return { ok: false, status: 0 }
  }
}

/** 默认探测器（可注入替换以便测试）。 */
export const defaultProber = {
  exists(p) {
    try { return existsSync(p) } catch { return false }
  },
  isDir(p) {
    try { return statSync(p).isDirectory() } catch { return false }
  },
  tcp: tcpProbe,
  http: (url, timeoutMs) => httpProbe(url, timeoutMs, fetch),
}

/** 探测一个能力：返回 { found, healthy, appPath, port, healthUrl, evidence[], checkedAt }。 */
export async function probeCapability(cap, { timeoutMs = 1200, prober = defaultProber } = {}) {
  const evidence = []
  let appPath = null
  for (const p of cap.paths ?? []) {
    if (!p) continue
    if (prober.exists(p)) {
      appPath = p
      evidence.push(`path exists: ${p}`)
      // 在目录里找已知入口（存在性判断，不读取内容）
      for (const bin of cap.bins ?? []) {
        const full = joinPath(p, bin)
        if (prober.exists(full)) evidence.push(`entry found: ${full}`)
      }
      break
    }
  }
  let port = null
  let portOpen = false
  const tryPorts = [...(cap.ports ?? [])]
  if (cap.port && !tryPorts.includes(Number(cap.port))) tryPorts.unshift(Number(cap.port))
  for (const p of tryPorts) {
    if (await prober.tcp(p, timeoutMs)) { port = p; portOpen = true; evidence.push(`tcp open: 127.0.0.1:${p}`); break }
    evidence.push(`tcp closed: 127.0.0.1:${p}`)
  }
  let healthy = false
  let healthUrl = cap.healthUrl || null
  const urls = healthUrl ? [healthUrl, ...(cap.healthUrls ?? [])] : [...(cap.healthUrls ?? [])]
  if (urls.length > 0) {
    // 只有端口开放或端口未知时才探 HTTP，避免无谓等待
    if (portOpen || tryPorts.length === 0) {
      for (const u of urls) {
        const r = await prober.http(u, timeoutMs)
        if (r.ok) { healthy = true; healthUrl = u; evidence.push(`http ok: ${u} (${r.status})`); break }
        evidence.push(`http fail: ${u}`)
      }
    }
  } else if (portOpen) {
    healthy = true
  }
  const found = Boolean(appPath) || portOpen || healthy
  return {
    found,
    healthy,
    portOpen,
    appPath,
    port: port ?? (cap.port ?? null),
    healthUrl,
    evidence,
    checkedAt: new Date().toISOString(),
  }
}

function joinPath(dir, name) {
  const sep = dir.includes('\\') ? '\\' : '/'
  return dir.endsWith('/') || dir.endsWith('\\') ? dir + name : dir + sep + name
}

/** 合并探测候选：config.candidates 覆盖内置默认。 */
export function candidateFor(id, overrides = {}) {
  const base = { ...FALLBACK_CAPABILITY, label: id, ...(BUILTIN[id] ?? {}), id }
  const ov = overrides && typeof overrides === 'object' ? overrides : {}
  return {
    ...base,
    ...ov,
    id,
    paths: ov.paths ?? base.paths,
    ports: toIntList(ov.ports ?? base.ports),
    healthUrls: ov.healthUrls ?? base.healthUrls,
    bins: ov.bins ?? base.bins,
  }
}

/** 把探测结果与声明合并进登记表。 */
export function upsertCapability(registry, decl, probe) {
  const prev = registry.capabilities?.[decl.id]
  const merged = {
    ...(prev ?? {}),
    ...decl,
    id: decl.id,
    declared: true,
    probe,
    appPath: probe.appPath || decl.appPath || prev?.appPath || null,
    port: probe.port ?? decl.port ?? prev?.port ?? null,
    healthUrl: probe.healthUrl || decl.healthUrl || prev?.healthUrl || null,
    updatedAt: new Date().toISOString(),
  }
  delete merged.pendingProbe
  registry.capabilities = registry.capabilities ?? {}
  registry.capabilities[decl.id] = merged
  registry.updatedAt = new Date().toISOString()
  return merged
}

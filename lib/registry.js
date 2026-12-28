/** 能力声明、应用位置自动探测与登记表。
 *
 * 能力（capability）是用户主动声明的本地资源：本地模型推理、大模型(Strata)、ComfyUI、LoRA 训练等。
 * 探测只做存在性 / 端口 / HTTP 健康检查，不读取素材、训练集或权重内容。
 */
import { existsSync, statSync } from 'node:fs'
import { connect } from 'node:net'

/** 内置能力模板：id → 说明、互斥组、默认探测候选。用户声明时可覆盖 paths/ports/appPath/command。 */
export const BUILTIN = {
  local_llm: {
    id: 'local_llm',
    label: '本地模型推理（Strata / OpenAI 兼容端点）',
    kind: 'llm',
    group: 'gpu',
    vramMb: 6000,
    // 运行期占用足迹（供 delegate 停止感知预检折算）：Strata expert arena 常驻约 46.84 GiB 内存、
    // 约 9.5 GiB 显存；停掉它（stopCommand）即释放。按机型实测调整，声明里可覆盖。
    freedRamMb: 47000,
    freedVramMb: 9500,
    requiredFreeRamMb: 6000,
    requiredFreeVramMb: 5000,
    supervisorHint: '该能力常由 supervisor 托管（如 python -m serve.server --engine strata --port 1234）：只杀引擎进程后 supervisor 可能在几秒内把它重新拉起并占满显存/内存。释放时请连同 supervisor 一起停，并确认端口已关闭。',
    paths: ['D:/model/Strata-0.2.23', 'D:/model/Strata-data'],
    bins: ['strata.exe'],
    ports: [1234],
    healthUrls: ['http://127.0.0.1:1234/v1/models'],
    command: null,
  },
  strata: {
    id: 'strata',
    label: '大模型 · Strata（本地推理引擎）',
    kind: 'llm',
    group: 'gpu',
    vramMb: 6000,
    // 同 local_llm：运行期占用足迹，供 delegate 停止感知预检折算；按机型实测调整。
    freedRamMb: 47000,
    freedVramMb: 9500,
    requiredFreeRamMb: 6000,
    requiredFreeVramMb: 5000,
    supervisorHint: 'Strata 的 supervisor（serve.server）会在引擎退出后自动拉起引擎；释放资源时请连同 supervisor 一起停，并确认端口 1234 已关闭。',
    paths: ['D:/model/Strata-0.2.23', 'D:/model/Strata-data'],
    bins: ['strata.exe'],
    ports: [1234],
    healthUrls: ['http://127.0.0.1:1234/v1/models'],
    command: null,
  },
  comfyui: {
    id: 'comfyui',
    label: 'ComfyUI（出图 / 高清修复）',
    kind: 'image',
    group: 'gpu',
    vramMb: 6000,
    requiredFreeRamMb: 4000,
    requiredFreeVramMb: 5000,
    supervisorHint: null,
    paths: ['D:/Program Files (x86)/comfyui', 'D:/comfyui', 'C:/comfyui'],
    bins: ['main.py'],
    ports: [8188],
    healthUrls: ['http://127.0.0.1:8188/system_stats'],
    command: null,
  },
  lora_training: {
    id: 'lora_training',
    label: 'LoRA 训练（训练脚本 / Comfy 训练节点）',
    kind: 'train',
    group: 'gpu',
    vramMb: 6000,
    // 训练要加载文本编码器 + DiT（本机 H3：文本编码器约 25 GiB），可用内存不足会在第二步 OOM。
    // 按机型调整：声明里传 requiredFreeRamMb: 0 可关闭该项预检；默认只看物理内存，GPU 预检需 resourcesProvider。
    requiredFreeRamMb: 26000,
    requiredFreeVramMb: 8000,
    supervisorHint: null,
    paths: ['C:/comfyui/lora-training'],
    bins: [],
    ports: [],
    healthUrls: [],
    command: null,
  },
}

/** 别名归一：中文/常用叫法 → 能力 id。 */
const ALIASES = [
  [/(本地模型|本地大模型|本地推理|local[_ -]?llm|ollama|lmstudio|lm studio|strata)/i, 'local_llm'],
  [/comfy(ui)?/i, 'comfyui'],
  [/(lora|微调|训练)/i, 'lora_training'],
]

export function normalizeCapabilityId(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (!s) return ''
  if (BUILTIN[s]) return s === 'strata' ? 'strata' : s
  for (const [re, id] of ALIASES) if (re.test(s)) return id
  return s
}

export function normalizeDeclaration(item) {
  const d = typeof item === 'string' ? { id: item } : { ...(item ?? {}) }
  const id = normalizeCapabilityId(d.id)
  if (!id) return null
  const base = BUILTIN[id] ?? { id, label: id, kind: 'other', group: 'gpu', vramMb: 0, paths: [], bins: [], ports: [], healthUrls: [], command: null }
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
  const base = BUILTIN[id] ?? { id, label: id, kind: 'other', group: 'gpu', vramMb: 0, paths: [], bins: [], ports: [], healthUrls: [], command: null }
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

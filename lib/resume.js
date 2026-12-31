/** 暂停/恢复：检查点发现 + 断点续训命令规划。纯函数 + 只读 fs（不依赖宿主，便于单测）。 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const stripQuotes = (s) => String(s ?? '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2')

/** 是否 bash -c / bash -lc 这类把整条命令塞进一个字符串的包装形式。 */
export function isShellWrapped(cmd) {
  if (!Array.isArray(cmd) || cmd.length < 3) return false
  return /(?:^|[\\/])(?:bash|sh|zsh|dash)(?:\.exe)?$/i.test(String(cmd[0])) && /^-[a-z]*c[a-z]*$/i.test(String(cmd[1]))
}

export function commandText(cmd) {
  if (!Array.isArray(cmd)) return String(cmd ?? '')
  return isShellWrapped(cmd) ? cmd.slice(2).join(' ') : cmd.join(' ')
}

/** 从命令（token 数组 / bash -lc 字符串）里取某个 value flag 的值；支持 --flag value 与 --flag=value。 */
export function getFlagValue(cmd, flag) {
  if (!Array.isArray(cmd)) cmd = [String(cmd ?? '')]
  if (!isShellWrapped(cmd)) {
    for (let i = 0; i < cmd.length; i++) {
      const t = String(cmd[i])
      if (t === flag) return stripQuotes(cmd[i + 1] ?? '')
      if (t.startsWith(flag + '=')) return stripQuotes(t.slice(flag.length + 1))
    }
  }
  const text = commandText(cmd)
  const re = new RegExp(`(?:^|\\s)${escapeRe(flag)}(?:\\s+|=)(?:'([^']*)'|"([^"]*)"|([^\\s'"]+))`)
  const m = re.exec(text)
  if (!m) return null
  return (m[1] ?? m[2] ?? m[3] ?? '').trim()
}

export function hasFlag(cmd, flag) {
  if (!Array.isArray(cmd)) cmd = [String(cmd ?? '')]
  if (!isShellWrapped(cmd)) {
    for (const t of cmd) {
      const s = String(t)
      if (s === flag || s.startsWith(flag + '=')) return true
    }
  }
  return new RegExp(`(?:^|\\s)${escapeRe(flag)}(?:\\s|=|$)`).test(commandText(cmd))
}

const shellQuote = (v) => {
  const s = String(v)
  if (/^[^\s'"\\$`]+$/.test(s)) return s
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** 设置/删除命令里的 value flag。返回新命令（不修改入参）。 */
export function setFlagValue(cmd, flag, value, { numeric = false } = {}) {
  const arr = Array.isArray(cmd) ? cmd.slice() : [String(cmd ?? '')]
  if (isShellWrapped(arr)) {
    const text = arr.slice(2).join(' ')
    const valRe = `(?:'[^']*'|"[^"]*"|[^\\s'"]+)`
    const existing = new RegExp(`(^|\\s)${escapeRe(flag)}(?:\\s+${valRe}|=${valRe})`, 'g')
    let next = text.replace(existing, '$1').replace(/\s{2,}/g, ' ').trim()
    if (value !== null && value !== undefined) {
      const v = numeric ? String(value) : shellQuote(value)
      next = `${next} ${flag} ${v}`
    }
    return [arr[0], arr[1], next]
  }
  const out = []
  for (let i = 0; i < arr.length; i++) {
    const t = String(arr[i])
    if (t === flag) { i++; continue }
    if (t.startsWith(flag + '=')) continue
    out.push(arr[i])
  }
  if (value !== null && value !== undefined) out.push(flag, String(value))
  return out
}

/** 读 safetensors 头部 JSON（只读前 8 字节长度 + 头，不读权重数据）；校验数据区长度以防半截文件。 */
export function readSafetensorsMeta(file) {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const st = fstatSync(fd)
    if (st.size < 8) return null
    const lb = Buffer.alloc(8)
    readSync(fd, lb, 0, 8, 0)
    const len = Number(lb.readBigUInt64LE(0))
    if (!Number.isFinite(len) || len <= 0 || len > 64 * 1024 * 1024 || 8 + len > st.size) return null
    const hb = Buffer.alloc(len)
    readSync(fd, hb, 0, len, 8)
    let header
    try { header = JSON.parse(hb.toString('utf8')) } catch { return null }
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null
    let maxEnd = 0
    for (const k of Object.keys(header)) {
      if (k === '__metadata__') continue
      const off = header[k]?.data_offsets
      if (Array.isArray(off) && off.length === 2 && Number.isFinite(off[1])) maxEnd = Math.max(maxEnd, off[1])
    }
    return { metadata: header.__metadata__ ?? {}, size: st.size, valid: 8 + len + maxEnd <= st.size }
  } catch { return null } finally { if (fd != null) { try { closeSync(fd) } catch { /* ignore */ } } }
}

function stateDirInfo(dir) {
  try {
    const stDir = statSync(dir)
    if (!stDir.isDirectory()) return null
    let mtimeMs = stDir.mtimeMs
    const files = []
    let total = 0
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const st = statSync(join(dir, e.name))
      if (st.isFile()) { files.push({ name: e.name, size: st.size }); total += st.size }
      if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs
    }
    // 若含 model.safetensors，校验其头部与长度（防暂停时写了一半的 state 被当成可用）
    let modelOk = true
    if (files.some((f) => f.name === 'model.safetensors')) {
      const m = readSafetensorsMeta(join(dir, 'model.safetensors'))
      modelOk = Boolean(m && m.valid)
    }
    const valid = modelOk && files.length >= 2 && files.some((f) => /model|optimizer/i.test(f.name)) && files.every((f) => f.size > 0)
    return { files, total, mtimeMs, valid }
  } catch { return null }
}

/** musubi-tuner 命名：<name>-step00000020-state / <name>-000005-state / <name>-state / <name>-step00000020.safetensors / <name>-000005.safetensors / <name>.safetensors */
function parseCkptName(name, outputName) {
  if (!outputName || !name.startsWith(outputName)) return null
  const rest = name.slice(outputName.length)
  let m
  if (/^-state$/.test(rest)) return { kind: 'state', unit: 'last' }
  if ((m = /^-step(\d{8})-state$/.exec(rest))) return { kind: 'state', unit: 'step', num: Number(m[1]) }
  if ((m = /^-(\d{6})-state$/.exec(rest))) return { kind: 'state', unit: 'epoch', num: Number(m[1]) }
  if (/^\.safetensors$/.test(rest)) return { kind: 'weights', unit: 'last' }
  // 1.10.4：ai-toolkit 命名 <name>_000000200.safetensors（9 位步数、下划线分隔）
  if ((m = /^_(\d{9})\.safetensors$/.exec(rest))) return { kind: 'weights', unit: 'step', num: Number(m[1]) }
  if ((m = /^-step(\d{8})\.safetensors$/.exec(rest))) return { kind: 'weights', unit: 'step', num: Number(m[1]) }
  if ((m = /^-(\d{6})\.safetensors$/.exec(rest))) return { kind: 'weights', unit: 'epoch', num: Number(m[1]) }
  return null
}

export function parseTrainArgs(cmd) {
  const outputDir = getFlagValue(cmd, '--output_dir')
  const outputName = getFlagValue(cmd, '--output_name')
  const num = (flag) => {
    const v = getFlagValue(cmd, flag)
    const n = Number(v)
    return v != null && Number.isFinite(n) && n > 0 ? n : null
  }
  return {
    outputDir,
    outputName,
    maxTrainEpochs: num('--max_train_epochs'),
    maxTrainSteps: num('--max_train_steps'),
    saveEveryNEpochs: num('--save_every_n_epochs'),
    saveEveryNSteps: num('--save_every_n_steps'),
    resume: getFlagValue(cmd, '--resume'),
    networkWeights: getFlagValue(cmd, '--network_weights'),
    isMusubiTrain: /(?:^|[\\/\s'"])\w*train_network\.py(?:$|[\s'"])/.test(commandText(cmd)),
  }
}

/** 1.10.4：通用「配置文件驱动」训练器（ai-toolkit 风格）适配：
 *  命令形如 `python run.py <config.yaml>`，输出目录/名称/总步数/保存节奏写在 YAML 里而不是命令行 flag。
 *  只读解析少量顶层字段（config.name / training_folder / train.steps / save_every / sample_every），不是完整 YAML 解析器。 */
export function readAiToolkitConfig(command, cwd = null) {
  try {
    const cmd = Array.isArray(command) ? command : [String(command ?? '')]
    let tokens = cmd
    if (isShellWrapped(cmd)) tokens = cmd.slice(2).join(' ').split(/\s+/)
    const yamlTok = tokens.map((t) => stripQuotes(String(t))).find((t) => /\.ya?ml$/i.test(t))
    if (!yamlTok) return null
    // 只接受“run.py + 配置文件”这类脚本入口，避免把其它带 yaml 参数的程序误判
    const hasRunPy = tokens.some((t) => /(?:^|[\\/])run\.py$/i.test(stripQuotes(String(t))))
    if (!hasRunPy) return null
    const configPath = isAbsolute(yamlTok) ? yamlTok : resolve(cwd || process.cwd(), yamlTok)
    if (!existsSync(configPath)) return null
    const text = readFileSync(configPath, 'utf8')
    if (!/\bprocess\s*:/.test(text) || !/\btraining_folder\s*:/.test(text)) return null
    const lines = text.replace(/\r/g, '').split('\n')
    const scalar = (raw) => {
      let v = String(raw ?? '').trim()
      // 去掉未加引号值后面的行内注释
      if (!/^['"]/.test(v)) v = v.replace(/\s+#.*$/, '').trim()
      return stripQuotes(v).trim()
    }
    let name = null
    let inConfig = false
    for (const ln of lines) {
      if (/^config\s*:\s*$/.test(ln)) { inConfig = true; continue }
      if (inConfig) {
        if (/^\S/.test(ln)) break
        const m = /^ {1,4}name\s*:\s*(.+)$/.exec(ln)
        if (m) { name = scalar(m[1]); break }
      }
    }
    let trainingFolder = null
    let steps = null
    let saveEvery = null
    let sampleEvery = null
    for (const ln of lines) {
      if (trainingFolder == null) {
        const m = /^\s+training_folder\s*:\s*(.+)$/.exec(ln)
        if (m) trainingFolder = scalar(m[1])
      }
      if (steps == null) {
        const m = /^\s+steps\s*:\s*(\d+)\s*(?:#.*)?$/.exec(ln)
        if (m) steps = Number(m[1])
      }
      if (saveEvery == null) {
        const m = /^\s+save_every\s*:\s*(\d+)\s*(?:#.*)?$/.exec(ln)
        if (m) saveEvery = Number(m[1])
      }
      if (sampleEvery == null) {
        const m = /^\s+sample_every\s*:\s*(\d+)\s*(?:#.*)?$/.exec(ln)
        if (m) sampleEvery = Number(m[1])
      }
    }
    if (!name || !trainingFolder) return null
    const outRoot = isAbsolute(trainingFolder) ? trainingFolder : resolve(cwd || process.cwd(), trainingFolder)
    return {
      isAiToolkit: true,
      configPath,
      name,
      trainingFolder,
      outputDir: resolve(outRoot, name),
      outputName: name,
      totalSteps: steps && Number.isFinite(steps) && steps > 0 ? steps : null,
      saveEvery: saveEvery && Number.isFinite(saveEvery) && saveEvery > 0 ? saveEvery : null,
      sampleEvery: sampleEvery && Number.isFinite(sampleEvery) && sampleEvery > 0 ? sampleEvery : null,
    }
  } catch { return null }
}

/** 读 safetensors __metadata__ 里的训练进度（ai-toolkit 写 training_info JSON；musubi 写 ss_steps/ss_epoch）。 */
function metaProgress(meta) {
  const out = { steps: null, epoch: null }
  const ss = Number(meta?.ss_steps)
  if (Number.isFinite(ss) && ss > 0) out.steps = ss
  const se = Number(meta?.ss_epoch)
  if (Number.isFinite(se) && se > 0) out.epoch = se
  let ti = meta?.training_info
  if (typeof ti === 'string') {
    try { ti = JSON.parse(ti) } catch { ti = null }
  }
  if (ti && typeof ti === 'object') {
    const st = Number(ti.step)
    if (out.steps == null && Number.isFinite(st) && st > 0) out.steps = st
    const ep = Number(ti.epoch)
    if (out.epoch == null && Number.isFinite(ep) && ep > 0) out.epoch = ep
  }
  return out
}

/**
 * 发现某次运行期间（mtime >= afterMs）保存的最新可用检查点。
 * 返回 { kind:'none'|'state'|'weights', path, steps(绝对步数=baseSteps+本地), epoch, totalSteps, stepsPerEpoch, ... }
 */
export function discoverCheckpoint({ command, cwd = null, afterMs = 0, baseSteps = 0, baseEpochs = 0, progress = null, totalStepsHint = null, stepsPerEpochHint = null } = {}) {
  const args = parseTrainArgs(command)
  const atk = readAiToolkitConfig(command, cwd)
  const maxTrainEpochs = args.maxTrainEpochs
  const maxTrainSteps = args.maxTrainSteps
  const dir = args.outputDir
    ? (isAbsolute(args.outputDir) ? args.outputDir : resolve(cwd || process.cwd(), args.outputDir))
    : (atk?.outputDir ?? null)
  const outputName = args.outputName || atk?.name || null
  const baseTotal = totalStepsHint || (progress && Number.isFinite(progress.total) ? Number(progress.total) : null) || maxTrainSteps || atk?.totalSteps || null
  const none = (extra = {}) => ({ kind: 'none', path: null, steps: null, epoch: null, totalSteps: baseTotal, totalEpochs: maxTrainEpochs, stepsPerEpoch: null, ...extra })
  if (!dir || !outputName || !existsSync(dir)) return none()

  const raw = []
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return none() }
  for (const e of entries) {
    const parsed = parseCkptName(e.name, outputName)
    if (!parsed) continue
    const full = join(dir, e.name)
    try {
      if (parsed.kind === 'state') {
        const info = stateDirInfo(full)
        if (!info || !info.valid) continue
        if (afterMs > 0 && info.mtimeMs < afterMs) continue
        raw.push({ ...parsed, path: full, name: e.name, mtimeMs: info.mtimeMs, meta: null })
      } else {
        if (!e.isFile()) continue
        const st = statSync(full)
        if (afterMs > 0 && st.mtimeMs < afterMs) continue
        const m = readSafetensorsMeta(full)
        if (!m || !m.valid) continue
        raw.push({ ...parsed, path: full, name: e.name, mtimeMs: st.mtimeMs, meta: m.metadata })
      }
    } catch { /* ignore single candidate */ }
  }
  if (raw.length === 0) return none()

  // 推断 stepsPerEpoch：优先 checkpoint 元数据 ss_steps/ss_epoch，其次已有提示，再次 progress.total / maxTrainEpochs
  let stepsPerEpoch = Number.isFinite(Number(stepsPerEpochHint)) && Number(stepsPerEpochHint) > 0 ? Math.round(Number(stepsPerEpochHint)) : null
  for (const r of raw) {
    const mp = metaProgress(r.meta)
    if (mp.steps != null && mp.epoch != null) {
      const v = Math.round(mp.steps / mp.epoch)
      if (v > 0) { stepsPerEpoch = v; break }
    }
  }
  if (!stepsPerEpoch && maxTrainEpochs && progress && Number.isFinite(progress.total) && progress.total > 0) {
    const v = Math.round(Number(progress.total) / maxTrainEpochs)
    if (v > 0) stepsPerEpoch = v
  }

  for (const r of raw) {
    const mp = metaProgress(r.meta)
    if (mp.steps != null) r.localSteps = mp.steps
    else if (r.unit === 'step') r.localSteps = r.num
    else if ((r.unit === 'epoch' || r.unit === 'last') && r.num != null && stepsPerEpoch) r.localSteps = r.num * stepsPerEpoch
    else r.localSteps = null
    if (mp.epoch != null) r.localEpoch = mp.epoch
    else if (r.unit === 'epoch') r.localEpoch = r.num
    else if (r.localSteps != null && stepsPerEpoch) r.localEpoch = Math.floor(r.localSteps / stepsPerEpoch)
    else r.localEpoch = null
  }
  const usable = raw.filter((r) => r.localSteps != null && r.localSteps >= 0)
  if (usable.length === 0) return none({ stepsPerEpoch })
  usable.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.kind === 'state' ? -1 : 1))
  const best = usable[0]
  const totalSteps = baseTotal
    || (maxTrainEpochs && stepsPerEpoch ? maxTrainEpochs * stepsPerEpoch : null)
    || (best.localSteps != null && progress?.total ? progress.total : null)
  return {
    kind: best.kind,
    path: best.path,
    name: best.name,
    unit: best.unit,
    localSteps: best.localSteps,
    localEpoch: best.localEpoch,
    steps: Number(baseSteps || 0) + best.localSteps,
    epoch: best.localEpoch != null ? Number(baseEpochs || 0) + best.localEpoch : null,
    totalSteps,
    totalEpochs: maxTrainEpochs,
    stepsPerEpoch,
    mtimeMs: best.mtimeMs,
    metadata: best.meta ?? {},
  }
}

/** 当前命令已带 --resume <stateDir>：从 state 目录或同目录最新权重元数据推断已完成步数（用于把“续训到 N epoch”换算为剩余 max_train_steps）。 */
export function inspectResumeState({ command, cwd = null } = {}) {
  const args = parseTrainArgs(command)
  if (!args.resume) return null
  const p = isAbsolute(args.resume) ? args.resume : resolve(cwd || process.cwd(), args.resume)
  if (!existsSync(p)) return null
  let steps = null, epoch = null, stepsPerEpoch = null
  try {
    const st = statSync(p)
    if (st.isDirectory()) {
      const m = readSafetensorsMeta(join(p, 'model.safetensors'))
      const ms = Number(m?.metadata?.ss_steps), me = Number(m?.metadata?.ss_epoch)
      if (Number.isFinite(ms) && ms > 0) { steps = ms; if (Number.isFinite(me) && me > 0) epoch = me }
      if (steps == null) {
        const dirName = basename(p)
        let mm
        if ((mm = /-step(\d{8})-state$/.exec(dirName))) steps = Number(mm[1])
        else if ((mm = /-(\d{6})-state$/.exec(dirName))) epoch = Number(mm[1])
      }
      // 最后 state（无编号）或只有 epoch：看同 output 目录里最新的权重 checkpoint 元数据
      if (steps == null && args.outputDir && args.outputName) {
        const outDir = isAbsolute(args.outputDir) ? args.outputDir : resolve(cwd || process.cwd(), args.outputDir)
        let best = null
        try {
          for (const e of readdirSync(outDir, { withFileTypes: true })) {
            if (!e.isFile()) continue
            const cp = parseCkptName(e.name, args.outputName)
            if (!cp || cp.kind !== 'weights') continue
            const full = join(outDir, e.name)
            const sst = statSync(full)
            // 取与 state 目录时间最接近（±300s）或最新的权重文件
            const meta = readSafetensorsMeta(full)
            if (!meta || !meta.valid) continue
            const ms = Number(meta.metadata?.ss_steps), me = Number(meta.metadata?.ss_epoch)
            if (!Number.isFinite(ms) || ms <= 0) continue
            const dist = Math.abs(sst.mtimeMs - st.mtimeMs)
            const score = dist <= 300000 ? -dist : -1e9 + sst.mtimeMs / 1e6
            if (!best || score > best.score) best = { score, steps: ms, epoch: Number.isFinite(me) && me > 0 ? me : null }
          }
        } catch { /* ignore */ }
        if (best) { steps = best.steps; if (epoch == null) epoch = best.epoch }
      }
      if (steps != null && epoch != null && epoch > 0) stepsPerEpoch = Math.round(steps / epoch)
      if (steps == null && epoch != null) {
        // 只有 epoch：尝试从同目录权重元数据补齐 stepsPerEpoch
        if (args.outputDir && args.outputName) {
          const outDir = isAbsolute(args.outputDir) ? args.outputDir : resolve(cwd || process.cwd(), args.outputDir)
          try {
            for (const e of readdirSync(outDir, { withFileTypes: true })) {
              const cp = parseCkptName(e.name, args.outputName)
              if (!cp || cp.kind !== 'weights') continue
              const meta = readSafetensorsMeta(join(outDir, e.name))
              const ms = Number(meta?.metadata?.ss_steps), me = Number(meta?.metadata?.ss_epoch)
              if (Number.isFinite(ms) && Number.isFinite(me) && ms > 0 && me > 0) { stepsPerEpoch = Math.round(ms / me); break }
            }
          } catch { /* ignore */ }
        }
        if (stepsPerEpoch) steps = epoch * stepsPerEpoch
      }
    } else {
      // resume 指向文件（权重）
      const m = readSafetensorsMeta(p)
      const ms = Number(m?.metadata?.ss_steps), me = Number(m?.metadata?.ss_epoch)
      if (Number.isFinite(ms) && ms > 0) steps = ms
      if (Number.isFinite(me) && me > 0) epoch = me
      if (steps != null && epoch != null && epoch > 0) stepsPerEpoch = Math.round(steps / epoch)
    }
  } catch { /* ignore */ }
  return { path: p, steps, epoch, stepsPerEpoch }
}

/**
 * 初始命令已含 --resume <state> 时修正训练预算：
 * musubi-tuner 的 --resume 只恢复权重/优化器状态，不会跳过已完成步数（loop 从 epoch 0 开始）。
 * 若命令写的是 --max_train_epochs E（原意“续训到 E 个 epoch”），换算为 --max_train_steps (E*stepsPerEpoch - 已完成步数)。
 */
export function adjustInitialResumeCommand({ command, cwd = null } = {}) {
  const args = parseTrainArgs(command)
  if (!args.resume || !args.isMusubiTrain) return { command, adjusted: false, note: null, resumeState: null }
  const info = inspectResumeState({ command, cwd })
  if (!info || info.steps == null) return { command, adjusted: false, note: null, resumeState: info }
  const stepsPerEpoch = info.stepsPerEpoch
    || (args.maxTrainEpochs && info.steps && info.epoch ? Math.round(info.steps / info.epoch) : null)
  let totalSteps = null
  let remaining = null
  if (args.maxTrainEpochs && stepsPerEpoch) {
    totalSteps = args.maxTrainEpochs * stepsPerEpoch
    remaining = totalSteps - info.steps
  } else if (args.maxTrainSteps) {
    // 已有 max_train_steps 视作剩余预算（不自动改写）
    totalSteps = info.steps + args.maxTrainSteps
    remaining = args.maxTrainSteps
  }
  if (remaining == null) return { command, adjusted: false, note: null, resumeState: info }
  if (remaining <= 0) {
    return { command, adjusted: false, note: `resume state 已完成 ${info.steps}/${totalSteps} 步，无剩余训练量`, resumeState: info, totalSteps, remainingSteps: 0, progressBase: info.steps }
  }
  let next = setFlagValue(command, '--max_train_epochs', null)
  next = setFlagValue(next, '--max_train_steps', null, { numeric: true })
  next = setFlagValue(next, '--max_train_steps', String(remaining), { numeric: true })
  return {
    command: next,
    adjusted: true,
    note: `检测到 --resume 状态已完成 ${info.steps} 步（共 ${totalSteps} 步目标），musubi-tuner 不会自动跳过已完成步数，已改写为 --max_train_steps ${remaining}`,
    resumeState: info,
    totalSteps,
    remainingSteps: remaining,
    progressBase: info.steps,
    progressBaseEpochs: info.epoch ?? 0,
  }
}

/** 为 musubi 训练命令自动补“可暂停”的定期步级检查点参数（不覆盖用户已写的 --save_every_n_steps）。 */
export function augmentCheckpointArgs(cmd, { everySteps = 20, keep = 1 } = {}) {
  const args = parseTrainArgs(cmd)
  if (!args.isMusubiTrain || !args.outputDir || !args.outputName) return { command: cmd, added: [] }
  if (!args.maxTrainEpochs && !args.maxTrainSteps) return { command: cmd, added: [] }
  if (args.saveEveryNSteps != null || hasFlag(cmd, '--save_every_n_steps')) return { command: cmd, added: [] }
  const n = Math.max(1, Math.round(Number(everySteps) || 20))
  const k = Math.max(1, Math.round(Number(keep) || 1))
  let next = setFlagValue(cmd, '--save_every_n_steps', String(n), { numeric: true })
  if (!hasFlag(cmd, '--save_last_n_steps')) next = setFlagValue(next, '--save_last_n_steps', String(k), { numeric: true })
  return { command: next, added: ['--save_every_n_steps', String(n), ...(hasFlag(cmd, '--save_last_n_steps') ? [] : ['--save_last_n_steps', String(k)])] }
}

function replaceTokens(value, tokens) {
  let s = String(value)
  for (const [k, v] of Object.entries(tokens)) {
    s = s.split(`{${k}}`).join(v === null || v === undefined ? '' : String(v))
  }
  return s
}

/**
 * 规划恢复命令：根据暂停时保存的 checkpoint 生成续跑命令 + 进度基准。
 * 返回 { strategy: 'state'|'weights'|'restart'|'custom'|'completed', command, progressBase, totalSteps, remainingSteps, note }
 */
export function buildResumePlan({ command, checkpoint = null, totalSteps = null, overrideCommand = null, cwd = null } = {}) {
  const original = Array.isArray(command) ? command.slice() : command
  const atk = readAiToolkitConfig(original, cwd)
  const total = totalSteps ?? checkpoint?.totalSteps ?? atk?.totalSteps ?? null
  const baseSteps = checkpoint?.steps ?? 0
  const baseEpoch = checkpoint?.epoch ?? 0
  if (overrideCommand) {
    const tokens = {
      checkpoint: checkpoint?.kind && checkpoint.kind !== 'none' ? checkpoint.path : '',
      step: baseSteps ?? '',
      epoch: baseEpoch ?? '',
      totalSteps: total ?? '',
      remainingSteps: checkpoint?.kind && checkpoint.kind !== 'none' && total != null ? Math.max(1, total - baseSteps) : '',
    }
    let next
    if (Array.isArray(overrideCommand)) next = overrideCommand.map((x) => replaceTokens(x, tokens))
    else if (Array.isArray(original) && isShellWrapped(original)) next = [original[0], original[1], replaceTokens(overrideCommand, tokens)]
    else next = [replaceTokens(overrideCommand, tokens)]
    return { strategy: 'custom', command: next, progressBase: checkpoint?.kind && checkpoint.kind !== 'none' ? baseSteps : 0, totalSteps: total, remainingSteps: total != null ? Math.max(0, total - (checkpoint?.steps ?? 0)) : null, checkpoint, note: '使用自定义 resumeCommand 续跑' }
  }
  if (!checkpoint || checkpoint.kind === 'none' || checkpoint.steps == null) {
    return { strategy: 'restart', command: original, progressBase: 0, totalSteps: total, remainingSteps: total, checkpoint, note: '未找到可用检查点：恢复将从该步骤开头重新执行（暂停前进度已记录，但无法续算）' }
  }
  // 1.10.4：ai-toolkit（run.py + YAML 配置）原生断点续跑——保持同一配置/输出目录，启动时自动加载最新检查点 + optimizer.pt，
  //          进度条显示绝对步数（600→6000），所以 progressBase=0、resumedFrom=checkpoint.steps。
  if (atk) {
    const totalN = total ?? atk.totalSteps ?? null
    const remainingN = totalN != null ? totalN - checkpoint.steps : null
    if (remainingN != null && remainingN <= 0) {
      return { strategy: 'completed', command: original, progressBase: 0, resumedFrom: checkpoint.steps, totalSteps: totalN, remainingSteps: 0, checkpoint, note: `检查点已完成 ${checkpoint.steps}/${totalN} 步，无需继续训练` }
    }
    return {
      strategy: 'native', command: original, progressBase: 0, resumedFrom: checkpoint.steps, totalSteps: totalN, remainingSteps: remainingN, checkpoint,
      note: `原生断点续跑：输出目录 ${atk.outputDir} 已有检查点 ${basename(checkpoint.path)}（已完成 ${checkpoint.steps}${totalN != null ? `/${totalN}` : ''} 步）；保持同一配置与输出目录，${atk.name} 启动时会自动加载最新检查点与 optimizer.pt 从第 ${checkpoint.steps} 步继续`,
    }
  }
  const args = parseTrainArgs(original)
  const isTrain = args.isMusubiTrain && args.outputDir && args.outputName && (args.maxTrainEpochs || args.maxTrainSteps)
  if (!isTrain || total == null) {
    return { strategy: 'restart', command: original, progressBase: 0, totalSteps: total, remainingSteps: total, checkpoint, note: '该命令未识别到可续跑的检查点参数（或无法确定总步数）：恢复将从该步骤开头重新执行' }
  }
  const remaining = total - checkpoint.steps
  if (remaining <= 0) {
    return { strategy: 'completed', command: original, progressBase: total, totalSteps: total, remainingSteps: 0, checkpoint, note: `检查点已完成 ${checkpoint.steps}/${total} 步，无需继续训练` }
  }
  let next = original.slice()
  next = setFlagValue(next, '--max_train_epochs', null)
  next = setFlagValue(next, '--max_train_steps', null, { numeric: true })
  let strategy
  if (checkpoint.kind === 'state') {
    next = setFlagValue(next, '--resume', checkpoint.path)
    strategy = 'state'
  } else {
    next = setFlagValue(next, '--resume', null)
    next = setFlagValue(next, '--network_weights', checkpoint.path)
    strategy = 'weights'
  }
  next = setFlagValue(next, '--max_train_steps', String(remaining), { numeric: true })
  const label = strategy === 'state' ? 'state 状态（含优化器/调度器）' : '权重检查点（优化器状态重置）'
  return {
    strategy,
    command: next,
    progressBase: checkpoint.steps,
    totalSteps: total,
    remainingSteps: remaining,
    checkpoint,
    note: `从${label} ${basename(checkpoint.path)} 续跑：已完成 ${checkpoint.steps}/${total} 步，剩余 ${remaining} 步（--max_train_steps ${remaining}）`,
  }
}

/** 从日志文本里解析最后一条 tqdm 进度（暂停时记录进度快照用）。 */
export function parseLastProgress(text) {
  const lines = String(text ?? '').replace(/\r/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)
  // 1.10.5：兼容 tqdm 刚起步的 `600/6000 [00:00<?, ?it/s]`（恢复续跑首步尚无速率采样）
  const re = /(\d+)\/(\d+)\s*\[([0-9:?]+)<([0-9:?]+),\s*([0-9.]+|\?)\s*(s\/it|it\/s|s\/step)([^\]]*)\]/
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = re.exec(lines[i])
    if (!m) continue
    const extra = (m[7] ?? '').replace(/^,\s*/, '').trim()
    const lossM = /(?:avr_loss|loss)=([0-9.]+)/.exec(extra)
    const rawRate = Number(m[5])
    const secPerIt = !Number.isFinite(rawRate) ? null : (m[6] === 'it/s' && rawRate > 0 ? Math.round((1 / rawRate) * 100) / 100 : rawRate)
    const clockToSec = (v) => {
      const parts = String(v ?? '').split(':').map(Number)
      return parts.length && parts.every(Number.isFinite) ? parts.reduce((a, n) => a * 60 + n, 0) : null
    }
    return {
      current: Number(m[1]), total: Number(m[2]), elapsed: m[3], eta: m[4],
      elapsedSec: clockToSec(m[3]), etaSec: clockToSec(m[4]),
      secPerIt, rateUnit: m[6], extra: extra || null,
      loss: lossM ? Number(lossM[1]) : null,
      pending: !Number.isFinite(rawRate),
      lastLine: lines[i].slice(-260),
    }
  }
  const lastLine = lines.length ? lines[lines.length - 1] : null
  return lastLine ? { current: null, total: null, lastLine: lastLine.slice(-260) } : null
}

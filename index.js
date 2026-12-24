/**
 * dsh-voice-hints
 *
 * Companion to the official read-aloud bundle. It watches the durable session
 * log and the approval/question waterfalls, synthesizes a very short cue with
 * the official `textToSpeech` registry, caches fixed cues locally, and plays it
 * on the local Windows audio device.
 *
 * Completion summaries may use a small auxiliary model call on the current
 * session route. It never writes to the session log or uses third-party TTS.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-voice-hints'
export const inject = ['textToSpeech', 'webServer', 'llm']

export const TEXT_MAX_CHARS = 120
export const CACHE_LIMIT_BYTES = 16 * 1024 * 1024
const CACHE_VERSION = 1
const VOICE_SUMMARY_MARKER = '【语音摘要】'

export const DEFAULTS = Object.freeze({
  enabled: true,
  announceApproval: true,
  announceQuestion: true,
  announceCompletion: true,
  notifyCompletion: true,
  announceError: true,
  completionMode: 'digest',
  summaryMaxChars: 48,
  maxDurationSeconds: 20,
  volume: 0.8,
  delayMs: 600,
  voice: '',
  approvalText: '有个操作需要你授权，请看一下。',
  questionText: '有个问题需要你选择，请看一下。',
  completionText: '任务完成了。',
  errorText: '这轮任务出错了，请看一下。',
  cacheEnabled: true,
})

const BOOLEAN_KEYS = [
  'enabled',
  'announceApproval',
  'announceQuestion',
  'announceCompletion',
  'notifyCompletion',
  'announceError',
  'cacheEnabled',
]
const TEXT_KEYS = ['approvalText', 'questionText', 'completionText', 'errorText']
const NUMBER_KEYS = {
  volume: [0, 1, false],
  summaryMaxChars: [8, 200, true],
  maxDurationSeconds: [1, 30, false],
  delayMs: [0, 5000, true],
}
const COMPLETION_MODES = ['digest', 'first', 'fixed', 'off']

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

function pickString(value, fallback) {
  return typeof value === 'string' ? value : fallback
}

function pickText(value, fallback) {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  return text ? text.slice(0, TEXT_MAX_CHARS) : fallback
}

function pickBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function pickNumber(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, number))
}

/** Clamp a software volume to the 0..1 range used by the PCM scaler. */
export function clampVolume(value, fallback = DEFAULTS.volume) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(1, Math.max(0, number))
}

/** The 0..100 integer shown in the settings panel and spoken in previews. */
export function volumePercent(volume) {
  return Math.round(clampVolume(volume) * 100)
}

/** Convert 0..100 into the Chinese reading used by the spoken preview. */
export function chinesePercent(value) {
  const digits = '零一二三四五六七八九'
  const number = Math.max(0, Math.min(100, Math.round(Number.isFinite(value) ? value : 0)))
  if (number === 100) return '一百'
  if (number < 10) return digits[number]
  const tens = Math.floor(number / 10)
  const ones = number % 10
  if (tens === 1) return `十${ones ? digits[ones] : ''}`
  return `${digits[tens]}十${ones ? digits[ones] : ''}`
}

/** The exact sentence the volume preview button reads. */
export function previewCue(volume) {
  return `当前音量百分之${chinesePercent(volumePercent(volume))}。`
}

/** Per-profile file that stores settings independently of Cordis config. */
export function voiceHintsSettingsPath() {
  const profileDir = process.env.DSH_PROFILE_DIR
    || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop')
  return join(profileDir, 'voice-hints.json')
}

/** Per-profile directory containing raw PCM files keyed by text, voice and provider. */
export function voiceHintsCacheDir() {
  return join(dirname(voiceHintsSettingsPath()), 'voice-hints-cache')
}

export function readStoredSettings(file) {
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored
  } catch {
    // Missing or malformed state falls back to the plugin config.
  }
  return {}
}

export function readStoredVolume(file) {
  const stored = readStoredSettings(file)
  if (stored && typeof stored.volume === 'number' && Number.isFinite(stored.volume)) {
    return clampVolume(stored.volume)
  }
  return undefined
}

async function writeStoredSettings(file, settings) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

export function isLoopbackRequest(req) {
  const address = req && req.socket && req.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function readJsonBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, 'request body too large'))
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(httpError(400, 'invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Fill every option so a partial or missing config is always safe. */
export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const mode = c.completionMode
  const completionMode = COMPLETION_MODES.includes(mode)
    ? mode
    : mode === 'summary'
      ? 'digest'
      : DEFAULTS.completionMode
  return {
    enabled: pickBoolean(c.enabled, DEFAULTS.enabled),
    announceApproval: pickBoolean(c.announceApproval, DEFAULTS.announceApproval),
    announceQuestion: pickBoolean(c.announceQuestion, DEFAULTS.announceQuestion),
    announceCompletion: pickBoolean(c.announceCompletion, DEFAULTS.announceCompletion),
    notifyCompletion: pickBoolean(c.notifyCompletion, DEFAULTS.notifyCompletion),
    announceError: pickBoolean(c.announceError, DEFAULTS.announceError),
    completionMode,
    summaryMaxChars: Math.round(pickNumber(c.summaryMaxChars, DEFAULTS.summaryMaxChars, 8, 200)),
    maxDurationSeconds: pickNumber(c.maxDurationSeconds, DEFAULTS.maxDurationSeconds, 1, 30),
    volume: pickNumber(c.volume, DEFAULTS.volume, 0, 1),
    delayMs: Math.round(pickNumber(c.delayMs, DEFAULTS.delayMs, 0, 5000)),
    voice: pickString(c.voice, DEFAULTS.voice).trim(),
    approvalText: pickText(c.approvalText, DEFAULTS.approvalText),
    questionText: pickText(c.questionText, DEFAULTS.questionText),
    completionText: pickText(c.completionText, DEFAULTS.completionText),
    errorText: pickText(c.errorText, DEFAULTS.errorText),
    cacheEnabled: pickBoolean(c.cacheEnabled, DEFAULTS.cacheEnabled),
  }
}

/** Validate a partial settings update from the local settings panel. */
export function parseSettingsPatch(body, availableVoices = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'settings must be a JSON object')
  }
  const patch = {}
  for (const key of BOOLEAN_KEYS) {
    if (body[key] === undefined) continue
    if (typeof body[key] !== 'boolean') throw httpError(400, `${key} must be a boolean`)
    patch[key] = body[key]
  }
  if (body.completionMode !== undefined) {
    if (!COMPLETION_MODES.includes(body.completionMode)) {
      throw httpError(400, 'completionMode is not supported')
    }
    patch.completionMode = body.completionMode
  }
  for (const key of TEXT_KEYS) {
    if (body[key] === undefined) continue
    if (typeof body[key] !== 'string') throw httpError(400, `${key} must be a string`)
    const text = body[key].trim()
    if (text.length > TEXT_MAX_CHARS) {
      throw httpError(400, `${key} must be at most ${TEXT_MAX_CHARS} characters`)
    }
    patch[key] = text
  }
  if (body.voice !== undefined) {
    if (typeof body.voice !== 'string') throw httpError(400, 'voice must be a string')
    const voice = body.voice.trim()
    if (voice && !availableVoices.includes(voice)) {
      throw httpError(400, 'voice is not offered by the current speech provider')
    }
    patch.voice = voice
  }
  for (const [key, [min, max, integer]] of Object.entries(NUMBER_KEYS)) {
    if (body[key] === undefined) continue
    const value = body[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw httpError(400, `${key} must be a number`)
    }
    if (integer && !Number.isInteger(value)) throw httpError(400, `${key} must be an integer`)
    if (value < min || value > max) throw httpError(400, `${key} must be between ${min} and ${max}`)
    patch[key] = value
  }
  return patch
}

/** Pull visible text out of one assistant message, ignoring reasoning/tool blocks. */
export function assistantText(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** True when the message is an intermediate step that calls tools. */
export function hasToolCall(message) {
  return Boolean(message && Array.isArray(message.content)
    && message.content.some(block => block && block.type === 'tool-call'))
}

function plainText(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。！？；：、])/g, '$1')
    .trim()
}

function truncateSpoken(text, maxChars) {
  if (text.length <= maxChars) return text
  let cut = text.slice(0, maxChars)
  const boundary = Math.max(
    cut.lastIndexOf('，'),
    cut.lastIndexOf('、'),
    cut.lastIndexOf(','),
    cut.lastIndexOf('；'),
    cut.lastIndexOf(';'),
  )
  if (boundary >= Math.floor(maxChars * 0.5)) cut = cut.slice(0, boundary)
  return `${cut.replace(/[，、,；;:：\s]+$/, '')}…`
}

/** Remove formatting and wrapper words from a model-written summary. */
export function cleanSpokenSummary(text) {
  if (typeof text !== 'string') return ''
  let summary = plainText(text)
  summary = summary.replace(/^["“”'‘’]+|["“”'‘’]+$/g, '').trim()
  summary = summary.replace(/^(?:语音摘要|摘要|总结|概括|结论|答)\s*[:：]\s*/, '')
  summary = summary.replace(/^["“”'‘’]+|["“”'‘’]+$/g, '').trim()
  return summary
}

/**
 * Fit a summary into maxChars without cutting a sentence in half. Returns an
 * empty string when even the first sentence is too long.
 */
export function fitSpokenSummary(text, maxChars) {
  const clean = cleanSpokenSummary(text)
  if (!clean) return ''
  if (clean.length <= maxChars) return clean
  const sentences = clean.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? []
  let out = ''
  for (const sentence of sentences) {
    if ((out + sentence).length > maxChars) break
    out += sentence
  }
  return out.trim()
}

/** Turn a complete summary into the sentence read by the completion cue. */
export function buildSpokenSummaryCue(summary) {
  if (typeof summary !== 'string' || !summary.trim()) return ''
  const clean = summary.trim()
  const lead = /[?？]\s*$/.test(clean) ? '请看一下：' : '完成了：'
  return `${lead}${clean}`
}

/**
 * Read the dedicated `【语音摘要】` line written by the assistant at the end
 * of a final reply. This is the genuine short summary for completion cues.
 */
export function extractVoiceSummary(text) {
  if (typeof text !== 'string') return ''
  const lines = text.split(/\r?\n/)
  let summary = ''
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(
      /^\s*(?:[-*+>]\s*)?(?:\*\*)?【语音摘要】(?:\*\*)?\s*[:：]?\s*(.*)$/,
    )
    if (!match) continue
    let rest = match[1]
    if (!rest.trim() && index + 1 < lines.length) rest = lines[index + 1]
    const cleaned = plainText(rest)
    if (cleaned) summary = cleaned
  }
  return summary
}

/**
 * Turn a final reply into a short spoken line. Markdown, code fences and URLs
 * are dropped; the first sentence is preferred, then a hard character cap.
 */
export function summarizeReply(text, maxChars = 36) {
  if (typeof text !== 'string') return ''
  let s = plainText(text)
  if (!s) return ''
  const first = s.match(/^(.{1,120}?[。！？!?；;\.])/)
  if (first) s = first[1]
  return truncateSpoken(s, maxChars).trim()
}

/**
 * Build a synchronous completion cue. `digest` uses the assistant's
 * `【语音摘要】` line when it fits, otherwise the fixed completion sentence;
 * the host's model-generated summary is added asynchronously by `apply`.
 * `first` keeps the old first-sentence behavior; `fixed` and `off` are explicit.
 */
export function completionCue(text, config) {
  if (config.completionMode === 'fixed') return config.completionText
  if (config.completionMode === 'off') return ''
  if (config.completionMode === 'digest') {
    const digest = extractVoiceSummary(text)
    if (digest) {
      const summary = fitSpokenSummary(digest, config.summaryMaxChars)
      if (summary) return buildSpokenSummaryCue(summary)
    }
    return config.completionText
  }
  const summary = summarizeReply(text, config.summaryMaxChars)
  if (!summary) return config.completionText
  return buildSpokenSummaryCue(summary)
}

/** Stable cache key: exact spoken text + resolved voice + provider + sample rate. */
export function cacheKey(spec, text) {
  const provider = spec.provider.info
  return createHash('sha256')
    .update(JSON.stringify({
      v: CACHE_VERSION,
      provider: provider.id,
      voice: spec.voice,
      sampleRate: provider.audio.sampleRate,
      text,
    }))
    .digest('hex')
}

export async function readCachedPcm(cacheDir, key) {
  const file = join(cacheDir, `${key}.pcm`)
  try {
    const pcm = await readFile(file)
    if (pcm.length === 0 || pcm.length % 2 !== 0) {
      await unlink(file).catch(() => {})
      return undefined
    }
    const now = new Date()
    await utimes(file, now, now).catch(() => {})
    return pcm
  } catch (error) {
    if (error?.code !== 'ENOENT') return undefined
    return undefined
  }
}

export async function writeCachedPcm(cacheDir, key, pcm) {
  await mkdir(cacheDir, { recursive: true })
  const file = join(cacheDir, `${key}.pcm`)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, pcm)
  await rename(temporary, file)
  await pruneCache(cacheDir)
}

export async function pruneCache(cacheDir, limitBytes = CACHE_LIMIT_BYTES) {
  let entries
  try {
    entries = await readdir(cacheDir, { withFileTypes: true })
  } catch {
    return
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.pcm')) continue
    const file = join(cacheDir, entry.name)
    try {
      const info = await stat(file)
      files.push({ file, size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      // A concurrent clear may have removed it already.
    }
  }
  files.sort((left, right) => left.mtimeMs - right.mtimeMs)
  let total = files.reduce((sum, file) => sum + file.size, 0)
  for (const file of files) {
    if (total <= limitBytes) break
    try {
      await unlink(file.file)
      total -= file.size
    } catch {
      // Ignore files that disappeared while pruning.
    }
  }
}

export async function cacheStats(cacheDir, enabled = true, limitBytes = CACHE_LIMIT_BYTES) {
  let entries = 0
  let bytes = 0
  try {
    const listing = await readdir(cacheDir, { withFileTypes: true })
    for (const entry of listing) {
      if (!entry.isFile() || !entry.name.endsWith('.pcm')) continue
      try {
        const info = await stat(join(cacheDir, entry.name))
        entries += 1
        bytes += info.size
      } catch {
        // Ignore files that disappeared while counting.
      }
    }
  } catch {
    // A missing cache directory simply means nothing is cached yet.
  }
  return { enabled, entries, bytes, limitBytes }
}

export async function clearCache(cacheDir) {
  await rm(cacheDir, { recursive: true, force: true })
}

/** Wrap 16-bit little-endian PCM in a canonical RIFF/WAVE header. */
export function pcmToWav(pcm, sampleRate, channels = 1, bitsPerSample = 16) {
  const bytesPerSample = bitsPerSample / 8
  const dataSize = pcm.length
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28)
  header.writeUInt16LE(channels * bytesPerSample, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, pcm])
}

/** Scale signed 16-bit little-endian samples in software; 1 keeps the original level. */
export function scalePcm16(pcm, volume) {
  if (volume >= 1) return pcm
  const out = Buffer.alloc(pcm.length)
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    const sample = Math.round(pcm.readInt16LE(offset) * volume)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), offset)
  }
  return out
}

function isSubagentSession(session) {
  const header = session && session.header
  if (!header) return false
  return header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS>} [rawConfig]
 * @param {{ playWav?: (file: string) => Promise<void>, notify?: (title: string, body: string) => void | Promise<void> }} [runtime] test seam
 */
export function apply(ctx, rawConfig = {}, runtime = {}) {
  const log = ctx.logger('voice-hints')
  const settingsFile = voiceHintsSettingsPath()
  const cacheDir = voiceHintsCacheDir()

  function voiceInfo() {
    try {
      const snapshot = ctx.textToSpeech.snapshot()
      const provider = snapshot.providers.find(item => item.id === snapshot.selected)
      if (!provider) return { voices: [], defaultVoice: '' }
      const voices = (Array.isArray(provider.voices) ? provider.voices : []).map(id => ({
        id,
        label: id === 'stella' ? 'Stella（女声）' : id === 'tide' ? 'Tide（男声）' : id,
      }))
      return { voices, defaultVoice: typeof provider.voice === 'string' ? provider.voice : '' }
    } catch {
      return { voices: [], defaultVoice: '' }
    }
  }

  const initial = normalizeConfig({ ...rawConfig, ...readStoredSettings(settingsFile) })
  if (initial.voice && !voiceInfo().voices.some(voice => voice.id === initial.voice)) initial.voice = ''
  let config = initial

  let disposed = false
  let activeChild = null
  let activeNotifyChild = null
  let queueDepth = 0
  let queue = Promise.resolve()
  let saveChain = Promise.resolve()
  const lifetime = new AbortController()
  /** Last final assistant text per session; bounded to avoid unbounded growth. */
  const lastReply = new Map()
  const lastRoute = new Map()
  const completionJobs = new Map()
  const MAX_REPLIES = 200
  const MAX_ROUTES = 200

  function updateConfig(patch) {
    const run = saveChain.then(async () => {
      const next = normalizeConfig({ ...config, ...patch })
      await writeStoredSettings(settingsFile, next)
      config = next
      return next
    })
    saveChain = run.catch(() => {})
    return run
  }

  function remember(sessionId, text) {
    if (!text) return
    if (lastReply.has(sessionId)) lastReply.delete(sessionId)
    lastReply.set(sessionId, text)
    while (lastReply.size > MAX_REPLIES) {
      const oldest = lastReply.keys().next().value
      lastReply.delete(oldest)
    }
  }

  function rememberRoute(sessionId, route) {
    if (!route || !route.provider || !route.model) return
    if (lastRoute.has(sessionId)) lastRoute.delete(sessionId)
    lastRoute.set(sessionId, route)
    while (lastRoute.size > MAX_ROUTES) {
      const oldest = lastRoute.keys().next().value
      lastRoute.delete(oldest)
    }
  }

  function notifyCompletion(summary) {
    if (!config.notifyCompletion || !summary || disposed) return
    const title = /[?？]\s*$/.test(summary) ? 'DSH 任务等待确认' : 'DSH 任务完成'
    if (typeof runtime.notify === 'function') {
      try {
        const result = runtime.notify(title, summary)
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch (error) {
        log.warn(`desktop notification failed: ${error?.message ?? error}`)
      }
      return
    }
    if (process.platform !== 'win32') return
    try {
      if (activeNotifyChild) activeNotifyChild.kill()
      const script = [
        "$ErrorActionPreference='SilentlyContinue'",
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$notify=New-Object System.Windows.Forms.NotifyIcon',
        '$notify.Icon=[System.Drawing.SystemIcons]::Information',
        '$notify.Visible=$true',
        '$notify.BalloonTipTitle=$env:VOICE_HINTS_TITLE',
        '$notify.BalloonTipText=$env:VOICE_HINTS_BODY',
        '$notify.ShowBalloonTip(6000)',
        'Start-Sleep -Seconds 7',
        '$notify.Visible=$false',
        '$notify.Dispose()',
      ].join('; ')
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, VOICE_HINTS_TITLE: title, VOICE_HINTS_BODY: summary },
      })
      activeNotifyChild = child
      child.once('error', (error) => {
        if (activeNotifyChild === child) activeNotifyChild = null
        log.warn(`desktop notification failed: ${error?.message ?? error}`)
      })
      child.once('exit', () => {
        if (activeNotifyChild === child) activeNotifyChild = null
      })
    } catch (error) {
      log.warn(`desktop notification failed: ${error?.message ?? error}`)
    }
  }

  async function requestModelSummary(source, route, maxChars, signal, previous = '') {
    const call = await ctx.llm.prepareCall(
      { provider: route.provider, model: route.model, maxTokens: 320 },
      signal,
      (controls, model) => {
        const effort = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts[0] : undefined
        const id = typeof effort === 'string' ? effort : effort?.id
        return id ? { ...controls, reasoningEffort: id } : controls
      },
    )
    const instructions = [
      '你是语音播报摘要助手。请把用户最终看到的回复压缩成一句适合语音播报的中文摘要。',
      `要求：只输出摘要正文，不要任何前缀、引号、Markdown、代码或“摘要：”；必须是一句或两句完整的自然口语，绝不能使用省略号截断；严格不超过 ${maxChars} 个汉字；优先保留最终结论、完成结果和下一步；如果回复是在提问或请求确认，保留这个问题；不要编造回复中没有的事实。`,
      previous ? `上一版摘要过长，请把它压缩到 ${maxChars} 个汉字以内，保留完整句子：${previous}` : '',
    ].filter(Boolean).join('\n')
    const messages = [{ role: 'user', content: [{ type: 'text', text: source.slice(0, 8000) }] }]
    let text = ''
    for await (const chunk of call.stream({ ...call.config, system: instructions, messages, signal })) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk.type === 'finish' && chunk.reason?.kind !== 'stop') {
        throw new Error(`summary model finished with ${chunk.reason?.kind ?? 'unknown'}`)
      }
    }
    return text
  }

  async function summarizeWithModel(source, route, maxChars, signal) {
    const first = cleanSpokenSummary(await requestModelSummary(source, route, maxChars, signal))
    if (!first) throw new Error('summary model returned no text')
    if (first.length <= maxChars) return first
    const second = cleanSpokenSummary(await requestModelSummary(source, route, maxChars, signal, first))
    return second || first
  }

  async function announceCompletion(sessionId, source, route) {
    const previous = completionJobs.get(sessionId)
    if (previous) previous.abort()
    const controller = new AbortController()
    completionJobs.set(sessionId, controller)
    const abort = () => controller.abort()
    lifetime.signal.addEventListener('abort', abort, { once: true })
    let summary = ''
    try {
      if (source && route && ctx.llm && typeof ctx.llm.prepareCall === 'function') {
        summary = await summarizeWithModel(source, route, config.summaryMaxChars, controller.signal)
      }
    } catch (error) {
      if (!disposed && !controller.signal.aborted) {
        log.warn(`completion summary failed; using fallback: ${error?.message ?? error}`)
      }
    } finally {
      lifetime.signal.removeEventListener('abort', abort)
      if (completionJobs.get(sessionId) === controller) completionJobs.delete(sessionId)
    }
    if (disposed || controller.signal.aborted) return
    if (!config.enabled || !config.announceCompletion || config.completionMode === 'off') return
    if (summary) {
      const complete = cleanSpokenSummary(summary)
      if (complete) {
        notifyCompletion(complete)
        enqueue(buildSpokenSummaryCue(complete), 'completion', { keepWhole: true })
        return
      }
    }
    const cue = completionCue(source, config)
    if (!cue) return
    notifyCompletion(cue.replace(/^(?:完成了|请看一下)：/, ''))
    enqueue(cue, 'completion', { keepWhole: true, cache: cue === config.completionText })
  }

  function playWav(file) {
    return new Promise((resolve, reject) => {
      if (disposed) return resolve()
      const escaped = file.replace(/'/g, "''")
      const script = `$ErrorActionPreference='Stop'; $p=New-Object System.Media.SoundPlayer '${escaped}'; $p.Load(); $p.PlaySync(); $p.Dispose()`
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
        windowsHide: true,
        stdio: 'ignore',
      })
      activeChild = child
      child.once('error', (error) => {
        if (activeChild === child) activeChild = null
        reject(error)
      })
      child.once('exit', (code, signal) => {
        if (activeChild === child) activeChild = null
        if (disposed || code === 0) resolve()
        else reject(new Error(`audio player exited with code=${code} signal=${signal ?? 'none'}`))
      })
    })
  }

  async function speak(text, level = config.volume, options = {}) {
    if (disposed) return { played: false, cached: false }
    const clean = text.replace(/\s+/g, ' ').trim()
    if (!clean) return { played: false, cached: false }
    const snapshot = ctx.textToSpeech.snapshot()
    const selected = snapshot.providers.find(item => item.id === snapshot.selected)
    if (!selected) {
      log.warn('no selected speech provider; cue skipped')
      return { played: false, cached: false }
    }
    let spec
    try {
      spec = ctx.textToSpeech.resolve({ text: clean, ...(config.voice ? { voice: config.voice } : {}) })
    } catch (error) {
      log.warn(`speech resolve failed: ${error?.message ?? error}`)
      return { played: false, cached: false }
    }

    const key = cacheKey(spec, clean)
    let cached = false
    let pcm
    const useCache = options.cache === true && config.cacheEnabled
    if (useCache) {
      pcm = await readCachedPcm(cacheDir, key)
      if (pcm) cached = true
    }

    if (!pcm) {
      const availability = spec.provider.availability?.snapshot?.() ?? { phase: 'ready' }
      if (availability.phase !== 'ready') {
        log.warn(`speech provider is ${availability.phase}; cue skipped`)
        return { played: false, cached: false }
      }
      const chunks = []
      const callAbort = new AbortController()
      const abortCall = () => callAbort.abort(new Error('voice cues plugin disposed'))
      lifetime.signal.addEventListener('abort', abortCall, { once: true })
      try {
        for await (const chunk of ctx.textToSpeech.synthesize(spec, callAbort.signal)) {
          chunks.push(Buffer.from(chunk))
        }
      } finally {
        lifetime.signal.removeEventListener('abort', abortCall)
      }
      pcm = Buffer.concat(chunks)
      if (pcm.length === 0) {
        log.warn('speech provider returned no audio; cue skipped')
        return { played: false, cached: false }
      }
      if (useCache) {
        try {
          await writeCachedPcm(cacheDir, key, pcm)
        } catch (error) {
          log.warn(`could not cache speech audio: ${error?.message ?? error}`)
        }
      }
    }

    const sampleRate = spec.provider.info.audio.sampleRate
    const maxBytes = Math.floor(sampleRate * 2 * config.maxDurationSeconds)
    // AI summaries are allowed to run longer than maxDurationSeconds: the
    // setting caps ordinary cues, but a summary must never be cut mid-sentence.
    const clipped = options.keepWhole || pcm.length <= maxBytes ? pcm : pcm.subarray(0, maxBytes)
    const levelled = scalePcm16(clipped, clampVolume(level))
    const file = join(tmpdir(), `dsh-voice-hints-${process.pid}-${Date.now()}-${randomUUID()}.wav`)
    await writeFile(file, pcmToWav(levelled, sampleRate))
    try {
      const play = typeof runtime.playWav === 'function' ? runtime.playWav : playWav
      await play(file)
    } finally {
      await unlink(file).catch(() => {})
    }
    return { played: !disposed, cached, text: clean }
  }

  function schedule(text, reason, level, options = {}) {
    if (disposed) return Promise.resolve({ played: false, cached: false })
    const clean = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
    if (!clean) return Promise.resolve({ played: false, cached: false })
    if (queueDepth >= 4) {
      log.warn(`voice cue queue is full; dropped ${reason} cue`)
      return Promise.resolve({ played: false, cached: false })
    }
    queueDepth += 1
    const task = queue
      .then(() => speak(clean, level, options))
      .catch((error) => {
        if (!disposed) log.warn(`voice cue failed (${reason}): ${error?.message ?? error}`)
        return { played: false, cached: false }
      })
      .finally(() => {
        queueDepth -= 1
      })
    queue = task.then(() => undefined)
    return task
  }

  function enqueue(text, reason, options = {}) {
    if (!config.enabled || disposed) return
    void schedule(text, reason, undefined, options)
  }

  async function statePayload() {
    const info = voiceInfo()
    return {
      ok: true,
      volume: config.volume,
      percent: volumePercent(config.volume),
      text: previewCue(config.volume),
      settings: { ...config },
      defaults: { ...DEFAULTS },
      voices: info.voices,
      defaultVoice: info.defaultVoice,
      cache: await cacheStats(cacheDir, config.cacheEnabled),
      textMaxChars: TEXT_MAX_CHARS,
    }
  }

  function parseVolume(body) {
    if (!body || typeof body.volume !== 'number' || !Number.isFinite(body.volume)
      || body.volume < 0 || body.volume > 1) {
      throw httpError(400, 'volume must be a number between 0 and 1')
    }
    return clampVolume(body.volume)
  }

  ctx.on('session/event', (session, event) => {
    if (disposed) return
    if (event.type === 'request/header') {
      const route = event.data?.header?.config
      if (route?.provider && route?.model) rememberRoute(session.id, { provider: route.provider, model: route.model })
      return
    }
    if (event.type === 'request/context') {
      const route = event.data
      if (route?.provider && route?.model) rememberRoute(session.id, { provider: route.provider, model: route.model })
      return
    }
    if (!config.enabled || disposed) return
    if (event.type === 'turn/start') {
      const pending = completionJobs.get(session.id)
      if (pending) {
        pending.abort()
        completionJobs.delete(session.id)
      }
      lastReply.delete(session.id)
      return
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message
      if (message && !event.data?.interrupted && !hasToolCall(message)) {
        remember(session.id, assistantText(message))
      }
      return
    }
    if (event.type !== 'turn/end' || isSubagentSession(session)) return
    const reason = event.data?.reason?.kind
    if (reason === 'completed') {
      if (!config.announceCompletion || config.completionMode === 'off') return
      const source = lastReply.get(session.id) ?? ''
      if (config.completionMode === 'digest') {
        void announceCompletion(session.id, source, lastRoute.get(session.id))
        return
      }
      const cue = completionCue(source, config)
      if (!cue) return
      notifyCompletion(cue.replace(/^(?:完成了|请看一下)：/, ''))
      enqueue(cue, 'completion', { cache: cue === config.completionText })
    } else if (reason === 'error') {
      if (config.announceError) enqueue(config.errorText, 'error', { cache: true })
    }
  }, { prepend: true, global: true })

  // Wrap the waterfall without claiming it. A request that resolves quickly was
  // auto-answered and stays silent; one still pending after delayMs is waiting
  // for the user, so it earns a spoken cue.
  ctx.on('approval/request', async (_request, next) => {
    if (!config.enabled || disposed || !config.announceApproval) return next()
    let spoken = false
    const timer = setTimeout(() => {
      if (!spoken && !disposed) {
        spoken = true
        enqueue(config.approvalText, 'approval', { cache: true })
      }
    }, config.delayMs)
    try {
      return await next()
    } finally {
      clearTimeout(timer)
    }
  }, { prepend: true, global: true })

  ctx.on('user-questions/request', async (_request, next) => {
    if (!config.enabled || disposed || !config.announceQuestion) return next()
    let spoken = false
    const timer = setTimeout(() => {
      if (!spoken && !disposed) {
        spoken = true
        enqueue(config.questionText, 'question', { cache: true })
      }
    }, config.delayMs)
    try {
      return await next()
    } finally {
      clearTimeout(timer)
    }
  }, { prepend: true, global: true })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/voice-hints/state',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      sendJson(res, 200, await statePayload())
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/voice-hints/settings',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const patch = parseSettingsPatch(await readJsonBody(req), voiceInfo().voices.map(voice => voice.id))
        await updateConfig(patch)
        sendJson(res, 200, await statePayload())
      } catch (error) {
        log.warn(`voice hints settings failed: ${error?.message ?? error}`)
        const status = error?.status || 500
        sendJson(res, status, { ok: false, error: status === 500 ? 'failed to save settings' : error.message })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/voice-hints/preview',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const body = await readJsonBody(req)
        const level = body && body.volume !== undefined ? parseVolume(body) : config.volume
        let cue = previewCue(level)
        const customText = Boolean(body && body.text !== undefined)
        if (customText) {
          if (typeof body.text !== 'string') throw httpError(400, 'text must be a string')
          const clean = body.text.replace(/\s+/g, ' ').trim()
          if (!clean) throw httpError(400, 'text must not be empty')
          if (clean.length > TEXT_MAX_CHARS) {
            throw httpError(400, `text must be at most ${TEXT_MAX_CHARS} characters`)
          }
          cue = clean
        }
        if (body && body.volume !== undefined) await updateConfig({ volume: level })
        const result = await schedule(cue, 'preview', level, { cache: !customText })
        if (!result.played) {
          return sendJson(res, 503, {
            ok: false,
            error: 'speech provider is unavailable or busy',
            ...(await statePayload()),
          })
        }
        sendJson(res, 200, {
          ...(await statePayload()),
          cached: result.cached,
          previewText: result.text,
        })
      } catch (error) {
        log.warn(`voice hints preview failed: ${error?.message ?? error}`)
        const status = error?.status || 500
        sendJson(res, status, { ok: false, error: status === 500 ? 'preview failed' : error.message })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/voice-hints/cache/clear',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      try {
        await clearCache(cacheDir)
        sendJson(res, 200, await statePayload())
      } catch (error) {
        log.warn(`voice hints cache clear failed: ${error?.message ?? error}`)
        sendJson(res, 500, { ok: false, error: 'failed to clear cache' })
      }
    },
  }))

  ctx.effect(() => () => {
    disposed = true
    lifetime.abort(new Error('voice cues plugin disposed'))
    for (const job of completionJobs.values()) job.abort()
    completionJobs.clear()
    if (activeChild) {
      try {
        activeChild.kill()
      } catch {
        // The child may already have exited.
      }
    }
    if (activeNotifyChild) {
      try {
        activeNotifyChild.kill()
      } catch {
        // The notification process may already have exited.
      }
    }
  })

  if (config.enabled) log.info('voice hints ready')
}

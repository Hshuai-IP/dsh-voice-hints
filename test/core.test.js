import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  apply,
  assistantText,
  buildSpokenSummaryCue,
  cacheKey,
  cacheStats,
  chinesePercent,
  clampVolume,
  clearCache,
  cleanSpokenSummary,
  completionCue,
  DEFAULTS,
  extractVoiceSummary,
  fitSpokenSummary,
  hasToolCall,
  isLoopbackRequest,
  normalizeConfig,
  parseSettingsPatch,
  pcmToWav,
  previewCue,
  pruneCache,
  readCachedPcm,
  readStoredSettings,
  readStoredVolume,
  scalePcm16,
  summarizeReply,
  TEXT_MAX_CHARS,
  volumePercent,
  writeCachedPcm,
} from '../index.js'

function withTempProfile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-hints-test-'))
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = dir
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (previous === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    })
}

function fakeSpec(overrides = {}) {
  const info = { id: 'deepseek', audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16 } }
  return {
    provider: { info, ...overrides.provider },
    text: '测试文本',
    voice: overrides.voice || 'stella',
  }
}

function createFakeSpeech(options = {}) {
  const state = { calls: 0, texts: [], voices: [], fail: false }
  const provider = {
    id: 'deepseek',
    voice: 'stella',
    voices: ['stella', 'tide'],
    info: { id: 'deepseek', audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16 } },
    availability: { snapshot: () => ({ phase: state.fail ? 'unavailable' : 'ready' }) },
  }
  const tts = {
    snapshot: () => ({ selected: 'deepseek', providers: [provider] }),
    resolve: (request) => ({ provider, text: request.text, voice: request.voice || provider.voice }),
    synthesize: async function* (spec) {
      state.calls += 1
      state.texts.push(spec.text)
      state.voices.push(spec.voice)
      if (state.fail) throw new Error('speech unavailable')
      yield Buffer.alloc(options.audioBytes ?? 4800, 1)
    },
  }
  return { tts, state, provider }
}

function createPluginHarness(tts) {
  const routes = new Map()
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    on: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    textToSpeech: tts,
  }
  return { ctx, routes, listeners, cleanups }
}

function createRequest(method, body, remoteAddress = '127.0.0.1') {
  const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(payload)
  req.method = method
  req.socket = { remoteAddress }
  req.headers = {}
  return req
}

function createResponse() {
  return {
    headersSent: false,
    status: undefined,
    headers: undefined,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(chunk) {
      if (chunk) this.body += chunk.toString()
    },
  }
}

async function callRoute(route, method, body, remoteAddress = '127.0.0.1') {
  const res = createResponse()
  await route.handler(createRequest(method, body, remoteAddress), res)
  return { status: res.status, json: JSON.parse(res.body) }
}

function createPlayer() {
  const played = []
  const playWav = async (file) => {
    const bytes = readFileSync(file)
    played.push({ file, size: bytes.length, riff: bytes.toString('ascii', 0, 4), wave: bytes.toString('ascii', 8, 12) })
  }
  return { played, playWav }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('normalizeConfig fills defaults, clamps numbers, migrates legacy modes and limits text', () => {
  const config = normalizeConfig({ summaryMaxChars: 1, maxDurationSeconds: 99, delayMs: -4, volume: 3, completionMode: 'weird' })
  assert.equal(config.enabled, true)
  assert.equal(config.cacheEnabled, true)
  assert.equal(config.notifyCompletion, true)
  assert.equal(DEFAULTS.summaryMaxChars, 48)
  assert.equal(DEFAULTS.maxDurationSeconds, 20)
  assert.equal(config.summaryMaxChars, 8)
  assert.equal(config.maxDurationSeconds, 30)
  assert.equal(config.delayMs, 0)
  assert.equal(config.volume, 1)
  assert.equal(config.completionMode, 'digest')

  assert.equal(normalizeConfig({ completionMode: 'summary' }).completionMode, 'digest')
  for (const mode of ['digest', 'first', 'fixed', 'off']) {
    assert.equal(normalizeConfig({ completionMode: mode }).completionMode, mode)
  }
  const blank = normalizeConfig({ approvalText: '   ', errorText: 'x'.repeat(500), voice: '  tide  ' })
  assert.equal(blank.approvalText, DEFAULTS.approvalText)
  assert.equal(blank.errorText.length, TEXT_MAX_CHARS)
  assert.equal(blank.voice, 'tide')
})

test('parseSettingsPatch validates booleans, texts, voices, modes and numbers', () => {
  const patch = parseSettingsPatch({
    enabled: false,
    announceCompletion: false,
    notifyCompletion: true,
    completionMode: 'fixed',
    approvalText: '  请授权  ',
    voice: 'tide',
    volume: 0.25,
    summaryMaxChars: 20,
    maxDurationSeconds: 5,
    delayMs: 0,
    cacheEnabled: false,
    unknown: 'ignored',
  }, ['stella', 'tide'])
  assert.deepEqual(patch, {
    enabled: false,
    announceCompletion: false,
    notifyCompletion: true,
    cacheEnabled: false,
    completionMode: 'fixed',
    approvalText: '请授权',
    voice: 'tide',
    volume: 0.25,
    summaryMaxChars: 20,
    maxDurationSeconds: 5,
    delayMs: 0,
  })
  assert.equal(parseSettingsPatch({ questionText: '   ' }, ['stella']).questionText, '')
  assert.equal(parseSettingsPatch({ voice: '' }, ['stella']).voice, '')

  const rejects = [
    [null, /object/],
    [[], /object/],
    [{ enabled: 'yes' }, /boolean/],
    [{ completionMode: 'summary' }, /not supported/],
    [{ approvalText: 3 }, /string/],
    [{ approvalText: 'x'.repeat(TEXT_MAX_CHARS + 1) }, /at most/],
    [{ voice: 4 }, /string/],
    [{ voice: 'custom' }, /not offered/],
    [{ volume: '0.5' }, /number/],
    [{ volume: 1.5 }, /between/],
    [{ summaryMaxChars: 8.5 }, /integer/],
    [{ delayMs: -1 }, /between/],
  ]
  for (const [body, pattern] of rejects) {
    assert.throws(() => parseSettingsPatch(body, ['stella', 'tide']), (error) => {
      assert.equal(error.status, 400)
      assert.match(error.message, pattern)
      return true
    })
  }
})

test('assistantText reads only visible text blocks and hasToolCall detects tools', () => {
  const message = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'private' },
      { type: 'text', text: '完成了。' },
      { type: 'tool-call', id: 'x', name: 'read', arguments: '{}' },
    ],
  }
  assert.equal(assistantText(message), '完成了。')
  assert.equal(assistantText({ role: 'user', content: [{ type: 'text', text: 'no' }] }), '')
  assert.equal(hasToolCall(message), true)
  assert.equal(hasToolCall({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }), false)
})

test('summarizeReply strips markdown and keeps the first sentence short', () => {
  const summary = summarizeReply('## 结果\n\n已经完成 **构建**，并且 `npm test` 全部通过。后面还有很多说明。', 36)
  assert.equal(summary, '结果 已经完成 构建，并且 npm test 全部通过。')
  assert.ok(summary.length <= 36)
  const long = summarizeReply('这是一个非常非常长的句子，'.repeat(10), 20)
  assert.ok(long.length <= 21)
  assert.ok(long.endsWith('…'))
})

test('extractVoiceSummary reads a dedicated summary line and completionCue supports all modes', () => {
  assert.equal(extractVoiceSummary('说明\n【语音摘要】已经改好，测试全部通过。\n其他'), '已经改好，测试全部通过。')
  assert.equal(extractVoiceSummary('**【语音摘要】：** 修好了。'), '修好了。')
  assert.equal(extractVoiceSummary('- 【语音摘要】\n  下一行摘要'), '下一行摘要')
  assert.equal(extractVoiceSummary('正文提到【语音摘要】但不在行首。'), '')

  const digest = normalizeConfig({})
  assert.equal(
    completionCue('很多解释。\n【语音摘要】已经改好，12 项测试通过。', digest),
    '完成了：已经改好，12 项测试通过。',
  )
  assert.equal(completionCue('已经完成了。后面还有。', digest), DEFAULTS.completionText)
  assert.equal(completionCue('', digest), '任务完成了。')
  assert.equal(completionCue('任务已经完成。', normalizeConfig({ completionMode: 'fixed' })), '任务完成了。')
  assert.equal(completionCue('任务已经完成。', normalizeConfig({ completionMode: 'off' })), '')
  assert.equal(
    completionCue('先看第一句。【语音摘要】不应被读到。', normalizeConfig({ completionMode: 'first' })),
    '完成了：先看第一句。',
  )
  assert.equal(
    completionCue('需要你确认一下？', normalizeConfig({ completionMode: 'first' })),
    '请看一下：需要你确认一下？',
  )
  const tooLong = completionCue('【语音摘要】' + '很长的摘要'.repeat(30), normalizeConfig({ summaryMaxChars: 12 }))
  assert.equal(tooLong, DEFAULTS.completionText)
})

test('fitSpokenSummary keeps complete sentences and never uses an ellipsis', () => {
  assert.equal(fitSpokenSummary('第一句完成了。第二句也完成了。', 12), '第一句完成了。')
  assert.equal(fitSpokenSummary('这是一句非常非常长的摘要。', 8), '')
  assert.equal(fitSpokenSummary('摘要：已经修好。', 20), '已经修好。')
  assert.equal(cleanSpokenSummary('  “摘要：已经修好。”  '), '已经修好。')
  assert.equal(buildSpokenSummaryCue('需要你确认吗？'), '请看一下：需要你确认吗？')
})

test('pcmToWav, scalePcm16 and volume helpers behave as expected', () => {
  const wav = pcmToWav(Buffer.from([1, 2, 3, 4]), 24000)
  assert.equal(wav.length, 48)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(24), 24000)
  assert.equal(wav.readUInt32LE(40), 4)

  const pcm = Buffer.alloc(6)
  pcm.writeInt16LE(1000, 0)
  pcm.writeInt16LE(-1000, 2)
  pcm.writeInt16LE(32767, 4)
  const scaled = scalePcm16(pcm, 0.8)
  assert.equal(scaled.readInt16LE(0), 800)
  assert.equal(scaled.readInt16LE(2), -800)
  assert.equal(scaled.readInt16LE(4), 26214)
  assert.equal(scalePcm16(pcm, 1), pcm)

  assert.equal(clampVolume(-0.2), 0)
  assert.equal(clampVolume(1.4), 1)
  assert.equal(clampVolume(Number.NaN), 0.8)
  assert.equal(volumePercent(0.8), 80)
  assert.equal(volumePercent(0.805), 81)
  assert.equal(chinesePercent(0), '零')
  assert.equal(chinesePercent(10), '十')
  assert.equal(chinesePercent(15), '十五')
  assert.equal(chinesePercent(80), '八十')
  assert.equal(chinesePercent(100), '一百')
  assert.equal(previewCue(0.8), '当前音量百分之八十。')
  assert.equal(previewCue(0), '当前音量百分之零。')
  assert.equal(previewCue(1), '当前音量百分之一百。')
})

test('stored settings read legacy volume and malformed files safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-hints-stored-'))
  try {
    assert.deepEqual(readStoredSettings(join(dir, 'missing.json')), {})
    assert.equal(readStoredVolume(join(dir, 'missing.json')), undefined)
    const malformed = join(dir, 'malformed.json')
    writeFileSync(malformed, '{not json')
    assert.equal(readStoredVolume(malformed), undefined)
    const stored = join(dir, 'stored.json')
    writeFileSync(stored, JSON.stringify({ volume: 0.35 }))
    assert.equal(readStoredVolume(stored), 0.35)
    writeFileSync(stored, JSON.stringify({ volume: 4 }))
    assert.equal(readStoredVolume(stored), 1)
    writeFileSync(stored, JSON.stringify({ volume: 0.35, approvalText: '请授权' }))
    assert.equal(readStoredSettings(stored).approvalText, '请授权')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loopback detection only trusts local socket addresses', () => {
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '192.168.1.10' } }), false)
  assert.equal(isLoopbackRequest({}), false)
})

test('cache key is stable and includes provider, voice, sample rate and text but not volume', () => {
  const spec = fakeSpec()
  const key = cacheKey(spec, '请授权')
  assert.equal(key, cacheKey(fakeSpec(), '请授权'))
  assert.notEqual(key, cacheKey(spec, '请选择'))
  assert.notEqual(key, cacheKey(fakeSpec({ voice: 'tide' }), '请授权'))
  assert.notEqual(key, cacheKey(fakeSpec({ provider: { info: { id: 'other', audio: { sampleRate: 24000 } } } }), '请授权'))
  assert.notEqual(key, cacheKey(fakeSpec({ provider: { info: { id: 'deepseek', audio: { sampleRate: 16000 } } } }), '请授权'))
  assert.match(key, /^[0-9a-f]{64}$/)
})

test('cache files can be written, read, counted, pruned and cleared', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-hints-cache-'))
  try {
    assert.equal(await readCachedPcm(dir, 'missing'), undefined)
    await writeCachedPcm(dir, 'a', Buffer.alloc(100, 1))
    await writeCachedPcm(dir, 'b', Buffer.alloc(100, 2))
    await writeCachedPcm(dir, 'c', Buffer.alloc(100, 3))
    assert.deepEqual(await cacheStats(dir), { enabled: true, entries: 3, bytes: 300, limitBytes: 16 * 1024 * 1024 })

    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'a.pcm'), old, old)
    const older = new Date(Date.now() - 120_000)
    utimesSync(join(dir, 'b.pcm'), older, older)
    await pruneCache(dir, 200)
    assert.equal(existsSync(join(dir, 'b.pcm')), false)
    assert.equal(existsSync(join(dir, 'a.pcm')), true)
    assert.equal(existsSync(join(dir, 'c.pcm')), true)
    assert.deepEqual(await cacheStats(dir), { enabled: true, entries: 2, bytes: 200, limitBytes: 16 * 1024 * 1024 })

    writeFileSync(join(dir, 'bad.pcm'), Buffer.alloc(3, 1))
    assert.equal(await readCachedPcm(dir, 'bad'), undefined)
    assert.equal(existsSync(join(dir, 'bad.pcm')), false)
    assert.deepEqual(await readCachedPcm(dir, 'c'), Buffer.alloc(100, 3))

    await clearCache(dir)
    assert.equal(existsSync(dir), false)
    assert.deepEqual(await cacheStats(dir), { enabled: true, entries: 0, bytes: 0, limitBytes: 16 * 1024 * 1024 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings routes expose the new state, persist partial patches, validate input and serialize saves', async () => {
  await withTempProfile(async (dir) => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const first = createPluginHarness(speech.tts)
    const second = createPluginHarness(createFakeSpeech().tts)
    try {
      apply(first.ctx, { volume: 0.8, completionMode: 'summary' }, { playWav: player.playWav })
      const state = await callRoute(first.routes.get('/voice-hints/state'), 'GET')
      assert.equal(state.status, 200)
      assert.equal(state.json.ok, true)
      assert.equal(state.json.settings.completionMode, 'digest')
      assert.equal(state.json.settings.volume, 0.8)
      assert.equal(state.json.settings.cacheEnabled, true)
      assert.equal(state.json.textMaxChars, TEXT_MAX_CHARS)
      assert.equal(state.json.defaults.completionMode, 'digest')
      assert.equal(state.json.defaults.cacheEnabled, true)
      assert.deepEqual(state.json.voices, [
        { id: 'stella', label: 'Stella（女声）' },
        { id: 'tide', label: 'Tide（男声）' },
      ])
      assert.equal(state.json.defaultVoice, 'stella')
      assert.equal(state.json.cache.entries, 0)

      const saved = await callRoute(first.routes.get('/voice-hints/settings'), 'POST', {
        volume: 0.25,
        completionMode: 'fixed',
        announceCompletion: false,
        approvalText: '  请授权  ',
        voice: 'tide',
        summaryMaxChars: 20,
        cacheEnabled: false,
      })
      assert.equal(saved.status, 200)
      assert.equal(saved.json.settings.volume, 0.25)
      assert.equal(saved.json.settings.completionMode, 'fixed')
      assert.equal(saved.json.settings.announceCompletion, false)
      assert.equal(saved.json.settings.approvalText, '请授权')
      assert.equal(saved.json.settings.voice, 'tide')
      assert.equal(saved.json.settings.summaryMaxChars, 20)
      assert.equal(saved.json.settings.cacheEnabled, false)

      const file = JSON.parse(readFileSync(join(dir, 'voice-hints.json'), 'utf8'))
      assert.equal(file.volume, 0.25)
      assert.equal(file.voice, 'tide')
      assert.equal(file.completionMode, 'fixed')
      assert.equal(file.cacheEnabled, false)
      assert.equal(file.enabled, true)

      const blank = await callRoute(first.routes.get('/voice-hints/settings'), 'POST', { questionText: '   ' })
      assert.equal(blank.status, 200)
      assert.equal(blank.json.settings.questionText, DEFAULTS.questionText)

      const rejected = await callRoute(first.routes.get('/voice-hints/settings'), 'POST', { volume: 3 })
      assert.equal(rejected.status, 400)
      assert.equal(rejected.json.ok, false)
      assert.equal(JSON.parse(readFileSync(join(dir, 'voice-hints.json'), 'utf8')).volume, 0.25)

      const badVoice = await callRoute(first.routes.get('/voice-hints/settings'), 'POST', { voice: 'custom' })
      assert.equal(badVoice.status, 400)
      const badMode = await callRoute(first.routes.get('/voice-hints/settings'), 'POST', { completionMode: 'summary' })
      assert.equal(badMode.status, 400)
      const forbidden = await callRoute(first.routes.get('/voice-hints/settings'), 'POST', { volume: 0.1 }, '192.168.1.10')
      assert.equal(forbidden.status, 403)
      const wrongMethod = await callRoute(first.routes.get('/voice-hints/settings'), 'GET')
      assert.equal(wrongMethod.status, 405)

      const [one, two] = await Promise.all([
        callRoute(first.routes.get('/voice-hints/settings'), 'POST', { announceApproval: false }),
        callRoute(first.routes.get('/voice-hints/settings'), 'POST', { errorText: '出错了，请看一下。' }),
      ])
      assert.equal(one.status, 200)
      assert.equal(two.status, 200)
      const merged = await callRoute(first.routes.get('/voice-hints/state'), 'GET')
      assert.equal(merged.json.settings.announceApproval, false)
      assert.equal(merged.json.settings.errorText, '出错了，请看一下。')
      assert.equal(merged.json.settings.volume, 0.25)

      apply(second.ctx, { volume: 0.8 }, { playWav: player.playWav })
      const reloaded = await callRoute(second.routes.get('/voice-hints/state'), 'GET')
      assert.equal(reloaded.json.settings.volume, 0.25)
      assert.equal(reloaded.json.settings.voice, 'tide')
      assert.equal(reloaded.json.settings.completionMode, 'fixed')
      assert.equal(reloaded.json.settings.announceApproval, false)
    } finally {
      for (const cleanup of [...first.cleanups, ...second.cleanups]) cleanup()
    }
  })
})

test('preview route synthesizes, caches, reuses, respects voice/volume/cache settings and can clear cache', async () => {
  await withTempProfile(async (dir) => {
    const speech = createFakeSpeech({ audioBytes: 96000 })
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    try {
      apply(harness.ctx, { volume: 0.8, maxDurationSeconds: 1 }, { playWav: player.playWav })
      const route = harness.routes.get('/voice-hints/preview')

      const first = await callRoute(route, 'POST', { volume: 0.5 })
      assert.equal(first.status, 200)
      assert.equal(first.json.cached, false)
      assert.equal(first.json.previewText, '当前音量百分之五十。')
      assert.equal(first.json.percent, 50)
      assert.equal(first.json.settings.volume, 0.5)
      assert.equal(first.json.cache.entries, 1)
      assert.equal(speech.state.calls, 1)
      assert.equal(player.played.length, 1)
      assert.equal(player.played[0].riff, 'RIFF')
      assert.equal(player.played[0].wave, 'WAVE')
      assert.equal(player.played[0].size, 48044, 'audio should be clipped to maxDurationSeconds=1')

      const second = await callRoute(route, 'POST', { volume: 0.5 })
      assert.equal(second.status, 200)
      assert.equal(second.json.cached, true)
      assert.equal(speech.state.calls, 1, 'cache hit should not call synthesize again')
      assert.equal(player.played.length, 2)

      const third = await callRoute(route, 'POST', { volume: 0.25 })
      assert.equal(third.status, 200)
      assert.equal(third.json.cached, false)
      assert.equal(third.json.previewText, '当前音量百分之二十五。')
      assert.equal(speech.state.calls, 2)
      assert.equal(third.json.cache.entries, 2)

      const custom = await callRoute(route, 'POST', { volume: 0.25, text: '请授权' })
      assert.equal(custom.status, 200)
      assert.equal(custom.json.cached, false)
      assert.equal(custom.json.previewText, '请授权')
      assert.equal(speech.state.calls, 3)
      assert.equal(custom.json.cache.entries, 2)

      const customAgain = await callRoute(route, 'POST', { volume: 0.25, text: '请授权' })
      assert.equal(customAgain.json.cached, false)
      assert.equal(speech.state.calls, 4, 'arbitrary preview text is dynamic and must not be cached')

      const voiceChanged = await callRoute(harness.routes.get('/voice-hints/settings'), 'POST', { voice: 'tide' })
      assert.equal(voiceChanged.status, 200)
      const customTide = await callRoute(route, 'POST', { volume: 0.25, text: '请授权' })
      assert.equal(customTide.json.cached, false)
      assert.equal(speech.state.calls, 5)
      assert.equal(speech.state.voices.at(-1), 'tide')
      assert.equal(customTide.json.cache.entries, 2)

      const cacheOff = await callRoute(harness.routes.get('/voice-hints/settings'), 'POST', { cacheEnabled: false })
      assert.equal(cacheOff.status, 200)
      assert.equal(cacheOff.json.cache.enabled, false)
      assert.equal(cacheOff.json.cache.entries, 2)
      const noCache = await callRoute(route, 'POST', { volume: 0.25, text: '新的提示' })
      assert.equal(noCache.json.cached, false)
      assert.equal(speech.state.calls, 6)
      assert.equal(noCache.json.cache.entries, 2)
      const noCacheAgain = await callRoute(route, 'POST', { volume: 0.25, text: '新的提示' })
      assert.equal(noCacheAgain.json.cached, false)
      assert.equal(speech.state.calls, 7)

      const empty = await callRoute(route, 'POST', { text: '   ' })
      assert.equal(empty.status, 400)
      const tooLong = await callRoute(route, 'POST', { text: 'x'.repeat(TEXT_MAX_CHARS + 1) })
      assert.equal(tooLong.status, 400)
      const forbidden = await callRoute(route, 'POST', { text: '请授权' }, '10.0.0.8')
      assert.equal(forbidden.status, 403)
      const wrongMethod = await callRoute(route, 'GET')
      assert.equal(wrongMethod.status, 405)

      const cleared = await callRoute(harness.routes.get('/voice-hints/cache/clear'), 'POST', {})
      assert.equal(cleared.status, 200)
      assert.equal(cleared.json.cache.entries, 0)
      assert.equal(cleared.json.cache.bytes, 0)
      assert.equal(existsSync(join(dir, 'voice-hints-cache')), false)
      assert.equal(JSON.parse(readFileSync(join(dir, 'voice-hints.json'), 'utf8')).cacheEnabled, false)
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('completion event reads the 【语音摘要】 line and subagent or error events behave correctly', async () => {
  await withTempProfile(async () => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    try {
      apply(harness.ctx, { delayMs: 0 }, { playWav: player.playWav, notify: () => {} })
      const onEvent = harness.listeners.get('session/event')[0]
      const main = { id: 'main', header: { origin: 'main' } }
      onEvent(main, { type: 'turn/start' })
      onEvent(main, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '很多解释。\n【语音摘要】已经改好，12 项测试全部通过。' }] } },
      })
      onEvent(main, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await waitFor(() => speech.state.calls === 1)
      assert.equal(speech.state.texts[0], '完成了：已经改好，12 项测试全部通过。')

      const subagent = { id: 'sub', header: { origin: 'subagent' } }
      onEvent(subagent, { type: 'turn/start' })
      onEvent(subagent, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '【语音摘要】不应朗读。' }] } },
      })
      onEvent(subagent, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(speech.state.calls, 1)

      onEvent(main, { type: 'turn/end', data: { reason: { kind: 'error' } } })
      await waitFor(() => speech.state.calls === 2)
      assert.equal(speech.state.texts[1], DEFAULTS.errorText)
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('digest completion asks the session model for a complete summary and shows a notification', async () => {
  await withTempProfile(async () => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    const notifications = []
    const requests = []
    const replies = [
      '摘要：已经修好语音提示插件，所有测试全部通过，你可以打开设置页试听新的音量提示了，如果还有问题可以随时继续调整。',
      '已经修好语音提示插件，测试全部通过。',
    ]
    harness.ctx.llm = {
      prepareCall: async (config, signal, configure) => {
        const model = { reasoning: { efforts: [{ id: 'low' }] } }
        const controls = configure ? configure({ maxTokens: config.maxTokens }, model) : {}
        const resolved = { ...config, ...controls }
        return {
          config: resolved,
          stream: (options) => {
            requests.push({ config: resolved, options })
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: replies.shift() ?? '已经修好语音提示插件，测试全部通过。' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      },
    }
    try {
      apply(harness.ctx, { delayMs: 0 }, { playWav: player.playWav, notify: (title, body) => notifications.push({ title, body }) })
      const onEvent = harness.listeners.get('session/event')[0]
      const main = { id: 'main', header: { origin: 'main' } }
      onEvent(main, { type: 'request/header', data: { header: { config: { provider: 'test-provider', model: 'test-model' } } } })
      onEvent(main, { type: 'turn/start' })
      onEvent(main, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '很长的过程说明。' + '中间内容。'.repeat(40) + '最终结论：插件已经修好，所有测试通过。' }] } },
      })
      onEvent(main, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await waitFor(() => speech.state.calls === 1)
      assert.equal(speech.state.texts[0], '完成了：已经修好语音提示插件，测试全部通过。')
      assert.equal(notifications.length, 1)
      assert.equal(notifications[0].body, '已经修好语音提示插件，测试全部通过。')
      assert.match(notifications[0].title, /任务完成/)
      assert.equal(requests.length, 2)
      assert.equal(requests[0].config.provider, 'test-provider')
      assert.equal(requests[0].config.model, 'test-model')
      assert.equal(requests[0].config.reasoningEffort, 'low')
      assert.match(requests[0].options.system, /严格不超过 48 个汉字/)
      assert.match(requests[1].options.system, /上一版摘要过长/)
      assert.ok(requests[0].options.messages[0].content[0].text.includes('最终结论'))
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('digest completion plays the whole AI summary even when it exceeds maxDurationSeconds', async () => {
  await withTempProfile(async () => {
    // 96,000 bytes = 2 seconds of 24 kHz, 16-bit mono PCM.
    const speech = createFakeSpeech({ audioBytes: 96000 })
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    harness.ctx.llm = {
      prepareCall: async (config) => ({
        config,
        stream: () => (async function* () {
          yield { type: 'text-delta', index: 0, text: '已经修好语音提示插件，所有测试全部通过。' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }),
    }
    try {
      apply(harness.ctx, { delayMs: 0, maxDurationSeconds: 1, summaryMaxChars: 48 }, { playWav: player.playWav, notify: () => {} })
      const onEvent = harness.listeners.get('session/event')[0]
      const main = { id: 'main', header: { origin: 'main' } }
      onEvent(main, { type: 'request/header', data: { header: { config: { provider: 'test-provider', model: 'test-model' } } } })
      onEvent(main, { type: 'turn/start' })
      onEvent(main, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '最终结论：插件已经修好，所有测试通过。' }] } },
      })
      onEvent(main, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await waitFor(() => player.played.length === 1)
      assert.equal(speech.state.texts[0], '完成了：已经修好语音提示插件，所有测试全部通过。')
      assert.equal(player.played[0].size, 96044, 'AI summary audio must not be clipped at maxDurationSeconds=1')
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('digest completion never caches a dynamic AI summary', async () => {
  await withTempProfile(async (dir) => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    harness.ctx.llm = {
      prepareCall: async (config) => ({
        config,
        stream: () => (async function* () {
          yield { type: 'text-delta', index: 0, text: '已经修好语音提示插件，所有测试全部通过。' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }),
    }
    try {
      apply(harness.ctx, { delayMs: 0, cacheEnabled: true }, {
        playWav: player.playWav,
        notify: () => {},
      })
      const onEvent = harness.listeners.get('session/event')[0]
      const main = { id: 'main', header: { origin: 'main' } }
      const finish = () => {
        onEvent(main, { type: 'turn/start' })
        onEvent(main, {
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '最终结论：插件已经修好。' }] } },
        })
        onEvent(main, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      onEvent(main, { type: 'request/header', data: { header: { config: { provider: 'test-provider', model: 'test-model' } } } })
      finish()
      await waitFor(() => player.played.length === 1)
      assert.equal(speech.state.calls, 1)
      assert.equal((await cacheStats(join(dir, 'voice-hints-cache'))).entries, 0)

      finish()
      await waitFor(() => player.played.length === 2)
      assert.equal(speech.state.calls, 2, 'the dynamic summary must be synthesized again, not read from cache')
      assert.equal((await cacheStats(join(dir, 'voice-hints-cache'))).entries, 0)
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('digest completion never truncates an AI summary that exceeds summaryMaxChars', async () => {
  await withTempProfile(async () => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    const notifications = []
    const longSummary = '已经修好语音提示插件，并且全部测试都通过了，请打开设置页面试听新的音量提示，看看还有没有问题，如果还有问题可以继续调整。'
    assert.ok(longSummary.length > DEFAULTS.summaryMaxChars)
    harness.ctx.llm = {
      prepareCall: async (config) => ({
        config,
        stream: () => (async function* () {
          yield { type: 'text-delta', index: 0, text: longSummary }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }),
    }
    try {
      apply(harness.ctx, { delayMs: 0, summaryMaxChars: DEFAULTS.summaryMaxChars }, {
        playWav: player.playWav,
        notify: (title, body) => notifications.push({ title, body }),
      })
      const onEvent = harness.listeners.get('session/event')[0]
      const main = { id: 'main', header: { origin: 'main' } }
      onEvent(main, { type: 'request/header', data: { header: { config: { provider: 'test-provider', model: 'test-model' } } } })
      onEvent(main, { type: 'turn/start' })
      onEvent(main, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '最终结论：插件已经修好。' }] } },
      })
      onEvent(main, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await waitFor(() => player.played.length === 1)
      assert.equal(speech.state.texts[0], `完成了：${longSummary}`)
      assert.equal(notifications[0].body, longSummary)
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('digest completion falls back to the fixed sentence when the summary model fails', async () => {
  await withTempProfile(async () => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    const notifications = []
    harness.ctx.llm = {
      prepareCall: async () => {
        throw new Error('model unavailable')
      },
    }
    try {
      apply(harness.ctx, { delayMs: 0 }, { playWav: player.playWav, notify: (title, body) => notifications.push({ title, body }) })
      const onEvent = harness.listeners.get('session/event')[0]
      const main = { id: 'main', header: { origin: 'main' } }
      onEvent(main, { type: 'request/header', data: { header: { config: { provider: 'test-provider', model: 'test-model' } } } })
      onEvent(main, { type: 'turn/start' })
      onEvent(main, {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '第一句。第二句。' }] } },
      })
      onEvent(main, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      await waitFor(() => speech.state.calls === 1)
      assert.equal(speech.state.texts[0], DEFAULTS.completionText)
      assert.equal(notifications[0].body, DEFAULTS.completionText)
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('approval cue waits for delayMs and auto-resolved approvals stay silent', async () => {
  await withTempProfile(async () => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    try {
      apply(harness.ctx, { delayMs: 30 }, { playWav: player.playWav })
      const onApproval = harness.listeners.get('approval/request')[0]
      await onApproval({}, async () => 'auto')
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(speech.state.calls, 0)

      await onApproval({}, async () => {
        await new Promise(resolve => setTimeout(resolve, 60))
        return 'manual'
      })
      await waitFor(() => speech.state.calls === 1)
      assert.equal(speech.state.texts[0], DEFAULTS.approvalText)
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

test('fixed approval cues are cached and reused', async () => {
  await withTempProfile(async (dir) => {
    const speech = createFakeSpeech()
    const player = createPlayer()
    const harness = createPluginHarness(speech.tts)
    try {
      apply(harness.ctx, { delayMs: 0, cacheEnabled: true }, { playWav: player.playWav })
      const onApproval = harness.listeners.get('approval/request')[0]
      const manualApproval = async () => {
        await new Promise(resolve => setTimeout(resolve, 15))
        return 'manual'
      }
      await onApproval({}, manualApproval)
      await waitFor(() => player.played.length === 1)
      assert.equal(speech.state.calls, 1)
      assert.equal((await cacheStats(join(dir, 'voice-hints-cache'))).entries, 1)

      await onApproval({}, manualApproval)
      await waitFor(() => player.played.length === 2)
      assert.equal(speech.state.calls, 1, 'second fixed approval cue should hit the cache')
    } finally {
      for (const cleanup of harness.cleanups) cleanup()
    }
  })
})

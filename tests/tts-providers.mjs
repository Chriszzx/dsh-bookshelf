// Provider adapters are the only place that talks to a speech service. Pin the
// request shape and the error mapping here so a provider change cannot silently
// break playback in the browser.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEEPSEEK_TTS_URL, TtsError, sanitizeTtsSettings } from '../tts.js'

async function withService(t, { platform = process.platform, fetchImpl, run, resolveSecret, websocket } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bookshelf-tts-provider-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { createTtsService } = await import('../tts.js')
  const service = createTtsService({
    rootDir: root,
    platform,
    fetchImpl: fetchImpl || (async () => { throw new Error('unexpected fetch') }),
    run,
    resolveSecret: resolveSecret || (async () => ''),
    websocket,
    logger: { warn() {}, info() {}, error() {} },
  })
  await service.load()
  return { root, service }
}

test('deepseek sends the documented request and returns WAV bytes', async t => {
  const calls = []
  const { service } = await withService(t, {
    resolveSecret: async () => 'sk-test',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response(Buffer.from('RIFFwav'), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      })
    },
  })
  const result = await service.synthesize({ provider: 'deepseek', voice: 'tide', text: '你好。', speed: 1 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, DEEPSEEK_TTS_URL)
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: '你好。', voice_id: 'tide', format: 'wav' })
  assert.equal(result.mime, 'audio/wav')
  assert.equal(result.audio.toString(), 'RIFFwav')
  assert.equal(result.cached, false)
})

test('deepseek maps provider failures to actionable errors', async t => {
  const respond = (status, body) => async () => new Response(JSON.stringify({ error: { message: body } }), { status })
  for (const [status, expected] of [[400, 422], [429, 429], [503, 503], [401, 403]]) {
    const { service } = await withService(t, { resolveSecret: async () => 'sk', fetchImpl: respond(status, 'risk') })
    await assert.rejects(
      () => service.synthesize({ provider: 'deepseek', text: '测试。' }),
      error => error instanceof TtsError && error.status === expected,
    )
  }
  const { service } = await withService(t, { resolveSecret: async () => '', fetchImpl: respond(200, '') })
  await assert.rejects(
    () => service.synthesize({ provider: 'deepseek', text: '测试。' }),
    error => error instanceof TtsError && error.status === 403,
  )
})

test('openai-compatible provider builds the speech request from settings', async t => {
  let seen
  const { service } = await withService(t, {
    resolveSecret: async name => (name === 'openai' ? 'sk-openai' : ''),
    fetchImpl: async (url, init) => {
      seen = { url, body: JSON.parse(init.body), auth: init.headers.authorization }
      return new Response(Buffer.from('ID3mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    },
  })
  await service.updateSettings({
    provider: 'openai',
    openai: { baseUrl: 'https://api.siliconflow.cn/v1/', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'anna', format: 'mp3' },
  })
  const result = await service.synthesize({ provider: 'openai', voice: 'bella', text: 'Hello.', speed: 1.25 })
  assert.equal(seen.url, 'https://api.siliconflow.cn/v1/audio/speech')
  assert.equal(seen.auth, 'Bearer sk-openai')
  assert.deepEqual(seen.body, {
    model: 'FunAudioLLM/CosyVoice2-0.5B', input: 'Hello.', voice: 'bella', response_format: 'mp3', speed: 1.25,
  })
  assert.equal(result.mime, 'audio/mpeg')
  assert.equal(result.ext, '.mp3')
})

test('repeat requests hit the cache instead of the provider', async t => {
  let calls = 0
  const { service } = await withService(t, {
    resolveSecret: async () => 'sk',
    fetchImpl: async () => {
      calls += 1
      return new Response(Buffer.from('RIFFwav'), { status: 200 })
    },
  })
  const first = await service.synthesize({ provider: 'deepseek', text: '缓存命中。', speed: 1 })
  const second = await service.synthesize({ provider: 'deepseek', text: '缓存命中。', speed: 1 })
  assert.equal(calls, 1)
  assert.equal(first.cached, false)
  assert.equal(second.cached, true)
  assert.deepEqual([...second.audio], [...first.audio])
  // A different speed or voice is a different cache entry.
  await service.synthesize({ provider: 'deepseek', text: '缓存命中。', speed: 1.5 })
  await service.synthesize({ provider: 'deepseek', voice: 'tide', text: '缓存命中。', speed: 1 })
  assert.equal(calls, 3)
})

test('macos provider synthesises through say and cleans up', async t => {
  const commands = []
  const { root, service } = await withService(t, {
    platform: 'darwin',
    run: async (command, args) => {
      commands.push({ command, args })
      if (args[0] === '-v' && args[1] === '?') {
        return { stdout: 'Tingting (中文（中国大陆）)     zh_CN    # 你好！我叫婷婷。\nSamantha (English (US))  en_US  # Hello.\n' }
      }
      return { stdout: '' }
    },
  })
  const voices = await service.voices('macos')
  assert.equal(voices.length, 2)
  // The display name is the id because `say` reuses names across locales.
  assert.equal(voices[0].id, 'Tingting (中文（中国大陆）)')
  assert.equal(voices[0].lang, 'zh-CN')
  assert.equal(voices[1].id, 'Samantha (English (US))')
  assert.equal(voices[1].lang, 'en-US')
  assert.ok(commands.every(call => call.command === '/usr/bin/say'))

  // synthesize needs the file written by run; a second service does that.
  const { writeFile } = await import('node:fs/promises')
  const { createTtsService } = await import('../tts.js')
  const writer = createTtsService({
    rootDir: join(root, 'writer'),
    platform: 'darwin',
    run: async (command, args) => {
      const out = args[args.indexOf('-o') + 1]
      await writeFile(out, Buffer.from('RIFFwav'))
      commands.push({ command, args })
      return { stdout: '' }
    },
  })
  await writer.load()
  const result = await writer.synthesize({ provider: 'macos', voice: 'Tingting (中文（中国大陆）)', text: '你好。', speed: 1 })
  assert.equal(result.mime, 'audio/wav')
  assert.equal(result.audio.toString(), 'RIFFwav')
  const sayCall = commands.find(call => call.args.includes('-o'))
  assert.ok(sayCall.args.includes('--data-format=LEI16@22050'))
  assert.ok(sayCall.args.includes('Tingting (中文（中国大陆）)'), 'the locale-specific voice is spoken verbatim')
  assert.ok(sayCall.args.includes('-r'))
  assert.equal(sayCall.args[sayCall.args.length - 1], '你好。')
})

test('a missing macOS voice fails loudly instead of switching language', async t => {
  const calls = []
  const run = async (command, args) => {
    if (args[0] === '-v' && args[1] === '?') return { stdout: 'Tingting (中文（中国大陆）)  zh_CN  # 你好。\n' }
    calls.push(args)
    if (args.includes('-v')) throw new Error('Voice not found')
    const out = args[args.indexOf('-o') + 1]
    const { writeFile } = await import('node:fs/promises')
    await writeFile(out, Buffer.from('RIFFdefault'))
    return { stdout: '' }
  }
  const { service } = await withService(t, { platform: 'darwin', run })
  await assert.rejects(
    () => service.synthesize({ provider: 'macos', voice: 'NoSuchVoice (xx_XX)', text: '回退。', speed: 1 }),
    /本机语音合成失败/,
  )
  assert.equal(calls.length, 1, 'no silent fallback to the system voice')
})

test('edge provider drives the read-aloud websocket protocol', async t => {
  const sockets = []
  class FakeSocket {
    constructor(url, options) {
      this.url = url
      this.options = options
      this.sent = []
      this.closed = false
      sockets.push(this)
    }
    send(value) { this.sent.push(value) }
    close() { this.closed = true }
  }
  const { service } = await withService(t, { platform: 'linux', websocket: FakeSocket })
  const synth = service.synthesize({ provider: 'edge', voice: 'zh-CN-XiaoxiaoNeural', text: '你好。', speed: 1.25 })
  // The provider fetches a token and waits for settings before it opens the
  // socket; one macrotask is not enough under a loaded runner.
  const started = Date.now()
  while (sockets.length === 0 && Date.now() - started < 5000) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(sockets.length, 1)
  const socket = sockets[0]
  assert.ok(socket.url.startsWith('wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?'))
  assert.ok(socket.url.includes('Ocp-Apim-Subscription-Key='))
  assert.match(socket.url, /Sec-MS-GEC=[0-9A-F]{64}/)
  assert.match(socket.url, /Sec-MS-GEC-Version=1-/)
  assert.match(socket.url, /ConnectionId=[0-9a-f]{32}/)
  assert.equal(socket.options.headers.Origin, 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold')
  assert.ok(socket.options.headers['User-Agent'].includes('Edg/'))
  socket.onopen()
  assert.equal(socket.sent.length, 2)
  assert.ok(socket.sent[0].includes('Path:speech.config'))
  assert.ok(socket.sent[0].includes('audio-24khz-48kbitrate-mono-mp3'))
  assert.ok(socket.sent[0].includes('"wordBoundaryEnabled":"true"'))
  assert.ok(!socket.sent[0].includes('X-Timestamp'), 'the endpoint rejects a timestamp header')
  assert.ok(socket.sent[1].includes('Path:ssml'))
  assert.ok(socket.sent[1].includes('xml:lang="zh-CN"'))
  assert.ok(socket.sent[1].includes('name="zh-CN-XiaoxiaoNeural"'))
  assert.ok(socket.sent[1].includes('rate="+25%"'))
  assert.ok(socket.sent[1].includes('你好。'))
  const audio = Buffer.alloc(200, 7)
  socket.onmessage({ data: Buffer.concat([Buffer.from('X-RequestId:1\r\nPath:audio\r\n'), audio]) })
  socket.onmessage({ data: 'X-RequestId:1\r\nPath:turn.end\r\n\r\n' })
  const result = await synth
  assert.equal(result.mime, 'audio/mpeg')
  assert.equal(result.ext, '.mp3')
  assert.equal(result.audio.length, 200)
  assert.equal(result.audio[0], 7)
  assert.equal(socket.closed, true)
})

test('edge does not retry a removed voice', async t => {
  const sockets = []
  class FakeSocket {
    constructor() {
      this.closed = false
      this.sent = []
      sockets.push(this)
    }
    send(value) { this.sent.push(value) }
    close() { this.closed = true }
  }
  const { service } = await withService(t, { platform: 'linux', websocket: FakeSocket })
  const synth = service.synthesize({ provider: 'edge', voice: 'zh-CN-XiaoxiaoNeural', text: '你好。', speed: 1 })
  // The provider fetches a token and waits for settings before it opens the
  // socket; a single macrotask is not enough under a loaded test runner.
  const started = Date.now()
  while (sockets.length === 0 && Date.now() - started < 5000) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(sockets[0], 'edge socket was created')
  sockets[0].onclose({ code: 1007, reason: 'Unsupported voice' })
  await assert.rejects(() => synth, /Unsupported voice|1007/)
  assert.equal(sockets.length, 1)
})

test('edge gec token rolls over on a five minute window', async () => {
  const { edgeGecToken } = await import('../tts.js')
  const base = Date.UTC(2026, 10, 16, 12, 0, 0)
  assert.equal(edgeGecToken(base), edgeGecToken(base + 60_000))
  assert.notEqual(edgeGecToken(base), edgeGecToken(base + 6 * 60_000))
  assert.match(edgeGecToken(base), /^[0-9A-F]{64}$/)
})

test('windows system voices are listed and spoken through SAPI', async t => {
  const { writeFile } = await import('node:fs/promises')
  const commands = []
  const { service } = await withService(t, {
    platform: 'win32',
    run: async (command, args) => {
      commands.push({ command, args })
      const script = args[args.indexOf('-Command') + 1] || ''
      if (script.includes('GetInstalledVoices')) {
        return { stdout: JSON.stringify([
          { name: 'Microsoft Huihui Desktop', culture: 'zh-CN', gender: 'Female' },
          { name: 'Microsoft David Desktop', culture: 'en-US', gender: 'Male' },
        ]) }
      }
      const match = /SetOutputToWaveFile\('([^']+)'\)/.exec(script)
      if (match) await writeFile(match[1], Buffer.from('RIFFwindows'))
      return { stdout: '' }
    },
  })
  const voices = await service.voices('windows')
  assert.equal(voices.length, 2)
  assert.equal(voices[0].id, 'Microsoft Huihui Desktop')
  assert.equal(voices[0].lang, 'zh-CN')
  assert.equal(voices[1].lang, 'en-US')
  assert.ok(commands.every(call => call.command === 'powershell.exe'))

  const result = await service.synthesize({ provider: 'windows', voice: 'Microsoft Huihui Desktop', text: '你好。', speed: 1.5 })
  assert.equal(result.mime, 'audio/wav')
  assert.equal(result.audio.toString(), 'RIFFwindows')
  const sayScript = commands[commands.length - 1].args[commands.commands ? 0 : commands.length - 1]
})

test('the Windows provider only runs on Windows and carries the SAPI rate', async t => {
  const { writeFile } = await import('node:fs/promises')
  const scripts = []
  const { service } = await withService(t, {
    platform: 'win32',
    run: async (command, args) => {
      const script = args[args.indexOf('-Command') + 1] || ''
      scripts.push(script)
      const match = /SetOutputToWaveFile\('([^']+)'\)/.exec(script)
      if (match) await writeFile(match[1], Buffer.from('RIFFwindows'))
      return { stdout: '' }
    },
  })
  await service.synthesize({ provider: 'windows', voice: "Reader's voice", text: 'It sounded like a bell, didn\'t it?', speed: 0.5 })
  const script = scripts[scripts.length - 1]
  assert.ok(script.includes('SelectVoice(\'Reader\'\'s voice\')'), 'voice name is quoted safely')
  assert.ok(script.includes('$s.Rate = -5'), 'speed 0.5 maps to SAPI rate -5')
  assert.ok(script.includes('$s.Speak(\'It sounded like a bell, didn\'\'t it?\')'), 'text is quoted safely')

  const { service: darwinService } = await withService(t, { platform: 'darwin', run: async () => ({ stdout: '' }) })
  await assert.rejects(
    () => darwinService.synthesize({ provider: 'windows', voice: '', text: '你好。', speed: 1 }),
    /当前系统上不可用/,
  )
})

test('settings follow the platform when the saved provider is foreign', async t => {
  const { root } = await withService(t, { platform: 'darwin', run: async () => ({ stdout: '' }) })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(root, 'tts.json'), JSON.stringify({ settings: { provider: 'windows', voice: 'Microsoft Huihui Desktop' } }))
  const { createTtsService } = await import('../tts.js')
  const onWindows = createTtsService({ rootDir: root, platform: 'win32', run: async () => ({ stdout: '' }) })
  await onWindows.load()
  assert.equal(onWindows.getSettings().provider, 'windows')
  const onMac = createTtsService({ rootDir: root, platform: 'darwin', run: async () => ({ stdout: '' }) })
  await onMac.load()
  assert.equal(onMac.getSettings().provider, 'macos', 'a foreign provider falls back to the platform default')
  assert.equal(onMac.getSettings().voice, '')
})

test('local provider posts an OpenAI-compatible speech request', async t => {
  const calls = []
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return new Response(Buffer.from('RIFFwav'), { status: 200, headers: { 'content-type': 'audio/wav' } })
    },
  })
  // A trailing slash is accepted; the speech URL is built clean.
  await service.updateSettings({
    local: { baseUrl: 'http://127.0.0.1:8880/v1/', model: 'kokoro', voice: 'af_heart', format: 'wav' },
  })
  const result = await service.synthesize({ provider: 'local', voice: 'am_adam', text: '你好。', speed: 1.25 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:8880/v1/audio/speech')
  // A voice chosen from the engine list overrides the saved default.
  assert.deepEqual(calls[0].body, {
    model: 'kokoro', input: '你好。', voice: 'am_adam', response_format: 'wav', speed: 1.25,
  })
  // Local engines need no API key; no authorization header is invented.
  assert.equal(calls[0].headers.authorization, undefined)
  assert.equal(result.mime, 'audio/wav')
  assert.equal(result.ext, '.wav')

  // With no requested voice the saved engine voice is sent.
  await service.synthesize({ provider: 'local', text: '第二句。', speed: 1 })
  assert.equal(calls[1].body.voice, 'af_heart')
})

test('local provider forwards ref_audio/ref_text for clone engines', async t => {
  let body
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async (url, init) => {
      body = JSON.parse(init.body)
      return new Response(Buffer.from('ID3mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    },
  })
  await service.updateSettings({
    local: {
      preset: 'vllm-omni-qwen3',
      baseUrl: 'http://127.0.0.1:8091/v1',
      model: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      voice: 'vivian',
      format: 'mp3',
      refAudio: '/models/ref.wav',
      refText: '参考文本',
    },
  })
  const result = await service.synthesize({ provider: 'local', text: '克隆。', speed: 0.9 })
  assert.deepEqual(body, {
    model: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
    input: '克隆。',
    voice: 'vivian',
    response_format: 'mp3',
    speed: 0.9,
    ref_audio: '/models/ref.wav',
    ref_text: '参考文本',
  })
  assert.equal(result.ext, '.mp3')
  assert.equal(result.mime, 'audio/mpeg')
})

test('local provider wraps a raw PCM stream into a WAV container', async t => {
  const pcm = Buffer.alloc(100, 9)
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => new Response(pcm, { status: 200, headers: { 'content-type': 'audio/pcm' } }),
  })
  await service.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const result = await service.synthesize({ provider: 'local', text: '原始 PCM。', speed: 1 })
  assert.equal(result.ext, '.wav')
  assert.equal(result.mime, 'audio/wav')
  const audio = result.audio
  assert.equal(audio.length, 144, '44-byte header plus the samples')
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(audio.readUInt32LE(4), 36 + pcm.length, 'RIFF chunk size')
  assert.equal(audio.toString('ascii', 8, 12), 'WAVE')
  assert.equal(audio.toString('ascii', 12, 16), 'fmt ')
  assert.equal(audio.readUInt32LE(16), 16)
  assert.equal(audio.readUInt16LE(20), 1, 'PCM')
  assert.equal(audio.readUInt16LE(22), 1, 'mono')
  assert.equal(audio.readUInt32LE(24), 24000, 'sample rate comes from the preset')
  assert.equal(audio.readUInt32LE(28), 48000, 'byte rate')
  assert.equal(audio.readUInt16LE(32), 2, 'block align')
  assert.equal(audio.readUInt16LE(34), 16, 'bits per sample')
  assert.equal(audio.toString('ascii', 36, 40), 'data')
  assert.equal(audio.readUInt32LE(40), pcm.length, 'data chunk size')
  assert.deepEqual([...audio.subarray(44)], [...pcm])

  // The engine's own sample-rate header wins over the preset default, and a
  // container that already has a WAV header is never wrapped twice.
  const { service: headerService } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => new Response(Buffer.alloc(8), {
      status: 200,
      headers: { 'content-type': 'audio/pcm', 'x-sample-rate': '22050' },
    }),
  })
  await headerService.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const headerResult = await headerService.synthesize({ provider: 'local', text: '采样率。', speed: 1, cache: false })
  assert.equal(headerResult.audio.readUInt32LE(24), 22050)

  const { service: wavService } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => new Response(Buffer.from('RIFF____WAVEfmt '), { status: 200, headers: { 'content-type': 'audio/wav' } }),
  })
  await wavService.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const wavResult = await wavService.synthesize({ provider: 'local', text: '已经是 WAV。', speed: 1, cache: false })
  assert.equal(wavResult.audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wavResult.audio.length, 16, 'a WAV body is passed through untouched')
})

test('a real WAV served as octet-stream is passed through untouched', async t => {
  const wav = Buffer.from('RIFF____WAVEfmt ')
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => new Response(wav, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
  })
  await service.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const result = await service.synthesize({ provider: 'local', text: '伪装成裸流。', speed: 1 })
  assert.equal(result.ext, '.wav')
  assert.equal(result.mime, 'audio/wav')
  // The magic bytes win over the content type: no PCM header is invented.
  assert.equal(result.audio.length, wav.length)
  assert.deepEqual([...result.audio], [...wav])
})

test('a local engine serving binary audio keeps MPEG frames and real containers intact', async t => {
  const frame = Buffer.alloc(417)
  frame.set([0xff, 0xfb, 0x90, 0x00]) // MPEG-1 Layer III at 128 kb/s and 44.1 kHz.
  let bytes = Buffer.concat([frame, frame])
  const { service } = await withService(t, {
    fetchImpl: async () => new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }),
  })
  await service.updateSettings({ local: { preset: 'kokoro-fastapi', baseUrl: 'http://localhost/v1', model: 'test', format: 'mp3' } })
  const synthesize = () => service.synthesize({ provider: 'local', text: '格式检查。', cache: false })
  for (const format of ['mp3', 'wav']) {
    await service.updateSettings({ local: { format } })
    const result = await synthesize()
    assert.equal(result.mime, 'audio/mpeg')
    assert.equal(result.ext, '.mp3')
    assert.deepEqual(result.audio, bytes)
  }
  bytes = Buffer.from('RIFF____WAVEfmt ')
  await service.updateSettings({ local: { format: 'mp3' } })
  assert.equal((await synthesize()).mime, 'audio/wav')
  bytes = Buffer.alloc(100)
  bytes.set(frame.subarray(0, 4)) // Sync-like samples alone cannot identify an MP3.
  await service.updateSettings({ local: { format: 'wav' } })
  assert.deepEqual((await synthesize()).audio.subarray(44), bytes)
})

test('a local endpoint returning an HTTP 200 error page cannot pass the speech test or populate the cache', async t => {
  let type = 'text/html'
  const { service } = await withService(t, {
    fetchImpl: async () => new Response(Buffer.from('<html>Service dashboard</html>'), { headers: { 'content-type': type } }),
  })
  await service.updateSettings({ local: { preset: 'kokoro-fastapi', baseUrl: 'http://localhost/v1', model: 'test' } })
  for (type of ['text/html', 'application/json', 'application/octet-stream']) {
    await assert.rejects(service.synthesize({ provider: 'local', text: '错误页面。' }), { status: 502 })
  }
  assert.equal((await service.cache.stats()).entries, 0)
})

test('local provider reports the preset default voice when the engine is silent', async t => {
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8880') },
  })
  await service.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const fallback = await service.localVoices()
  assert.equal(fallback.source, 'default')
  assert.deepEqual(fallback.voices.map(voice => voice.id), ['af_heart'])
  assert.equal(fallback.voices[0].lang, '*')
})

test('local voice list comes from the engine endpoint when it answers', async t => {
  const urls = []
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async (url) => {
      urls.push(url)
      return new Response(JSON.stringify({ voices: ['af_heart', 'am_adam', 'af_heart'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await service.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const listed = await service.localVoices()
  assert.equal(urls[0], 'http://127.0.0.1:8880/v1/audio/voices')
  assert.equal(listed.source, 'endpoint')
  assert.deepEqual(listed.voices.map(voice => voice.id), ['af_heart', 'am_adam'])
})

test('local failures distinguish a stopped engine from a bad request', async t => {
  const { service } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => { throw new TypeError('fetch failed') },
  })
  await service.updateSettings({
    local: { baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  await assert.rejects(
    () => service.synthesize({ provider: 'local', text: '你好。', speed: 1 }),
    error => {
      assert.equal(error.status, 502)
      assert.match(error.message, /本地语音服务未启动或不可达（http:\/\/127\.0\.0\.1:8880\/v1）/)
      return true
    },
  )
  // The failure is recorded for the settings status line.
  const capabilities = await service.capabilities()
  assert.equal(capabilities.local.lastError.status, 502)
  assert.match(capabilities.local.lastError.message, /未启动/)
  assert.equal(capabilities.local.reachable, false)

  const { service: missing } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => new Response('not found', { status: 404 }),
  })
  await missing.updateSettings({ local: { baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' } })
  await assert.rejects(
    () => missing.synthesize({ provider: 'local', text: '你好。', speed: 1 }),
    /没有 \/audio\/speech 接口/,
  )

  const { service: silent } = await withService(t, {
    platform: 'linux',
    fetchImpl: async () => new Response(Buffer.alloc(0), { status: 200, headers: { 'content-type': 'audio/wav' } }),
  })
  await silent.updateSettings({ local: { baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' } })
  await assert.rejects(
    () => silent.synthesize({ provider: 'local', text: '你好。', speed: 1 }),
    /本地语音服务返回了空音频/,
  )
})

test('the first request after a settings change uses the cold-start timeout', async t => {
  let calls = 0
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    calls += 1
    const handler = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    if (init.signal.aborted) {
      handler()
      return
    }
    init.signal.addEventListener('abort', handler, { once: true })
  })
  const { service } = await withService(t, { platform: 'linux', fetchImpl })
  await service.updateSettings({
    local: {
      baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart',
      timeoutMs: 250, firstRequestTimeoutMs: 500,
    },
  })
  const coldStart = Date.now()
  await assert.rejects(() => service.synthesize({ provider: 'local', text: '第一句。', speed: 1 }), error => error.status === 504)
  const cold = Date.now() - coldStart
  const warmStart = Date.now()
  await assert.rejects(() => service.synthesize({ provider: 'local', text: '第二句。', speed: 1 }), error => error.status === 504)
  const warm = Date.now() - warmStart
  assert.ok(cold >= 450, `cold request waited for the first-request budget: ${cold}ms`)
  assert.ok(warm >= 220, `later request still waited for a timeout: ${warm}ms`)
  assert.ok(warm < cold, `later requests use the shorter timeout (${warm}ms < ${cold}ms)`)
  assert.equal(calls, 2, 'a timed-out request is not retried automatically')

  // Changing an engine field starts a new cold request (weights reload).
  await service.updateSettings({ local: { model: 'kokoro-v2' } })
  const reloadStart = Date.now()
  await assert.rejects(() => service.synthesize({ provider: 'local', text: '第三句。', speed: 1 }), error => error.status === 504)
  assert.ok(Date.now() - reloadStart >= 450, 'a settings change is cold again')
})

// The enlarged budget belongs to the first request *to a started engine*: a
// transport failure means the engine never answered, so the retry after the
// user starts it must be cold again. A timeout or an HTTP status proves the
// engine is up and keeps the short warm budget (rule 8: no automatic retry
// after a timeout, or the weights would load twice).
function answersAfter(delayMs, bytes = 'RIFF____WAVEfmt ') {
  return (url, init) => new Promise((resolve, reject) => {
    let timer = null
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    timer = setTimeout(() => {
      init.signal.removeEventListener('abort', onAbort)
      resolve(new Response(Buffer.from(bytes), { status: 200, headers: { 'content-type': 'audio/wav' } }))
    }, delayMs)
    init.signal.addEventListener('abort', onAbort, { once: true })
  })
}

// Never answers: only the provider's own timeout ends the request.
function silentTransport() {
  return (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
}

test('a transport failure does not consume the cold-start budget', async t => {
  let attempts = 0
  const fetchImpl = (url, init) => {
    attempts += 1
    // The shape node:fetch throws when nothing is listening on the port.
    if (attempts === 1) return Promise.reject(new TypeError('fetch failed'))
    return answersAfter(350)(url, init)
  }
  const { service } = await withService(t, { platform: 'linux', fetchImpl })
  await service.updateSettings({
    local: {
      baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart',
      timeoutMs: 250, firstRequestTimeoutMs: 900,
    },
  })
  await assert.rejects(
    () => service.synthesize({ provider: 'local', text: '引擎还没开。', speed: 1 }),
    error => error instanceof TtsError && error.status === 502,
  )
  // The user starts the engine now; loading its weights outlives the warm
  // timeout, so only the enlarged first-request budget can finish this retry.
  const result = await service.synthesize({ provider: 'local', text: '引擎已启动。', speed: 1 })
  assert.equal(attempts, 2, 'the failed request is not retried automatically')
  assert.equal(result.ext, '.wav')
  assert.equal(result.audio.length, 16, 'the retry survived past the warm timeout')
})

test('a timeout keeps the warm budget for the next request', async t => {
  const { service } = await withService(t, { platform: 'linux', fetchImpl: silentTransport() })
  await service.updateSettings({
    local: {
      baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart',
      timeoutMs: 250, firstRequestTimeoutMs: 1500,
    },
  })
  const coldStart = Date.now()
  await assert.rejects(
    () => service.synthesize({ provider: 'local', text: '首次超时。', speed: 1 }),
    error => error instanceof TtsError && error.status === 504,
  )
  assert.ok(Date.now() - coldStart >= 1300, 'the first request used the enlarged budget')
  const warmStart = Date.now()
  await assert.rejects(
    () => service.synthesize({ provider: 'local', text: '再次超时。', speed: 1 }),
    error => error instanceof TtsError && error.status === 504,
  )
  const warm = Date.now() - warmStart
  assert.ok(warm >= 200, `the retry still waited for a timeout: ${warm}ms`)
  // Had the timeout reset the marker, this request would sit on the 1500ms cold
  // budget; the wide margin keeps the assertion stable under a loaded runner.
  assert.ok(warm < 900, `a timed-out engine is not handed the cold budget again (${warm}ms)`)
})

test('an HTTP error keeps the warm budget for the next request', async t => {
  for (const status of [400, 503]) {
    let attempts = 0
    const fetchImpl = (url, init) => {
      attempts += 1
      // Any HTTP status proves the process answered, so the engine counts warm.
      if (attempts === 1) return new Response('overloaded', { status })
      return answersAfter(350)(url, init)
    }
    const { service } = await withService(t, { platform: 'linux', fetchImpl })
    await service.updateSettings({
      local: {
        baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart',
        timeoutMs: 250, firstRequestTimeoutMs: 900,
      },
    })
    await assert.rejects(
      () => service.synthesize({ provider: 'local', text: `服务返回 ${status}。`, speed: 1 }),
      error => error instanceof TtsError,
    )
    // The engine is up, just slower than the warm timeout: had the HTTP error
    // reset the budget, this request would have survived on the cold one.
    await assert.rejects(
      () => service.synthesize({ provider: 'local', text: `重试 ${status}。`, speed: 1 }),
      error => error instanceof TtsError && error.status === 504,
    )
    assert.equal(attempts, 2)
  }
})

test('the local provider is configured only when every required field is set', async t => {
  const { service } = await withService(t, { platform: 'linux' })
  const local = async () => (await service.capabilities()).providers.find(item => item.id === 'local')
  assert.equal((await local()).configured, false)
  await service.updateSettings({ local: { baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro' } })
  assert.equal((await local()).configured, false, 'a voice is required')
  await service.updateSettings({ local: { voice: 'af_heart' } })
  assert.equal((await local()).configured, true)
})

test('every provider is listed with language metadata and availability', async t => {
  const { service } = await withService(t, {
    platform: 'darwin',
    run: async (command, args) => {
      if (args[0] === '-v' && args[1] === '?') {
        return { stdout: 'Tingting (中文（中国大陆）)  zh_CN  # 你好。\nReed (德语（德国）)  de_DE  # Hallo.\nReed (英语（美国）)  en_US  # Hello.\n' }
      }
      return { stdout: '' }
    },
  })
  const capabilities = await service.capabilities()
  assert.deepEqual(capabilities.providers.map(item => item.id), ['macos', 'windows', 'edge', 'deepseek', 'openai', 'local'])
  assert.equal(capabilities.platform, 'darwin')
  assert.equal(capabilities.defaultProvider, 'macos')
  const macos = capabilities.providers.find(item => item.id === 'macos')
  assert.equal(macos.available, true)
  assert.equal(macos.voices.length, 3)
  assert.equal(new Set(macos.voices.map(voice => voice.id)).size, 3, 'Reed keeps one id per locale')
  const windows = capabilities.providers.find(item => item.id === 'windows')
  assert.equal(windows.available, false)
  const edge = capabilities.providers.find(item => item.id === 'edge')
  assert.equal(edge.available, true)
  assert.ok(edge.voices.length > 5)
  for (const provider of capabilities.providers) {
    for (const voice of provider.voices) {
      assert.equal(typeof voice.lang, 'string')
      assert.ok(voice.lang.length > 0)
    }
  }
})

test('rejects unknown providers and oversized or empty text', async t => {
  const { service } = await withService(t, { platform: 'darwin', run: async () => ({ stdout: '' }) })
  await assert.rejects(() => service.synthesize({ provider: 'nope', text: 'x' }), error => error.status === 400)
  await assert.rejects(() => service.synthesize({ provider: 'macos', text: '' }), error => error.status === 400)
  await assert.rejects(() => service.synthesize({ provider: 'macos', text: 'x'.repeat(1001) }), error => error.status === 413)
})

test('settings sanitisation clamps every field', () => {
  assert.deepEqual(sanitizeTtsSettings(undefined), {
    provider: 'macos', voice: '', speed: 1, autoPageTurn: true, autoVoice: true,
    deepseek: { voice: 'stella' },
    openai: { baseUrl: '', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'anna', format: 'mp3' },
    edge: { voice: '', pitch: 0 },
    local: {
      preset: 'custom', baseUrl: '', model: '', voice: '', format: 'wav',
      refAudio: '', refText: '', language: '', timeoutMs: 60000, firstRequestTimeoutMs: 120000,
    },
  })
  const cleaned = sanitizeTtsSettings({
    provider: 'nope', voice: '  ', speed: 9, autoPageTurn: 'no',
    deepseek: { voice: 'ghost' },
    openai: { baseUrl: 'ftp://x', model: '', voice: '', format: 'ogg' },
  })
  assert.equal(cleaned.provider, 'macos')
  assert.equal(cleaned.voice, '')
  assert.equal(cleaned.speed, 2)
  assert.equal(cleaned.autoPageTurn, true)
  assert.equal(cleaned.autoVoice, true)
  assert.equal(cleaned.deepseek.voice, 'stella')
  assert.equal(cleaned.openai.baseUrl, '')
  assert.equal(cleaned.openai.format, 'mp3')
  const trimmed = sanitizeTtsSettings({ openai: { baseUrl: 'https://example.com/v1///' } })
  assert.equal(trimmed.openai.baseUrl, 'https://example.com/v1')
})

test('legacy local endpoint/device fields migrate and are never written back', () => {
  const migrated = sanitizeTtsSettings({
    local: { endpoint: 'http://127.0.0.1:8000/v1/', model: 'piper', voice: 'x', device: 'gpu' },
  })
  assert.deepEqual(migrated.local, {
    preset: 'custom', baseUrl: 'http://127.0.0.1:8000/v1', model: 'piper', voice: 'x', format: 'wav',
    refAudio: '', refText: '', language: '', timeoutMs: 60000, firstRequestTimeoutMs: 120000,
  })
  assert.equal('endpoint' in migrated.local, false)
  assert.equal('device' in migrated.local, false)
  // The new field wins when a hand-edited file has both names.
  assert.equal(sanitizeTtsSettings({ local: { endpoint: 'http://a/v1', baseUrl: 'http://b/v1' } }).local.baseUrl, 'http://b/v1')
  const clamped = sanitizeTtsSettings({
    local: {
      preset: 'nope', format: 'ogg', timeoutMs: 1, firstRequestTimeoutMs: 10_000_000,
      refAudio: ' /models/ref.wav ', refText: '  参考 文本 ', language: 'zh-CN',
    },
  })
  assert.equal(clamped.local.preset, 'custom')
  assert.equal(clamped.local.format, 'wav')
  assert.equal(clamped.local.timeoutMs, 250)
  assert.equal(clamped.local.firstRequestTimeoutMs, 600000)
  assert.equal(clamped.local.refAudio, '/models/ref.wav')
  assert.equal(clamped.local.refText, '参考 文本')
  assert.equal(clamped.local.language, 'zh-CN')
})

test('a legacy local endpoint is migrated in the persisted settings', async t => {
  const { root, service } = await withService(t, { platform: 'darwin', run: async () => ({ stdout: '' }) })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(root, 'tts.json'), JSON.stringify({
    settings: { local: { endpoint: 'http://127.0.0.1:8000/v1', model: 'piper', voice: 'x', device: 'gpu' } },
  }))
  await service.load()
  assert.equal(service.getSettings().local.baseUrl, 'http://127.0.0.1:8000/v1')
  assert.equal('device' in service.getSettings().local, false)
  await service.updateSettings({ voice: 'nova' })
  const stored = JSON.parse(await readFile(join(root, 'tts.json'), 'utf8'))
  assert.equal(stored.settings.local.baseUrl, 'http://127.0.0.1:8000/v1')
  assert.equal('endpoint' in stored.settings.local, false, 'legacy endpoint is not written back')
  assert.equal('device' in stored.settings.local, false, 'the removed device field is not written back')
})

test('synthesised settings persist across a reload', async t => {
  const { root, service } = await withService(t, { platform: 'darwin', run: async () => ({ stdout: '' }) })
  await service.updateSettings({ provider: 'openai', voice: 'nova', speed: 1.5, autoPageTurn: false })
  const { createTtsService } = await import('../tts.js')
  const reopened = createTtsService({ rootDir: root, platform: 'darwin', run: async () => ({ stdout: '' }) })
  await reopened.load()
  assert.deepEqual(reopened.getSettings(), {
    provider: 'openai', voice: 'nova', speed: 1.5, autoPageTurn: false, autoVoice: true,
    deepseek: { voice: 'stella' },
    openai: { baseUrl: '', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'anna', format: 'mp3' },
    edge: { voice: '', pitch: 0 },
    local: {
      preset: 'custom', baseUrl: '', model: '', voice: '', format: 'wav',
      refAudio: '', refText: '', language: '', timeoutMs: 60000, firstRequestTimeoutMs: 120000,
    },
  })
})

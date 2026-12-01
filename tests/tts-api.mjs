// The read-aloud HTTP surface: the browser sends one sentence and gets audio
// bytes back; settings and secrets stay on the Host. Providers are injected so
// no test ever reaches a real speech service.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, mkdtemp, rmdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyTestHost as apply } from './helpers/host-context.mjs'

function makeRun() {
  return async (command, args) => {
    if (args[0] === '-v' && args[1] === '?') {
      return { stdout: 'Tingting (中文（中国大陆）)     zh_CN    # 你好！我叫婷婷。\nMeijia (中文（台湾）)  zh_TW  # 你好，我叫美佳。\n' }
    }
    const out = args[args.indexOf('-o') + 1]
    if (typeof out === 'string' && out.endsWith('.wav')) {
      await writeFile(out, Buffer.from('RIFFmockwav'))
    }
    return { stdout: '' }
  }
}

test('read-aloud routes expose capabilities, audio bytes and settings', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-tts-api-'))
  const owned = await realpath(temporary)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(temporary, 'home')
  let route
  apply(
    {
      effect: fn => fn(),
      webServer: { register(value) { route = value; return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    },
    { tts: { platform: 'darwin', run: makeRun() } },
  )
  const server = createServer((request, response) => route.handler(request, response))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    assert.equal(await realpath(temporary), owned)
    await rm(owned, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  const origin = `http://127.0.0.1:${server.address().port}/bookshelf/api`
  const json = async (path, options = {}) => {
    const response = await fetch(origin + path, options)
    const text = await response.text()
    return { status: response.status, text, payload: text.startsWith('{') ? JSON.parse(text) : undefined }
  }
  const send = (method, path, body) => fetch(origin + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const synthesize = (body) => fetch(origin + '/tts/synthesize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  // Capabilities describe every provider without leaking any secret.
  const capabilities = await json('/tts/capabilities')
  assert.equal(capabilities.status, 200)
  assert.deepEqual(capabilities.payload.providers.map(provider => provider.id), ['macos', 'windows', 'edge', 'deepseek', 'openai', 'local'])
  const providerById = Object.fromEntries(capabilities.payload.providers.map(provider => [provider.id, provider]))
  assert.equal(providerById.macos.configured, true)
  assert.equal(providerById.macos.available, true)
  assert.equal(providerById.windows.configured, false)
  assert.equal(providerById.windows.available, false)
  assert.equal(providerById.edge.available, true)
  assert.equal(providerById.local.configured, false)
  assert.equal(capabilities.payload.defaultProvider, 'macos')
  assert.deepEqual(capabilities.payload.settings, {
    provider: 'macos', voice: '', speed: 1, autoPageTurn: true, autoVoice: true,
    deepseek: { voice: 'stella' },
    openai: { baseUrl: '', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'anna', format: 'mp3' },
    edge: { voice: '', pitch: 0 },
    local: {
      preset: 'custom', baseUrl: '', model: '', voice: '', format: 'wav',
      refAudio: '', refText: '', language: '', timeoutMs: 60000, firstRequestTimeoutMs: 120000,
    },
  })
  assert.deepEqual(capabilities.payload.secrets, { deepseek: false, openai: false })
  assert.equal(capabilities.payload.cache.entries, 0)

  // The local segment gives the settings form every fact it needs: the cached
  // probe result, the built-in presets and what the current preset supports.
  const localCapabilities = capabilities.payload.local
  assert.deepEqual(localCapabilities.supports, { clone: true, streaming: false, autoVoice: false })
  assert.equal(localCapabilities.configured, false)
  assert.equal(localCapabilities.reachable, false)
  assert.equal(localCapabilities.lastSuccessAt, null)
  assert.equal(localCapabilities.lastError, null)
  assert.equal(localCapabilities.preset, 'custom')
  assert.equal(localCapabilities.format, 'wav')
  assert.equal(localCapabilities.voicesEndpoint, false)
  assert.deepEqual(localCapabilities.presets.map(preset => preset.id), [
    'kokoro-fastapi', 'vllm-omni-qwen3', 'xinference-cosyvoice2', 'custom',
  ])
  for (const preset of localCapabilities.presets) {
    assert.deepEqual(Object.keys(preset).sort(), [
      'baseUrl', 'format', 'id', 'label', 'model', 'supports', 'voice', 'voicesEndpoint',
    ])
    assert.deepEqual(Object.keys(preset.supports).sort(), ['clone', 'streaming'])
  }
  const kokoro = localCapabilities.presets.find(preset => preset.id === 'kokoro-fastapi')
  assert.equal(kokoro.baseUrl, 'http://127.0.0.1:8880/v1')
  assert.equal(kokoro.voicesEndpoint, true)
  assert.deepEqual(kokoro.supports, { clone: false, streaming: false })
  // A local engine with no base URL is never contacted.
  assert.deepEqual((await json('/tts/voices?provider=local')).payload, { voices: [], source: 'default' })

  // The macOS voice list comes from the injected `say -v '?'`.
  const voices = await json('/tts/voices?provider=macos')
  assert.deepEqual(voices.payload.voices.map(voice => voice.id), ['Tingting (中文（中国大陆）)', 'Meijia (中文（台湾）)'])
  assert.equal(voices.payload.voices[0].lang, 'zh-CN')
  assert.equal(voices.payload.voices[1].lang, 'zh-TW')

  // One sentence in, one same-origin audio URL out (blob: media is blocked by
  // the host page CSP), and the URL serves the cached bytes.
  const first = await synthesize({ provider: 'macos', voice: 'Tingting (中文（中国大陆）)', text: '第一句。', speed: 1 })
  assert.equal(first.status, 200)
  const firstPayload = await first.json()
  assert.equal(firstPayload.mime, 'audio/wav')
  assert.equal(firstPayload.cached, false)
  assert.match(firstPayload.url, /^\/bookshelf\/api\/tts\/audio\/[0-9a-f]{64}\.wav$/)
  const serverOrigin = `http://127.0.0.1:${server.address().port}`
  const audioResponse = await fetch(serverOrigin + firstPayload.url)
  assert.equal(audioResponse.status, 200)
  assert.equal(audioResponse.headers.get('content-type'), 'audio/wav')
  const initialBytes = Buffer.from(await audioResponse.arrayBuffer())
  assert.equal(initialBytes.toString(), 'RIFFmockwav')
  assert.equal((await fetch(serverOrigin + '/bookshelf/api/tts/audio/' + '0'.repeat(64) + '.wav')).status, 404)
  assert.equal((await fetch(serverOrigin + '/bookshelf/api/tts/audio/not-a-hash.wav')).status, 404)
  const second = await synthesize({ provider: 'macos', voice: 'Tingting (中文（中国大陆）)', text: '第一句。', speed: 1 })
  assert.equal((await second.json()).cached, true)

  // Validation failures carry actionable statuses.
  assert.equal((await synthesize({ provider: 'macos', text: '' })).status, 400)
  assert.equal((await synthesize({ provider: 'macos', text: 'x'.repeat(1001) })).status, 413)
  assert.equal((await synthesize({ provider: 'ghost', text: 'x' })).status, 400)
  assert.equal((await send('POST', '/tts/synthesize', [])).status, 400)

  // Settings round-trip and persist to tts.json.
  const updated = await send('PUT', '/tts/settings', {
    settings: { provider: 'openai', voice: 'nova', speed: 1.5, autoPageTurn: false },
    secrets: { deepseek: 'sk-hidden' },
  })
  assert.equal(updated.status, 200)
  const saved = await (await fetch(origin + '/tts/settings')).json()
  assert.equal(saved.settings.provider, 'openai')
  assert.equal(saved.settings.voice, 'nova')
  assert.equal(saved.settings.speed, 1.5)
  const stored = JSON.parse(await readFile(join(process.env.DSH_HOME, 'bookshelf', 'tts.json'), 'utf8'))
  assert.equal(stored.settings.provider, 'openai')

  // The secret is stored but never echoed back.
  const afterSecret = await json('/tts/capabilities')
  assert.deepEqual(afterSecret.payload.secrets, { deepseek: true, openai: false })
  assert.equal(afterSecret.text.includes('sk-hidden'), false)

  // Cache can be cleared.
  const cleared = await (await fetch(origin + '/tts/cache', { method: 'DELETE' })).json()
  assert.deepEqual(cleared, { ok: true })
  assert.equal((await json('/tts/capabilities')).payload.cache.entries, 0)

  const root = join(process.env.DSH_HOME, 'bookshelf')
  const patches = [{ local: { voice: 'concurrent' } }, { speed: 1.25 }, { local: { language: 'en' } }]
  for (const response of await Promise.all(patches.map(settings => send('PUT', '/tts/settings', { settings })))) assert.equal(response.status, 200)
  const committed = (await json('/tts/settings')).payload.settings
  assert.equal(committed.local.voice, 'concurrent')
  assert.equal(committed.local.language, 'en')
  assert.equal(committed.speed, 1.25)
  const settingsFile = join(root, 'tts.json')
  const previous = await readFile(settingsFile, 'utf8')
  await mkdir(`${settingsFile}.${process.pid}.tmp`)
  assert.equal((await send('PUT', '/tts/settings', { settings: { speed: 1.9 } })).status, 500)
  assert.deepEqual((await json('/tts/settings')).payload.settings, committed)
  assert.equal(await readFile(settingsFile, 'utf8'), previous)
  await rmdir(`${settingsFile}.${process.pid}.tmp`)
  assert.equal((await send('PUT', '/tts/settings', { settings: { speed: 1.1 } })).status, 200)
  const keyFile = join(root, 'tts-secrets.json')
  const keyBytes = await readFile(keyFile, 'utf8')
  await mkdir(`${keyFile}.${process.pid}.tmp`)
  assert.equal((await send('PUT', '/tts/settings', { settings: {}, secrets: { deepseek: '' } })).status, 500)
  assert.equal((await json('/tts/capabilities')).payload.secrets.deepseek, true)
  assert.equal(await readFile(keyFile, 'utf8'), keyBytes)

  // A successful synthesis must always supply a readable URL, even with a broken cache.
  await writeFile(join(root, 'tts-cache'), 'unavailable')
  const scratch = await synthesize({ provider: 'macos', text: 'Scratch fallback' })
  assert.equal(scratch.status, 200)
  const fallback = await scratch.json()
  assert.equal(fallback.temporary, true)
  const audio = await fetch(serverOrigin + fallback.url)
  assert.equal(audio.status, 200)
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), initialBytes)
  const scratchDir = join(root, 'tts-scratch')
  await rm(join(scratchDir, fallback.url.split('/').at(-1)))
  await rmdir(scratchDir)
  await writeFile(scratchDir, 'unavailable')
  assert.equal((await synthesize({ provider: 'macos', text: 'No writable audio directory' })).status, 500)
})

test('a configured local engine is probed, listed and synthesised through the Host', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-tts-local-api-'))
  const owned = await realpath(temporary)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(temporary, 'home')
  const calls = []
  const engine = 'http://127.0.0.1:8880/v1'
  // Injected transport: no real engine is started, no network is used.
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (!url.startsWith(engine)) return new Response('not found', { status: 404 })
    if (url.endsWith('/audio/voices')) {
      return new Response(JSON.stringify({ voices: ['af_heart', 'am_adam'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/audio/speech')) {
      return new Response(Buffer.from('RIFFlocal'), { status: 200, headers: { 'content-type': 'audio/wav' } })
    }
    return new Response('not found', { status: 404 })
  }
  let route
  apply(
    {
      effect: fn => fn(),
      webServer: { register(value) { route = value; return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    },
    { tts: { platform: 'darwin', run: makeRun(), fetchImpl } },
  )
  const server = createServer((request, response) => route.handler(request, response))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    assert.equal(await realpath(temporary), owned)
    await rm(owned, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  const base = `http://127.0.0.1:${server.address().port}`
  const origin = `${base}/bookshelf/api`
  const json = async (path) => {
    const response = await fetch(origin + path)
    return { status: response.status, payload: await response.json() }
  }
  const putSettings = (settings) => fetch(origin + '/tts/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings }),
  })

  // Nothing is contacted while the local engine has no base URL.
  assert.deepEqual(calls, [])
  const configured = await putSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' },
  })
  assert.equal(configured.status, 200)

  // ?probe=1 refreshes the cached reachability with a fresh request.
  const capabilities = await json('/tts/capabilities?probe=1')
  assert.equal(capabilities.payload.local.configured, true)
  assert.equal(capabilities.payload.local.reachable, true)
  assert.equal(capabilities.payload.local.preset, 'kokoro-fastapi')
  assert.equal(capabilities.payload.local.voicesEndpoint, true)
  assert.deepEqual(capabilities.payload.local.supports, { clone: false, streaming: false, autoVoice: false })
  assert.ok(calls.some(call => call.url === 'http://127.0.0.1:8880/v1/audio/voices' && call.method === 'GET'), 'the probe hits the engine')

  // The voice list comes from the engine and says so.
  const listed = await json('/tts/voices?provider=local')
  assert.equal(listed.payload.source, 'endpoint')
  assert.deepEqual(listed.payload.voices.map(voice => voice.id), ['af_heart', 'am_adam'])

  // One sentence in, one playable same-origin URL out.
  const synth = await fetch(origin + '/tts/synthesize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'local', text: '本地一句话。', speed: 1 }),
  })
  assert.equal(synth.status, 200)
  const payload = await synth.json()
  assert.equal(payload.mime, 'audio/wav')
  assert.match(payload.url, /^\/bookshelf\/api\/tts\/audio\/[0-9a-f]{64}\.wav$/)
  const audio = await fetch(base + payload.url)
  assert.equal(Buffer.from(await audio.arrayBuffer()).toString(), 'RIFFlocal')

  // The status segment records the successful synthesis for the settings line.
  const after = await json('/tts/capabilities')
  assert.ok(after.payload.local.lastSuccessAt > 0)
  assert.equal(after.payload.local.lastError, null)

  // An engine that answers with an error still gets a voices fallback, not a 500.
  await putSettings({
    local: { baseUrl: 'http://127.0.0.1:9/v1', model: 'kokoro', voice: 'af_heart' },
  })
  const fallback = await json('/tts/voices?provider=local')
  assert.equal(fallback.status, 200)
  assert.deepEqual(fallback.payload, { voices: [{ id: 'af_heart', name: 'af_heart', lang: '*', label: 'af_heart' }], source: 'default' })
})

// Local read-aloud form contract: the preset table the Host also exposes, the
// fill-empty-only preset rule, validation bounds that match the Host sanitiser,
// the status line classification and the injected-transport client. No test here
// touches the network or the DOM.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyPreset,
  createLocalFormClient,
  localSynthesisTimeoutMs,
  describeLocalFailure,
  describeLocalStatus,
  LOCAL_ERROR_KEYS,
  LOCAL_FIELD_LABELS,
  LOCAL_STATUS_HINT_KEYS,
  LOCAL_STATUS_LABEL_KEYS,
  LOCAL_TEXT_LIMITS,
  LOCAL_TIMEOUT_FIELDS,
  PRESETS,
  presetFacts,
  presetFor,
  presetLabelKey,
  readLocalForm,
  toLocalPatch,
  validateLocalForm,
  visibleLocalFields,
} from '../assets/lib/tts-local-form.mjs'
import { en, zh } from '../assets/locales/speech.mjs'

const EMPTY_FORM = Object.freeze({
  preset: 'custom',
  baseUrl: '',
  model: '',
  voice: '',
  format: 'wav',
  refAudio: '',
  refText: '',
  language: '',
  timeoutMs: 60_000,
  firstRequestTimeoutMs: 120_000,
})

const KOKORO = Object.freeze({
  local: {
    preset: 'kokoro-fastapi',
    baseUrl: 'http://127.0.0.1:8880/v1',
    model: 'kokoro',
    voice: 'af_heart',
  },
})

function settings(local) {
  return { provider: 'local', voice: '', speed: 1, local }
}

// Transport double: records every call and answers from a path -> handler map,
// so a test proves the exact request shape without a server.
function fakeTransport(handlers) {
  const calls = []
  const request = async (path, init) => {
    calls.push({ path, init })
    const handler = handlers[path]
    if (handler === undefined) throw new Error(`unexpected request: ${path}`)
    return handler(init)
  }
  return { calls, request }
}

test('the preset table matches the Host contract', () => {
  assert.deepEqual(PRESETS.map((preset) => preset.id), [
    'kokoro-fastapi', 'vllm-omni-qwen3', 'xinference-cosyvoice2', 'custom',
  ])
  assert.deepEqual(PRESETS.map((preset) => ({
    baseUrl: preset.baseUrl,
    model: preset.model,
    voice: preset.voice,
    format: preset.format,
    voicesEndpoint: preset.voicesEndpoint,
    supports: { ...preset.supports },
  })), [
    {
      baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart', format: 'wav',
      voicesEndpoint: true, supports: { clone: false, streaming: false },
    },
    {
      baseUrl: 'http://127.0.0.1:8091/v1', model: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      voice: 'vivian', format: 'wav', voicesEndpoint: true, supports: { clone: true, streaming: true },
    },
    {
      baseUrl: 'http://127.0.0.1:9997/v1', model: 'cosyvoice2-0.5b', voice: '中文女', format: 'wav',
      voicesEndpoint: true, supports: { clone: true, streaming: false },
    },
    {
      baseUrl: '', model: '', voice: '', format: 'wav',
      voicesEndpoint: false, supports: { clone: true, streaming: false },
    },
  ])
  // Every entry carries the locale key both UIs render, never a bare label.
  for (const preset of PRESETS) assert.match(preset.labelKey, /^localPreset/)
  assert.ok(Object.isFrozen(PRESETS))
  assert.ok(Object.isFrozen(PRESETS[0].supports))
})

test('form bounds mirror the Host sanitiser', () => {
  assert.equal(LOCAL_TEXT_LIMITS.baseUrl, 500)
  assert.equal(LOCAL_TEXT_LIMITS.model, 120)
  assert.equal(LOCAL_TEXT_LIMITS.voice, 64)
  assert.equal(LOCAL_TEXT_LIMITS.refAudio, 500)
  assert.equal(LOCAL_TEXT_LIMITS.refText, 1000)
  assert.equal(LOCAL_TEXT_LIMITS.language, 32)
  assert.deepEqual({ ...LOCAL_TEXT_LIMITS.timeouts.timeoutMs }, { min: 250, max: 300_000, fallback: 60_000 })
  assert.deepEqual({ ...LOCAL_TEXT_LIMITS.timeouts.firstRequestTimeoutMs }, { min: 250, max: 600_000, fallback: 120_000 })
  assert.deepEqual(LOCAL_TIMEOUT_FIELDS, ['timeoutMs', 'firstRequestTimeoutMs'])
})

test('readLocalForm normalises stored settings into the editable form', () => {
  assert.deepEqual(readLocalForm(null), EMPTY_FORM)
  assert.deepEqual(readLocalForm({ provider: 'macos' }), EMPTY_FORM)
  assert.deepEqual(readLocalForm({ local: KOKORO.local }), {
    preset: 'kokoro-fastapi',
    baseUrl: 'http://127.0.0.1:8880/v1',
    model: 'kokoro',
    voice: 'af_heart',
    format: 'wav',
    refAudio: '',
    refText: '',
    language: '',
    timeoutMs: 60_000,
    firstRequestTimeoutMs: 120_000,
  })
  // The local segment itself is accepted, so callers need no wrapper handling.
  assert.equal(readLocalForm(KOKORO.local).preset, 'kokoro-fastapi')
})

test('readLocalForm reads the 0.6.x endpoint field and bounds bad values', () => {
  const legacy = readLocalForm({ local: { endpoint: 'http://127.0.0.1:8000/' } })
  assert.equal(legacy.baseUrl, 'http://127.0.0.1:8000')
  assert.equal(legacy.preset, 'custom')
  const dirty = readLocalForm({
    local: {
      preset: 'no-such-preset',
      baseUrl: '  http://127.0.0.1:8880/v1///  ',
      model: `  ${'m'.repeat(200)}  `,
      voice: '  af_heart  ',
      format: 'pcm',
      language: 'zh-CN',
      timeoutMs: 10,
      firstRequestTimeoutMs: 9_999_999,
    },
  })
  assert.equal(dirty.preset, 'custom')
  assert.equal(dirty.baseUrl, 'http://127.0.0.1:8880/v1')
  assert.equal(dirty.model.length, LOCAL_TEXT_LIMITS.model)
  assert.equal(dirty.voice, 'af_heart')
  assert.equal(dirty.format, 'wav')
  assert.equal(dirty.timeoutMs, 250)
  assert.equal(dirty.firstRequestTimeoutMs, 600_000)
  // An empty number input means "use the default", not "clamp to the minimum".
  const cleared = readLocalForm({ local: { timeoutMs: '', firstRequestTimeoutMs: 'abc' } })
  assert.equal(cleared.timeoutMs, 60_000)
  assert.equal(cleared.firstRequestTimeoutMs, 120_000)
})

test('applying a preset fills empty fields only and reports what it filled', () => {
  const empty = applyPreset({}, 'kokoro-fastapi')
  assert.equal(empty.presetId, 'kokoro-fastapi')
  assert.deepEqual(empty.filled, ['baseUrl', 'model', 'voice'])
  assert.equal(empty.form.preset, 'kokoro-fastapi')
  assert.equal(empty.form.baseUrl, 'http://127.0.0.1:8880/v1')
  assert.equal(empty.form.model, 'kokoro')
  assert.equal(empty.form.voice, 'af_heart')

  // A typed address, model and format survive; only fields left empty change.
  const typed = applyPreset({
    local: { baseUrl: 'http://10.0.0.2:9000/v1', model: '', voice: 'vivian', format: 'mp3' },
  }, 'kokoro-fastapi')
  assert.equal(typed.form.baseUrl, 'http://10.0.0.2:9000/v1')
  assert.equal(typed.form.model, 'kokoro')
  assert.equal(typed.form.voice, 'vivian')
  assert.equal(typed.form.format, 'mp3')
  assert.deepEqual(typed.filled, ['model'])

  // The clone preset never touches the reference pair.
  const qwen = applyPreset({}, 'vllm-omni-qwen3')
  assert.equal(qwen.form.refAudio, '')
  assert.equal(qwen.form.refText, '')
  assert.equal(qwen.form.supports, undefined)

  const custom = applyPreset({}, 'custom')
  assert.equal(custom.presetId, 'custom')
  assert.deepEqual(custom.filled, [])
  assert.equal(custom.form.preset, 'custom')

  const unknown = applyPreset({ local: { baseUrl: 'http://127.0.0.1:1/v1' } }, 'openedai-speech')
  assert.equal(unknown.presetId, '')
  assert.deepEqual(unknown.form, readLocalForm({ local: { baseUrl: 'http://127.0.0.1:1/v1' } }))
})

test('validation reports field-level locale keys, not sentences', () => {
  const empty = validateLocalForm({})
  assert.equal(empty.ok, false)
  assert.deepEqual(empty.errors, {
    baseUrl: LOCAL_ERROR_KEYS.baseUrlRequired,
    model: LOCAL_ERROR_KEYS.modelRequired,
    voice: LOCAL_ERROR_KEYS.voiceRequired,
  })
  assert.equal(validateLocalForm({ baseUrl: '127.0.0.1:8880', model: 'kokoro', voice: 'af_heart' }).errors.baseUrl,
    LOCAL_ERROR_KEYS.baseUrlInvalid)
  assert.equal(validateLocalForm({ baseUrl: 'ftp://127.0.0.1/v1', model: 'kokoro', voice: 'af_heart' }).errors.baseUrl,
    LOCAL_ERROR_KEYS.baseUrlInvalid)
  assert.equal(validateLocalForm({ baseUrl: 'http://127.0.0.1:8880/v1', model: 'm'.repeat(121), voice: 'v' }).errors.model,
    LOCAL_ERROR_KEYS.tooLong)
  assert.equal(validateLocalForm({ baseUrl: 'http://127.0.0.1:8880/v1', model: 'm', voice: 'v'.repeat(65) }).errors.voice,
    LOCAL_ERROR_KEYS.tooLong)
  const long = validateLocalForm({
    baseUrl: 'http://127.0.0.1:8880/v1',
    model: 'm',
    voice: 'v',
    refAudio: 'a'.repeat(501),
    refText: 't'.repeat(1001),
    language: 'l'.repeat(33),
  })
  assert.deepEqual(long.errors, {
    refAudio: LOCAL_ERROR_KEYS.tooLong,
    refText: LOCAL_ERROR_KEYS.tooLong,
    language: LOCAL_ERROR_KEYS.tooLong,
  })
  const valid = validateLocalForm({
    local: { baseUrl: 'https://tts.example:8443/v1', model: 'kokoro', voice: 'af_heart', timeoutMs: 'abc' },
  })
  assert.deepEqual(valid, { ok: true, errors: {} })
})

test('toLocalPatch writes exactly the Host local segment', () => {
  const patch = toLocalPatch({
    preset: 'custom',
    baseUrl: 'http://10.0.0.2:9000/v1///',
    model: '  kokoro  ',
    voice: 'af_heart',
    format: 'mp3',
    refAudio: '/models/ref.wav',
    refText: '  参考文本  ',
    language: 'zh-CN',
    timeoutMs: 100,
    firstRequestTimeoutMs: 'abc',
  })
  assert.deepEqual(Object.keys(patch), [
    'preset', 'baseUrl', 'model', 'voice', 'format',
    'refAudio', 'refText', 'language', 'timeoutMs', 'firstRequestTimeoutMs',
  ])
  assert.deepEqual(patch, {
    preset: 'custom',
    baseUrl: 'http://10.0.0.2:9000/v1',
    model: 'kokoro',
    voice: 'af_heart',
    format: 'mp3',
    refAudio: '/models/ref.wav',
    refText: '参考文本',
    language: 'zh-CN',
    timeoutMs: 250,
    firstRequestTimeoutMs: 120_000,
  })
  // Removed fields must not come back: the address is baseUrl, the device is the
  // engine's business.
  assert.equal('endpoint' in patch, false)
  assert.equal('device' in patch, false)
  // A hidden clone field never reaches an engine that cannot clone.
  const kokoro = toLocalPatch({
    local: { preset: 'kokoro-fastapi', refAudio: '/models/ref.wav', refText: 'text' },
  })
  assert.equal(kokoro.refAudio, '')
  assert.equal(kokoro.refText, '')
})

test('status line classifies the four kinds', () => {
  const empty = describeLocalStatus({ settings: {} })
  assert.equal(empty.kind, 'unconfigured')
  assert.equal(empty.labelKey, LOCAL_STATUS_LABEL_KEYS.unconfigured)
  assert.equal(empty.hintKey, LOCAL_STATUS_HINT_KEYS.unconfigured)
  assert.deepEqual(empty.missing.sort(), ['baseUrl', 'model', 'voice'])

  const configuredOff = describeLocalStatus({
    capabilities: { local: { configured: false, reachable: false } },
    settings: settings({ ...KOKORO.local }),
  })
  assert.equal(configuredOff.kind, 'unconfigured')

  const unreachable = describeLocalStatus({
    capabilities: { local: { configured: true, reachable: false, preset: 'kokoro-fastapi' } },
    settings: settings({ ...KOKORO.local }),
  })
  assert.equal(unreachable.kind, 'unreachable')
  assert.equal(unreachable.probed, true)
  assert.equal(unreachable.labelKey, LOCAL_STATUS_LABEL_KEYS.unreachable)

  const ready = describeLocalStatus({
    capabilities: { local: { configured: true, reachable: true, preset: 'kokoro-fastapi', lastSuccessAt: 1_764_000_000_000 } },
    settings: settings({ ...KOKORO.local }),
  })
  assert.equal(ready.kind, 'ready')
  assert.equal(ready.labelKey, LOCAL_STATUS_LABEL_KEYS.ready)
  assert.equal(ready.lastSuccessAt, 1_764_000_000_000)
  assert.equal(ready.preset, 'kokoro-fastapi')
  assert.equal(ready.presetLabelKey, 'localPresetKokoro')

  // The local capabilities segment is accepted on its own, without settings.
  const bare = describeLocalStatus({ capabilities: { configured: true, reachable: true, preset: 'kokoro-fastapi' } })
  assert.equal(bare.kind, 'ready')
  assert.equal(bare.preset, 'kokoro-fastapi')

  // Complete fields but no probe answer: not "ready", and the caller can tell it
  // never probed.
  const unknownProbe = describeLocalStatus({ capabilities: null, settings: settings({ ...KOKORO.local }) })
  assert.equal(unknownProbe.kind, 'unreachable')
  assert.equal(unknownProbe.probed, false)
  assert.equal(unknownProbe.reachable, undefined)

  // Only a Host marker can make a local provider unavailable.
  const unavailable = describeLocalStatus({
    capabilities: { local: { available: false, configured: true, reachable: true } },
    settings: settings({ ...KOKORO.local }),
  })
  assert.equal(unavailable.kind, 'unavailable')
  assert.equal(unavailable.labelKey, LOCAL_STATUS_LABEL_KEYS.unavailable)
})

test('failure copy distinguishes a dead service from a rejected request', () => {
  const notImplemented = describeLocalFailure({ status: 501, message: 'local provider is not implemented' })
  assert.equal(notImplemented.key, LOCAL_ERROR_KEYS.notImplemented)
  assert.equal(notImplemented.status, 501)
  const offline = describeLocalFailure(new TypeError('fetch failed'))
  assert.equal(offline.key, LOCAL_ERROR_KEYS.unreachable)
  assert.equal(offline.status, undefined)
  const refused = describeLocalFailure({ status: 500, message: 'boom' })
  assert.equal(refused.key, LOCAL_ERROR_KEYS.requestFailed)
  assert.equal(refused.message, 'boom')
})

test('clone-only fields follow the preset supports table', () => {
  assert.deepEqual(visibleLocalFields('kokoro-fastapi'), ['baseUrl', 'model', 'voice', 'format', 'language'])
  assert.deepEqual(visibleLocalFields('vllm-omni-qwen3'), ['baseUrl', 'model', 'voice', 'format', 'language', 'refAudio', 'refText'])
  assert.deepEqual(visibleLocalFields('xinference-cosyvoice2'), ['baseUrl', 'model', 'voice', 'format', 'language', 'refAudio', 'refText'])
  // Custom endpoints may be a cloning engine, so the pair stays visible.
  assert.ok(visibleLocalFields('custom').includes('refAudio'))
  // A form or settings wrapper works too.
  assert.ok(visibleLocalFields({ local: { preset: 'xinference-cosyvoice2' } }).includes('refText'))
  assert.equal(visibleLocalFields('kokoro-fastapi').includes('refText'), false)

  assert.deepEqual(presetFacts('kokoro-fastapi'), {
    id: 'kokoro-fastapi',
    labelKey: 'localPresetKokoro',
    format: 'wav',
    voicesEndpoint: true,
    supports: { clone: false, streaming: false },
  })
  assert.equal(presetFacts('vllm-omni-qwen3').supports.streaming, true)
  assert.equal(presetFacts('custom').voicesEndpoint, false)
  assert.equal(presetFor('no-such-preset').id, 'custom')
  assert.equal(presetLabelKey('no-such-preset'), '')
  assert.equal(presetLabelKey('custom'), 'localPresetCustom')
})

test('client loads settings, status and an optional capabilities probe', async () => {
  const transport = fakeTransport({
    '/tts/settings': () => ({ settings: settings({ ...KOKORO.local }) }),
    '/tts/capabilities': () => ({
      provider: 'local',
      local: { configured: true, reachable: true, preset: 'kokoro-fastapi', lastSuccessAt: 42 },
    }),
  })
  const client = createLocalFormClient({ request: transport.request })
  const loaded = await client.load()
  assert.deepEqual(transport.calls.map((call) => call.path), ['/tts/settings', '/tts/capabilities'])
  for (const call of transport.calls) assert.equal(call.init.method, 'GET')
  assert.equal(loaded.form.preset, 'kokoro-fastapi')
  assert.equal(loaded.settings.provider, 'local')
  assert.equal(loaded.capabilities.local.reachable, true)
  assert.equal(loaded.status.kind, 'ready')
  assert.equal(loaded.status.lastSuccessAt, 42)

  const probed = fakeTransport({
    'bookshelf/api/tts/settings': () => ({ settings: settings({ ...KOKORO.local }) }),
    'bookshelf/api/tts/capabilities?probe=1': () => ({ local: { configured: true, reachable: false } }),
  })
  const probing = createLocalFormClient({ fetchJson: probed.request, apiRoot: 'bookshelf/api' })
  const refreshed = await probing.load({ probe: true })
  assert.deepEqual(probed.calls.map((call) => call.path), [
    'bookshelf/api/tts/settings', 'bookshelf/api/tts/capabilities?probe=1',
  ])
  assert.equal(refreshed.status.kind, 'unreachable')
})

test('client still loads the form when the status probe fails', async () => {
  const transport = fakeTransport({
    '/tts/settings': () => ({ settings: settings({ ...KOKORO.local }) }),
    '/tts/capabilities': () => {
      throw new Error('capabilities unavailable')
    },
  })
  const loaded = await createLocalFormClient({ request: transport.request }).load()
  assert.equal(loaded.capabilities, null)
  assert.equal(loaded.form.preset, 'kokoro-fastapi')
  // Complete fields but no probe: reported as not connected, never as ready.
  assert.equal(loaded.status.kind, 'unreachable')
})

test('client save validates, then PUTs the whole local segment', async () => {
  let saved = null
  const transport = fakeTransport({
    '/tts/settings': (init) => {
      saved = JSON.parse(init.body)
      return { settings: settings({ ...saved.settings.local }) }
    },
  })
  const client = createLocalFormClient({ request: transport.request })
  const form = { ...EMPTY_FORM, preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' }
  const result = await client.save(form)
  assert.equal(transport.calls.length, 1)
  assert.equal(transport.calls[0].path, '/tts/settings')
  assert.equal(transport.calls[0].init.method, 'PUT')
  assert.equal(transport.calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(saved, { settings: { local: toLocalPatch(form) } })
  assert.equal(result.form.preset, 'kokoro-fastapi')
  assert.equal(result.settings.local.baseUrl, 'http://127.0.0.1:8880/v1')
})

test('a staged local edit sends only changed fields and allows the longer engine timeout', async () => {
  const baseline = { ...EMPTY_FORM, baseUrl: 'http://localhost:8880', model: 'kokoro', voice: 'first' }
  const transport = fakeTransport({ '/tts/settings': () => ({ settings: { local: baseline } }) })
  await createLocalFormClient({ request: transport.request }).save({ ...baseline, voice: 'second' }, baseline)
  assert.deepEqual(JSON.parse(transport.calls[0].init.body), { settings: { local: { voice: 'second' } } })
  assert.ok(localSynthesisTimeoutMs({ timeoutMs: 90_000, firstRequestTimeoutMs: 250 }) > 90_000)
  assert.ok(localSynthesisTimeoutMs(baseline) > 120_000)
})

test('client save refuses an invalid draft without a request', async () => {
  const transport = fakeTransport({})
  const client = createLocalFormClient({ request: transport.request })
  await assert.rejects(client.save({ ...EMPTY_FORM }), (failure) => {
    assert.equal(failure.code, 'invalid')
    assert.deepEqual(Object.keys(failure.errors).sort(), ['baseUrl', 'model', 'voice'])
    return true
  })
  assert.equal(transport.calls.length, 0)
})

test('client test synthesizes a sample and needs its localised text', async () => {
  let body = null
  const transport = fakeTransport({
    '/tts/synthesize': (init) => {
      body = JSON.parse(init.body)
      return { url: 'bookshelf/api/tts/audio/abc.wav', mime: 'audio/wav', cached: false }
    },
  })
  const client = createLocalFormClient({ request: transport.request })
  const form = { ...EMPTY_FORM, preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart' }
  const tested = await client.test(form, { text: '  This is a read-aloud test.  ', speed: 1.25 })
  assert.equal(transport.calls[0].path, '/tts/synthesize')
  assert.equal(transport.calls[0].init.method, 'POST')
  assert.deepEqual(body, {
    provider: 'local',
    text: 'This is a read-aloud test.',
    voice: 'af_heart',
    cache: false,
    speed: 1.25,
  })
  assert.equal(tested.url, 'bookshelf/api/tts/audio/abc.wav')
  // A blank sample sentence is a caller bug, not a request.
  await assert.rejects(client.test(form, { text: '   ' }), (failure) => failure.code === 'invalid')
  assert.equal(transport.calls.length, 1)
})

test('client voice refresh falls back to free text on failure', async () => {
  const transport = fakeTransport({
    '/tts/voices?provider=local': () => ({
      voices: [
        { id: 'af_heart', label: 'Heart', lang: 'en-US' },
        { id: 'zf_xiaobei', name: 'Xiaobei' },
        { id: '   ' },
        'not a voice',
      ],
      source: 'endpoint',
    }),
  })
  const client = createLocalFormClient({ request: transport.request })
  const listed = await client.refreshVoices()
  assert.equal(listed.ok, true)
  assert.equal(listed.source, 'endpoint')
  assert.deepEqual(listed.voices, [
    { id: 'af_heart', label: 'Heart', lang: 'en-US' },
    { id: 'zf_xiaobei', label: 'zf_xiaobei', lang: '' },
  ])

  const failing = fakeTransport({
    '/tts/voices?provider=local': () => {
      const failure = new Error('engine offline')
      failure.status = 503
      throw failure
    },
  })
  const fallback = await createLocalFormClient({ request: failing.request }).refreshVoices()
  assert.equal(fallback.ok, false)
  assert.deepEqual(fallback.voices, [])
  assert.equal(fallback.source, 'default')
  assert.equal(fallback.error.message, 'engine offline')
})

test('client needs an injected transport and never touches global fetch', async () => {
  assert.throws(() => createLocalFormClient(), TypeError)
  assert.throws(() => createLocalFormClient({}), TypeError)

  const original = globalThis.fetch
  globalThis.fetch = () => {
    throw new Error('tests must not use the network')
  }
  try {
    const transport = fakeTransport({ '/tts/settings': () => ({ settings: settings({ ...KOKORO.local }) }) })
    const loaded = await createLocalFormClient({ request: transport.request }).load()
    assert.equal(loaded.form.preset, 'kokoro-fastapi')
  } finally {
    globalThis.fetch = original
  }
})

test('both locales carry every key the form references', () => {
  const enKeys = Object.keys(en)
  const zhKeys = Object.keys(zh)
  assert.deepEqual([...enKeys].sort(), [...zhKeys].sort())

  // The pre-0.7 read-aloud keys stay put; the local form only adds keys.
  for (const key of ['ttsPlay', 'ttsLocalDevice', 'ttsTestText', 'ttsPlaybackBlocked']) {
    assert.ok(key in en, `en keeps ${key}`)
    assert.ok(key in zh, `zh keeps ${key}`)
  }

  const referenced = new Set([
    ...PRESETS.map((preset) => preset.labelKey),
    ...Object.values(LOCAL_FIELD_LABELS),
    ...Object.values(LOCAL_STATUS_LABEL_KEYS),
    ...Object.values(LOCAL_STATUS_HINT_KEYS),
    ...Object.values(LOCAL_ERROR_KEYS),
    'localStatusChecking',
    'localStatusLastSuccess',
    'localPresetFillHint',
    'localPresetApplied',
    'localEndpointHint',
    'localVoiceFree',
    'localFormatHint',
    'localLanguageHint',
    'localRefAudioHint',
    'localRefTextHint',
    'localTimeoutHint',
    'localColdStartHint',
    'localStartHint',
    'localSectionHint',
    'localRefreshVoices',
    'localVoicesLoading',
    'localVoicesEmpty',
    'localVoicesFailed',
    'localTesting',
    'localTestNeedsSave',
    'localSave',
    'localSaving',
    'localSaved',
    'localCancel',
  ])
  for (const key of referenced) {
    assert.equal(typeof en[key], 'string', `en is missing ${key}`)
    assert.equal(typeof zh[key], 'string', `zh is missing ${key}`)
    assert.notEqual(en[key], '', `en has an empty ${key}`)
    assert.notEqual(zh[key], '', `zh has an empty ${key}`)
  }
  // Placeholder copy keeps its token in both languages.
  for (const key of ['localPresetApplied', 'localErrorTooLong', 'localErrorRequestFailed']) {
    assert.match(en[key], /\{[a-z]+\}/, `${key} keeps its placeholder`)
    assert.match(zh[key], /\{[a-z]+\}/, `${key} keeps its placeholder`)
  }
})

// Local read-aloud form model shared by the shelf settings dialog and the DSH
// plugin configuration page: presets, bounds, validation, the /tts request
// shapes and the status line wording. Only one copy exists so the two UIs
// cannot drift apart; rendering stays in the callers, nothing here touches the
// DOM or the network.
//
// A form is the plain object readLocalForm() returns. It mirrors
// `tts.json.settings.local` plus the preset id; helpers that take a form also
// accept a whole settings object (`{ local: … }`) or the local segment itself.
//
// Transport is injected: `request(path, init)` (alias `fetchJson`) receives an
// API-relative path (`/tts/settings`) and resolves with the parsed JSON body,
// rejecting with an Error whose `status` is the HTTP code. `apiRoot` is prepended
// for callers whose transport does not bind the bookshelf API prefix itself.
//
// Request paths used here: GET /tts/settings, GET /tts/capabilities[?probe=1],
// GET /tts/voices?provider=local, PUT /tts/settings, POST /tts/synthesize.

const CUSTOM_PRESET_ID = 'custom'
const DEFAULT_FORMAT = 'wav'
const VOICE_LANG_LIMIT = 40
const LOCAL_REQUEST_TIMEOUT_MS = 15_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Same cleaning as the Host sanitiser (tts/settings.js cleanText) so a form
// round trip does not change the stored value.
function cleanText(value, limit) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit)
}

// Address cleaning mirrors the Host cleanUrl: trim, bound, drop trailing
// slashes. Protocol validation stays in validateLocalForm so a half-typed
// address can be reported instead of silently stored.
function cleanUrl(value) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, LOCAL_TEXT_LIMITS.baseUrl).replace(/\/+$/u, '')
}

function rawText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function clampTimeout(value, bounds) {
  if (typeof value === 'string' && value.trim() === '') return bounds.fallback
  if (value === null || value === undefined) return bounds.fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return bounds.fallback
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(number)))
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

// Preset entries carry a locale key instead of a label: the same table serves
// the Chinese and the English UI without a second translation source.
function createPreset(id, labelKey, baseUrl, model, voice, format, voicesEndpoint, clone, streaming) {
  return Object.freeze({
    id,
    labelKey,
    baseUrl,
    model,
    voice,
    format,
    voicesEndpoint,
    supports: Object.freeze({ clone, streaming }),
  })
}

// Preset defaults must stay in step with the Host table that
// GET /tts/capabilities exposes as local.presets; the ids are the contract.
export const PRESETS = Object.freeze([
  createPreset('kokoro-fastapi', 'localPresetKokoro', 'http://127.0.0.1:8880/v1', 'kokoro', 'af_heart', 'wav', true, false, false),
  createPreset('vllm-omni-qwen3', 'localPresetQwen', 'http://127.0.0.1:8091/v1', 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice', 'vivian', 'wav', true, true, true),
  createPreset('xinference-cosyvoice2', 'localPresetXinference', 'http://127.0.0.1:9997/v1', 'cosyvoice2-0.5b', '中文女', 'wav', true, true, false),
  createPreset(CUSTOM_PRESET_ID, 'localPresetCustom', '', '', '', DEFAULT_FORMAT, false, true, false),
])

const CUSTOM_PRESET = PRESETS[3]

export const LOCAL_FORMATS = Object.freeze(['wav', 'mp3'])

// Host sanitiser bounds (tts/settings.js TTS_LIMITS). Text limits are characters
// of the cleaned value; the timeouts are clamped, never rejected, so an empty
// number input falls back.
export const LOCAL_TEXT_LIMITS = Object.freeze({
  baseUrl: 500,
  model: 120,
  voice: 64,
  refAudio: 500,
  // The Host reuses its input-text bound for the reference transcript, so the
  // form must not reject a transcript the Host would accept.
  refText: 1000,
  language: 32,
  timeouts: Object.freeze({
    timeoutMs: Object.freeze({ min: 250, max: 300_000, fallback: 60_000 }),
    firstRequestTimeoutMs: Object.freeze({ min: 250, max: 600_000, fallback: 120_000 }),
  }),
})

// Locale keys for the field labels, so both UIs label a field identically.
export const LOCAL_FIELD_LABELS = Object.freeze({
  preset: 'localPreset',
  baseUrl: 'localEndpoint',
  model: 'localModel',
  voice: 'localVoice',
  format: 'localFormat',
  refAudio: 'localRefAudio',
  refText: 'localRefText',
  language: 'localLanguage',
  timeoutMs: 'localTimeout',
  firstRequestTimeoutMs: 'localFirstRequestTimeout',
})

// The advanced page shows these under the request behaviour heading; the shelf
// dialog usually keeps them out of the way.
export const LOCAL_TIMEOUT_FIELDS = Object.freeze(['timeoutMs', 'firstRequestTimeoutMs'])

export const LOCAL_STATUS_LABEL_KEYS = Object.freeze({
  unconfigured: 'localStatusUnconfigured',
  unreachable: 'localStatusUnreachable',
  unavailable: 'localStatusUnavailable',
  ready: 'localStatusReady',
})

export const LOCAL_STATUS_HINT_KEYS = Object.freeze({
  unconfigured: 'localStatusHintUnconfigured',
  unreachable: 'localStatusHintUnreachable',
  unavailable: 'localStatusHintUnavailable',
  ready: 'localStatusHintReady',
})

// Every error the form produces points at one of these keys, so the two UIs
// cannot invent different wording for the same failure.
export const LOCAL_ERROR_KEYS = Object.freeze({
  baseUrlRequired: 'localErrorBaseUrlRequired',
  baseUrlInvalid: 'localErrorBaseUrlInvalid',
  modelRequired: 'localErrorModelRequired',
  voiceRequired: 'localErrorVoiceRequired',
  tooLong: 'localErrorTooLong',
  unreachable: 'localErrorUnreachable',
  unconfigured: 'localErrorUnconfigured',
  notImplemented: 'localErrorNotImplemented',
  requestFailed: 'localErrorRequestFailed',
})

// Accepts the whole settings object, the local segment, or a form.
function localSegment(source) {
  if (!isRecord(source)) return {}
  if (isRecord(source.local)) return source.local
  for (const key of ['preset', 'baseUrl', 'endpoint', 'model', 'voice', 'format', 'refAudio', 'refText', 'language', 'timeoutMs']) {
    if (Object.hasOwn(source, key)) return source
  }
  return {}
}

function findPreset(id, presets) {
  const list = Array.isArray(presets) && presets.length > 0 ? presets : PRESETS
  for (const preset of list) {
    if (isRecord(preset) && preset.id === id) return preset
  }
  return undefined
}

// Preset by id; unknown ids fall back to `custom` so the form always renders.
export function presetFor(id, presets) {
  return findPreset(id, presets) || CUSTOM_PRESET
}

// Locale key for a preset id, or '' when the id is Host-specific and unknown.
export function presetLabelKey(id, presets) {
  const found = findPreset(id, presets)
  return found !== undefined && typeof found.labelKey === 'string' ? found.labelKey : ''
}

function resolvePreset(formOrPresetId) {
  if (typeof formOrPresetId === 'string') return presetFor(formOrPresetId)
  return presetFor(readLocalForm(formOrPresetId).preset)
}

// Clone / streaming / voice-list facts of a preset, for conditional fields.
export function presetFacts(formOrPresetId) {
  const preset = resolvePreset(formOrPresetId)
  return {
    id: preset.id,
    labelKey: typeof preset.labelKey === 'string' ? preset.labelKey : '',
    format: preset.format,
    voicesEndpoint: preset.voicesEndpoint === true,
    supports: {
      clone: preset.supports.clone === true,
      streaming: preset.supports.streaming === true,
    },
  }
}

// Normalises stored settings into an editable form. Unknown ids, formats and
// out-of-range timeouts fall back to the safe defaults; text is cleaned and
// bounded like the Host does, so a hand-edited tts.json cannot break the form.
export function readLocalForm(source) {
  const local = localSegment(source)
  return {
    preset: presetFor(local.preset).id,
    // 0.6.x stored the address as `endpoint`; keep reading it so an upgrade
    // keeps a hand-configured URL until the Host migration rewrites the file.
    baseUrl: cleanUrl(local.baseUrl) || cleanUrl(local.endpoint),
    model: cleanText(local.model, LOCAL_TEXT_LIMITS.model),
    voice: cleanText(local.voice, LOCAL_TEXT_LIMITS.voice),
    format: LOCAL_FORMATS.includes(local.format) ? local.format : DEFAULT_FORMAT,
    refAudio: cleanText(local.refAudio, LOCAL_TEXT_LIMITS.refAudio),
    refText: cleanText(local.refText, LOCAL_TEXT_LIMITS.refText),
    language: cleanText(local.language, LOCAL_TEXT_LIMITS.language),
    timeoutMs: clampTimeout(local.timeoutMs, LOCAL_TEXT_LIMITS.timeouts.timeoutMs),
    firstRequestTimeoutMs: clampTimeout(local.firstRequestTimeoutMs, LOCAL_TEXT_LIMITS.timeouts.firstRequestTimeoutMs),
  }
}

const PRESET_DEFAULT_FIELDS = Object.freeze(['baseUrl', 'model', 'voice', 'format'])

// Applies a preset to a form: only fields the user left empty are filled, so a
// typed address or voice is never overwritten (plan §2.3 rule 3). Returns the
// next form, the accepted preset id ('' when unknown) and the filled field
// names, which is what the "preset applied: …" line reports.
export function applyPreset(form, presetId) {
  const current = readLocalForm(form)
  const preset = findPreset(presetId)
  if (preset === undefined) return { form: current, presetId: '', filled: [] }
  const next = { ...current, preset: preset.id }
  const filled = []
  for (const field of PRESET_DEFAULT_FIELDS) {
    const value = preset[field]
    if (typeof value !== 'string' || value === '' || next[field] !== '') continue
    next[field] = value
    filled.push(field)
  }
  return { form: next, presetId: preset.id, filled }
}

// Field-level validation of an edited draft. An address, a model and a voice
// are required — the Host reports the same condition as "unconfigured". Values
// are measured before readLocalForm() bounds them, so an over-long paste is
// reported instead of silently truncated; timeouts are clamped by toLocalPatch
// and never rejected. Returns `{ ok, errors }` where every error is a locale key.
export function validateLocalForm(source) {
  const local = localSegment(source)
  const errors = {}
  // The legacy `endpoint` field is still accepted, like readLocalForm does.
  const baseUrl = rawText(local.baseUrl) || rawText(local.endpoint)
  if (baseUrl === '') errors.baseUrl = LOCAL_ERROR_KEYS.baseUrlRequired
  else if (baseUrl.length > LOCAL_TEXT_LIMITS.baseUrl) errors.baseUrl = LOCAL_ERROR_KEYS.tooLong
  else if (!isHttpUrl(baseUrl)) errors.baseUrl = LOCAL_ERROR_KEYS.baseUrlInvalid
  const model = rawText(local.model)
  if (model === '') errors.model = LOCAL_ERROR_KEYS.modelRequired
  else if (model.length > LOCAL_TEXT_LIMITS.model) errors.model = LOCAL_ERROR_KEYS.tooLong
  const voice = rawText(local.voice)
  if (voice === '') errors.voice = LOCAL_ERROR_KEYS.voiceRequired
  else if (voice.length > LOCAL_TEXT_LIMITS.voice) errors.voice = LOCAL_ERROR_KEYS.tooLong
  for (const field of ['refAudio', 'refText', 'language']) {
    if (rawText(local[field]).length > LOCAL_TEXT_LIMITS[field]) errors[field] = LOCAL_ERROR_KEYS.tooLong
  }
  return { ok: Object.keys(errors).length === 0, errors }
}

// The `local` segment of a PUT /tts/settings patch, in Host sanitiser shape.
// Legacy `endpoint`/`device` keys are gone on purpose: the address is `baseUrl`
// and the device belongs to the engine.
export function toLocalPatch(form) {
  const local = readLocalForm(form)
  const preset = presetFor(local.preset)
  // A hidden clone field must not reach an engine that cannot clone, so saving
  // under Kokoro clears the reference pair instead of sending it.
  const clones = preset.supports.clone === true
  return {
    preset: local.preset,
    baseUrl: local.baseUrl,
    model: local.model,
    voice: local.voice,
    format: local.format,
    refAudio: clones ? local.refAudio : '',
    refText: clones ? local.refText : '',
    language: local.language,
    timeoutMs: local.timeoutMs,
    firstRequestTimeoutMs: local.firstRequestTimeoutMs,
  }
}

// The status line for the local provider. Kinds: 'unconfigured' (required
// fields missing), 'unreachable' (the probe failed or never ran), 'unavailable'
// (never for local; only a Host marker can produce it) and 'ready'. Accepts
// `{ capabilities, settings }`, and tolerates the local capabilities segment or
// a whole capabilities object.
export function describeLocalStatus(input) {
  const source = isRecord(input) ? input : {}
  const capabilities = isRecord(source.capabilities) ? source.capabilities : undefined
  const local = isRecord(capabilities) && isRecord(capabilities.local) ? capabilities.local : (capabilities || {})
  const settings = isRecord(source.settings) ? source.settings : undefined
  const form = settings === undefined ? undefined : readLocalForm(settings)
  const validation = settings === undefined ? undefined : validateLocalForm(settings)
  const missing = validation === undefined ? [] : Object.keys(validation.errors)
  const configured = typeof local.configured === 'boolean' ? local.configured : undefined
  const reachable = typeof local.reachable === 'boolean' ? local.reachable : undefined
  const lastSuccessAt = Number.isFinite(local.lastSuccessAt) ? local.lastSuccessAt : undefined
  // No built-in platform refuses the local provider, but the Host may still
  // report it when a build lacks the feature.
  const unavailable = local.available === false || local.status === 'unavailable'
  // With settings the stored id wins; otherwise report whatever the Host says,
  // including ids this build does not know (the UI shows the Host label then).
  const hostPreset = typeof local.preset === 'string' && local.preset !== '' ? local.preset : CUSTOM_PRESET_ID
  const preset = form !== undefined ? form.preset : hostPreset
  let kind
  if (unavailable) kind = 'unavailable'
  else if (missing.length > 0) kind = 'unconfigured'
  else if (configured === false) kind = 'unconfigured'
  else if (reachable === false) kind = 'unreachable'
  else if (reachable === true) kind = 'ready'
  // Nothing configured and nothing probed: the form is still empty.
  else if (settings === undefined && configured === undefined) kind = 'unconfigured'
  // Fields look complete but no probe answered: report "not connected" and let
  // the caller show its checking state while `probed` is false.
  else kind = 'unreachable'
  return {
    kind,
    labelKey: LOCAL_STATUS_LABEL_KEYS[kind],
    hintKey: LOCAL_STATUS_HINT_KEYS[kind],
    preset,
    presetLabelKey: presetLabelKey(preset),
    configured,
    reachable,
    probed: reachable !== undefined,
    missing,
    lastSuccessAt: kind === 'ready' ? lastSuccessAt : undefined,
  }
}

// Classifies a failed /tts call for the shared error copy. A missing HTTP status
// means the request never reached the Host (connection refused, abort), so the
// message is "service not reachable"; 501 means this Host build cannot
// synthesize locally yet.
export function describeLocalFailure(failure) {
  const status = isRecord(failure) && Number.isInteger(failure.status) ? failure.status : undefined
  const message = isRecord(failure) && typeof failure.message === 'string' ? failure.message : ''
  if (status === 501) return { key: LOCAL_ERROR_KEYS.notImplemented, status, message }
  if (status === undefined) return { key: LOCAL_ERROR_KEYS.unreachable, status, message }
  return { key: LOCAL_ERROR_KEYS.requestFailed, status, message }
}

// Fields the form renders for a preset, in display order. The clone-only pair is
// absent for engines without cloning, so nobody hunts for `ref_audio` in a
// Kokoro setup (plan §2.3 rule 4).
export function visibleLocalFields(formOrPresetId) {
  const preset = resolvePreset(formOrPresetId)
  const fields = ['baseUrl', 'model', 'voice', 'format', 'language']
  if (preset.supports.clone === true) fields.push('refAudio', 'refText')
  return fields
}

function readVoiceList(payload) {
  const list = isRecord(payload) && Array.isArray(payload.voices) ? payload.voices : []
  const voices = []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const id = cleanText(entry.id, LOCAL_TEXT_LIMITS.voice)
    if (id === '') continue
    voices.push({
      id,
      label: cleanText(entry.label, LOCAL_TEXT_LIMITS.model) || id,
      lang: cleanText(entry.lang, VOICE_LANG_LIMIT),
    })
  }
  return voices
}

function storedSettings(payload) {
  return isRecord(payload) && isRecord(payload.settings) ? payload.settings : {}
}

export function localSynthesisTimeoutMs(form) {
  const { timeoutMs, firstRequestTimeoutMs } = readLocalForm(form)
  // Only the Host knows whether the engine is warm. Allow it to return its
  // own timeout error, including time to write and serve the resulting audio.
  return Math.max(timeoutMs, firstRequestTimeoutMs) + 5_000
}

export function changedLocalFields(form, baseline) {
  const next = toLocalPatch(form)
  if (!baseline) return next
  const previous = toLocalPatch(baseline)
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => previous[key] !== value))
}

function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return undefined
  const value = Number(timeoutMs)
  if (!Number.isFinite(value) || value <= 0) return undefined
  try {
    return AbortSignal.timeout(value)
  } catch {
    return undefined
  }
}

// Settings/status client over the injected transport. Every method is async and
// may reject with the transport error, except refreshVoices(), which resolves
// with `{ ok: false }` because the form then falls back to a free-text voice.
export function createLocalFormClient(options) {
  const source = isRecord(options) ? options : {}
  const transport = typeof source.request === 'function' ? source.request
    : typeof source.fetchJson === 'function' ? source.fetchJson : null
  if (transport === null) throw new TypeError('createLocalFormClient needs a request transport')
  const apiRoot = typeof source.apiRoot === 'string' ? source.apiRoot.replace(/\/+$/u, '') : ''

  async function send(method, path, body, timeoutMs) {
    const init = { method }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const signal = timeoutSignal(timeoutMs)
    if (signal !== undefined) init.signal = signal
    return transport(`${apiRoot}${path}`, init)
  }

  // Loads settings plus the status line; `probe: true` forces a fresh probe.
  async function load(loadOptions) {
    const probe = isRecord(loadOptions) && loadOptions.probe === true
    const [settingsPayload, capabilitiesPayload] = await Promise.all([
      send('GET', '/tts/settings', undefined, LOCAL_REQUEST_TIMEOUT_MS),
      // The status line is optional: an older Host without the local segment
      // must not stop the form from loading.
      send('GET', probe ? '/tts/capabilities?probe=1' : '/tts/capabilities', undefined, LOCAL_REQUEST_TIMEOUT_MS).catch(() => null),
    ])
    const settings = storedSettings(settingsPayload)
    const capabilities = isRecord(capabilitiesPayload) ? capabilitiesPayload : null
    return {
      settings,
      form: readLocalForm(settings),
      capabilities,
      status: describeLocalStatus({ capabilities, settings }),
    }
  }

  // Existing callers without a baseline can still submit an entire form.
  async function save(form, baseline) {
    const check = validateLocalForm(form)
    if (!check.ok) {
      const failure = new Error('invalid local read-aloud settings')
      failure.code = 'invalid'
      failure.errors = check.errors
      throw failure
    }
    const payload = await send('PUT', '/tts/settings', { settings: { local: changedLocalFields(form, baseline) } }, LOCAL_REQUEST_TIMEOUT_MS)
    const settings = storedSettings(payload)
    return { settings, form: readLocalForm(settings) }
  }

  // Synthesizes a sample sentence with the saved settings and resolves with
  // `{ url, mime, cached }`. `options.text` is required because the copy is
  // localised; `options.speed` rides along when present.
  async function test(form, testOptions) {
    const options2 = isRecord(testOptions) ? testOptions : {}
    const text = typeof options2.text === 'string' ? options2.text.trim() : ''
    if (text === '') {
      const failure = new Error('a sample sentence is required for the test')
      failure.code = 'invalid'
      throw failure
    }
    const draft = readLocalForm(form)
    const body = { provider: 'local', text, voice: draft.voice, cache: false }
    const speed = Number(options2.speed)
    if (options2.speed !== undefined && options2.speed !== '' && Number.isFinite(speed)) body.speed = speed
    const payload = await send('POST', '/tts/synthesize', body, localSynthesisTimeoutMs(draft))
    if (!isRecord(payload) || typeof payload.url !== 'string') {
      const failure = new Error('the local speech service returned no audio URL')
      failure.code = 'invalid'
      throw failure
    }
    return payload
  }

  // GET /tts/voices?provider=local; never rejects, so the UI can fall back.
  async function refreshVoices() {
    try {
      const payload = await send('GET', '/tts/voices?provider=local', undefined, LOCAL_REQUEST_TIMEOUT_MS)
      return {
        ok: true,
        voices: readVoiceList(payload),
        source: isRecord(payload) && payload.source === 'endpoint' ? 'endpoint' : 'default',
        error: null,
      }
    } catch (error) {
      return { ok: false, voices: [], source: 'default', error }
    }
  }

  return { load, save, test, refreshVoices }
}

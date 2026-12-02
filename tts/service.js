import { spawn as spawnProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import { replaceFile } from '../assets/atomic-file.mjs'

import { createTtsCache } from './cache.js'
import {
  EDGE_VOICES,
  createDeepseekProvider,
  createEdgeProvider,
  createLocalProvider,
  createMacosProvider,
  createOpenaiProvider,
  createWindowsProvider,
  TtsError,
  defaultRun,
} from './providers.js'
import {
  DEEPSEEK_VOICES,
  LOCAL_TTS_PRESETS,
  TTS_LIMITS,
  TTS_PROVIDERS,
  clampNumber,
  cleanText,
  findLocalPreset,
  sanitizeTtsSettings,
} from './settings.js'

// How long a reachability answer stays usable. Default capabilities calls never
// wait on the engine for longer than LOCAL_PROBE_TIMEOUT_MS, so a settings
// dialog cannot hang behind a stopped service.
const LOCAL_PROBE_TTL_MS = 15_000
const LOCAL_PROBE_TIMEOUT_MS = 250
const LOCAL_PROBE_FORCE_TIMEOUT_MS = 2000

/**
 * Read-aloud service: provider registry, sentence-sized synthesis, cache.
 */
export function createTtsService({
  rootDir,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  spawn = spawnProcess,
  run = null,
  resolveSecret = async () => '',
  websocket = null,
  logger = console,
} = {}) {
  if (typeof rootDir !== 'string' || rootDir === '') throw new TypeError('a root directory is required')
  const settingsPath = join(rootDir, 'tts.json')
  const cache = createTtsCache({ rootDir })
  let settings = sanitizeTtsSettings(undefined)
  let pendingWrite = Promise.resolve()
  let readyPromise = Promise.resolve()

  // Selection read-aloud synthesizes into `tts-scratch/` and never touches the
  // sentence cache. Stale scratch files are pruned once when the service starts
  // (this factory runs during Host composition) and again before every uncached
  // synthesis, so a long reading session cannot accumulate them.
  let scratchCleanup = null

  function cleanScratchOnce() {
    if (scratchCleanup === null) {
      scratchCleanup = cache.scratch.clean().catch((error) => {
        logger.warn?.(`bookshelf: TTS scratch cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
        return 0
      })
    }
    return scratchCleanup
  }

  void cleanScratchOnce()

  const providers = new Map()
  providers.set('deepseek', createDeepseekProvider({ fetchImpl, resolveSecret }))
  providers.set('openai', createOpenaiProvider({ fetchImpl, getSettings: () => settings, resolveSecret }))
  providers.set('macos', createMacosProvider({ platform, spawn, rootDir, run: run ?? defaultRun(spawn) }))
  providers.set('windows', createWindowsProvider({ platform, run: run ?? defaultRun(spawn), rootDir }))
  providers.set('edge', createEdgeProvider({ WebSocketImpl: websocket || globalThis.WebSocket }))
  providers.set('local', createLocalProvider({ fetchImpl, getSettings: () => settings }))

  // Local-engine status for the settings line: the probe result, the last
  // successful synthesis and the last failure (the UI explains "not started"
  // from this instead of waiting for a speech request to fail).
  const localStatus = { reachable: null, lastSuccessAt: null, lastError: null, probedAt: 0 }
  let localProbePending = null

  function invalidateLocalProbe() {
    localStatus.probedAt = 0
  }

  function recordLocalSuccess() {
    localStatus.reachable = true
    localStatus.lastSuccessAt = Date.now()
    localStatus.lastError = null
    localStatus.probedAt = Date.now()
  }

  function recordLocalFailure(error) {
    localStatus.lastError = {
      at: Date.now(),
      status: error instanceof TtsError ? error.status : 502,
      message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    }
    // The next capabilities call re-probes: a failed request says nothing about
    // whether the process is listening (the model may simply have crashed).
    invalidateLocalProbe()
  }

  async function probeLocal({ force = false } = {}) {
    const now = Date.now()
    if (settings.local.baseUrl === '') {
      localStatus.reachable = false
      localStatus.probedAt = now
      return localStatus
    }
    if (!force && localStatus.probedAt !== 0 && now - localStatus.probedAt < LOCAL_PROBE_TTL_MS) return localStatus
    if (!force && localProbePending !== null) return localProbePending
    const pending = (async () => {
      let reachable = false
      try {
        reachable = await provider('local').reachable({
          timeoutMs: force ? LOCAL_PROBE_FORCE_TIMEOUT_MS : LOCAL_PROBE_TIMEOUT_MS,
        })
      } catch {
        reachable = false
      }
      localStatus.reachable = reachable
      localStatus.probedAt = Date.now()
      return localStatus
    })()
    localProbePending = pending
    try {
      return await pending
    } finally {
      if (localProbePending === pending) localProbePending = null
    }
  }

  async function readSettingsFile() {
    try {
      const raw = await fs.readFile(settingsPath, 'utf8')
      const parsed = JSON.parse(raw)
      settings = withPlatformProvider(sanitizeTtsSettings(parsed && parsed.settings ? parsed.settings : parsed))
    } catch (error) {
      if (error && error.code !== 'ENOENT') logger.warn?.(`bookshelf: could not read tts.json: ${error.message}`)
      settings = withPlatformProvider(sanitizeTtsSettings(undefined))
    }
    return settings
  }

  function updateSettings(patch) {
    const runWrite = async () => {
      await readyPromise
      const fields = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
      const next = { ...settings, ...fields }
      for (const section of ['openai', 'deepseek', 'edge', 'local']) {
        const changes = fields[section]
        next[section] = changes && typeof changes === 'object' && !Array.isArray(changes)
          ? { ...settings[section], ...changes } : settings[section]
      }
      const merged = sanitizeTtsSettings(next)
      await fs.mkdir(rootDir, { recursive: true })
      const temporary = `${settingsPath}.${process.pid}.tmp`
      await fs.writeFile(temporary, JSON.stringify({ version: 1, settings: merged }, null, 2))
      await replaceFile(temporary, settingsPath)
      settings = merged
      invalidateLocalProbe()
      return merged
    }
    const pending = pendingWrite.then(runWrite, runWrite)
    pendingWrite = pending.catch(() => undefined)
    return pending
  }

  function getSettings() {
    return settings
  }

  function provider(id) {
    const found = providers.get(id)
    if (found === undefined) throw new TtsError(400, `unknown TTS provider: ${id}`)
    return found
  }

  function cacheNames(providerId, voice, speed, text, config, implicitVoice) {
    const hash = (...fields) => createHash('sha256').update(fields.join('\0')).digest('hex')
    if (providerId === 'local') {
      const local = config.local
      const reference = local.refAudio || local.refText
        ? createHash('sha256').update(`${local.refAudio}\0${local.refText}`).digest('hex').slice(0, 16) : ''
      // A pre-release local cache entry may contain misclassified audio or a web page.
      return [hash(providerId, 'v2', local.baseUrl, local.format, local.preset, local.model, voice, reference, speed, text)]
    }
    if (providerId === 'openai') {
      const { baseUrl, format, model } = config.openai
      return [hash(providerId, baseUrl, format, '', model, voice, '', speed, text)]
    }

    // Write the stable 0.6.6 name. Read the 0.7.0 development name too so an
    // upgrade from either build can reuse audio without calling the provider.
    const providerDefault = (providerId === 'deepseek' && voice === DEEPSEEK_VOICES[0].id)
      || (providerId === 'edge' && voice === EDGE_VOICES[0].id)
    const legacyVoice = implicitVoice && providerDefault ? '' : voice
    return [hash(providerId, legacyVoice, speed, text), hash(providerId, '', '', voice, '', speed, text)]
  }

  /**
   * The voice actually sent to the provider. The local engine falls back to its
   * own voice (then the preset default) instead of the global voice, which
   * belongs to the system/cloud providers; hashing it keeps a voice change from
   * replaying old audio.
   */
  function effectiveVoice(providerId, requested) {
    const clean = cleanText(requested, TTS_LIMITS.maxVoiceLength)
    if (clean !== '') return clean
    if (providerId === 'local') {
      return cleanText(settings.local.voice, TTS_LIMITS.maxVoiceLength) || findLocalPreset(settings.local.preset).voice
    }
    return settings.voice || settings[providerId]?.voice || ''
  }

  async function synthesize({ provider: providerId, voice, text, speed, cache: cacheEnabled } = {}) {
    if (providerId !== undefined && providerId !== '' && !TTS_PROVIDERS.includes(providerId)) {
      throw new TtsError(400, `unknown TTS provider: ${providerId}`)
    }
    const id = providerId !== undefined && providerId !== '' ? providerId : settings.provider
    if (!providerAvailable(id)) {
      throw new TtsError(400, `${providers.get(id)?.label || id} 在当前系统上不可用`)
    }
    const config = settings
    const target = provider(id)
    if (typeof text !== 'string') throw new TtsError(400, 'text is required')
    const utterance = text.replace(/\s+/g, ' ').trim()
    if (utterance === '') throw new TtsError(400, 'text is required')
    if (utterance.length > TTS_LIMITS.maxTextChars) {
      throw new TtsError(413, `a sentence may be at most ${TTS_LIMITS.maxTextChars} characters`)
    }
    const rate = Math.round(clampNumber(speed, 0.5, 2, settings.speed) * 100) / 100
    const voiceId = effectiveVoice(id, voice)
    // Only a literal `false` opts out of the cache, so every existing caller and
    // an unset request field stay on the unchanged default path.
    const useCache = cacheEnabled !== false
    const implicitVoice = !cleanText(voice, TTS_LIMITS.maxVoiceLength) && !config.voice
    const names = useCache ? cacheNames(id, voiceId, rate, utterance, config, implicitVoice) : []
    if (useCache) {
      // A broken cache directory must degrade to "no cache", not to a failed read.
      try {
        for (const name of names) {
          for (const ext of ['.wav', '.mp3']) {
            const filename = `${name}${ext}`
            const audio = await cache.get(filename)
            if (audio !== null) return { audio, mime: ext === '.wav' ? 'audio/wav' : 'audio/mpeg', ext, name: filename, cached: true }
          }
        }
      } catch (error) {
        logger.warn?.(`bookshelf: TTS cache read failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    let result
    try {
      result = await target.synthesize({ text: utterance, voice: voiceId, speed: rate, config })
    } catch (error) {
      if (id === 'local') recordLocalFailure(error)
      throw error
    }
    if (!result || !Buffer.isBuffer(result.audio) || result.audio.length === 0) {
      throw new TtsError(502, '语音服务没有返回音频')
    }
    if (id === 'local') recordLocalSuccess()
    const { audio, mime, ext } = result
    if (ext !== '.wav' && ext !== '.mp3') throw new TtsError(502, '语音服务返回了不支持的音频格式')
    if (useCache && audio.length <= TTS_LIMITS.maxCacheBytes) {
      const filename = `${names[0]}${ext}`
      try {
        await cache.put(filename, audio)
        return { audio, mime, ext, name: filename, cached: false }
      } catch (error) {
        logger.warn?.(`bookshelf: TTS cache write failed: ${error.message}`)
      }
    }
    // Both selection audio and a failed cache write need a playable URL.
    const scratchName = cache.scratch.name(ext)
    await cache.scratch.clean()
    try {
      await cache.scratch.put(scratchName, audio)
    } catch (error) {
      logger.warn?.(`bookshelf: TTS scratch write failed: ${error.message}`)
      throw new TtsError(500, '无法写入临时音频文件')
    }
    return { audio, mime, ext, name: scratchName, cached: false, temporary: true }
  }

  const PLATFORM_PROVIDERS = { macos: 'darwin', windows: 'win32' }

  // Whether a provider can run here at all: the system-voice providers are
  // bound to their OS, the cloud ones and the placeholder are not.
  function providerAvailable(id) {
    const required = PLATFORM_PROVIDERS[id]
    return required === undefined || required === platform
  }

  function defaultProviderFor(platformName) {
    if (platformName === 'win32') return 'windows'
    if (platformName === 'darwin') return 'macos'
    return 'edge'
  }

  // A settings file moved between machines can name a provider this OS cannot
  // run; fall back to the platform default instead of failing every sentence.
  function withPlatformProvider(value) {
    if (providerAvailable(value.provider)) return value
    return { ...value, provider: defaultProviderFor(platform), voice: '' }
  }

  /**
   * Everything the settings UI needs in one answer. The local engine is probed
   * from a short-lived cache: the default call waits at most 250 ms, while
   * `?probe=1` (the explicit "test connection" action) refreshes it with a
   * 2 s budget. Other providers keep their existing shape exactly.
   */
  async function capabilities({ probe = false } = {}) {
    await probeLocal({ force: probe === true })
    const list = []
    for (const id of TTS_PROVIDERS) {
      const item = providers.get(id)
      let voices = []
      try {
        // The local voice list lives behind the engine: capabilities must not
        // wait for a service that may be stopped, so /tts/voices fetches it.
        voices = id === 'local' ? item.defaultVoices() : await item.voices()
      } catch {
        voices = []
      }
      list.push({
        id,
        label: item.label,
        configured: await item.configured(),
        available: providerAvailable(id),
        platforms: PLATFORM_PROVIDERS[id] === undefined ? ['*'] : [PLATFORM_PROVIDERS[id]],
        voices,
        supports: { speed: true, autoVoice: id === 'macos' || id === 'windows' || id === 'edge' },
      })
    }
    const local = settings.local
    const preset = findLocalPreset(local.preset)
    return {
      providers: list,
      settings,
      cache: await cache.stats(),
      platform,
      defaultProvider: defaultProviderFor(platform),
      local: {
        configured: list.find((item) => item.id === 'local').configured,
        reachable: localStatus.reachable === true,
        lastSuccessAt: localStatus.lastSuccessAt,
        lastError: localStatus.lastError,
        preset: local.preset,
        format: local.format,
        // Cloning and streaming are preset facts; automatic voice selection
        // stays a system-voice feature (macos/windows/edge only).
        supports: { clone: preset.supports.clone, streaming: preset.supports.streaming, autoVoice: false },
        voicesEndpoint: preset.voicesEndpoint === true,
        presets: LOCAL_TTS_PRESETS.map((item) => ({
          id: item.id,
          label: item.label,
          baseUrl: item.baseUrl,
          model: item.model,
          voice: item.voice,
          format: item.format,
          voicesEndpoint: item.voicesEndpoint,
          supports: { clone: item.supports.clone, streaming: item.supports.streaming },
        })),
      },
    }
  }

  const AUDIO_NAME = /^[0-9a-f]{64}\.(wav|mp3)$/

  // Audio is played from a same-origin URL, so the browser media element only
  // needs the plain Host URL: no blob:, no CSP exception. Cached sentences use a
  // content hash; uncached selection audio uses a random scratch name, and both
  // are looked up behind the same strict name pattern.
  async function readAudio(name) {
    if (typeof name !== 'string' || !AUDIO_NAME.test(name)) return null
    const mime = name.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg'
    const cached = await cache.get(name)
    if (cached !== null) return { audio: cached, mime }
    const scratch = await cache.scratch.get(name)
    if (scratch !== null) return { audio: scratch, mime }
    return null
  }

  async function voices(providerId) {
    if (providerId !== undefined && providerId !== '') return provider(providerId).voices()
    const all = {}
    for (const id of TTS_PROVIDERS) all[id] = await providers.get(id).voices()
    return all
  }

  // The local voice list also reports where it came from, so the form can tell
  // "the engine listed these" from "the preset default" without guessing.
  async function localVoices() {
    return provider('local').voicesInfo()
  }

  return {
    load() {
      // The startup cleanup runs once; awaiting it here keeps `ready()` honest for
      // callers that want the scratch directory settled before the first request.
      readyPromise = Promise.all([readSettingsFile(), cleanScratchOnce()]).then(([value]) => value)
      return readyPromise
    },
    ready() {
      return readyPromise
    },
    getSettings,
    updateSettings,
    capabilities,
    voices,
    localVoices,
    readAudio,
    synthesize,
    cache,
  }
}

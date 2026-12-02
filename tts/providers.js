import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import { DEEPSEEK_VOICES, TTS_LIMITS, clampNumber, cleanText, findLocalPreset } from './settings.js'

// Speech provider transports. Each factory returns the same contract: an id,
// a label, configured()/voices(), and synthesize() returning audio bytes. The
// local engine additionally exposes defaultVoices()/voicesInfo()/reachable()
// so the capabilities call never waits on an engine that may be stopped.

export class TtsError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
    this.name = 'TtsError'
  }
}

export const DEEPSEEK_TTS_URL = 'https://api.deepseek.com/v1/tools/tts'

// ------------------------------------------------------------------ providers

function withTimeout(controller, ms) {
  const timer = setTimeout(() => controller.abort(), ms)
  return () => clearTimeout(timer)
}

async function readErrorBody(response) {
  let body
  try {
    body = await response.text()
  } catch {
    return ''
  }
  try {
    const parsed = JSON.parse(body)
    const message = parsed && (parsed.error?.message || parsed.message || parsed.error)
    if (typeof message === 'string' && message !== '') return message.slice(0, 300)
  } catch {
    // Not JSON; fall through to the trimmed body.
  }
  return body.trim().slice(0, 300)
}

function providerError(provider, status, message, body) {
  const detail = body !== '' ? body : message
  if (provider === 'deepseek') {
    if (status === 400) return new TtsError(422, `DeepSeek 拒绝朗读这段文字（内容审核或无有效文本）：${detail}`)
    if (status === 429) return new TtsError(429, 'DeepSeek 语音并发已满，请稍后重试')
    if (status === 503 || status === 504) return new TtsError(503, 'DeepSeek 语音服务繁忙，请稍后重试')
    if (status === 401 || status === 403) return new TtsError(403, 'DeepSeek API Key 无效或未配置')
  }
  if (status === 401 || status === 403) return new TtsError(403, `${provider}：密钥无效或未配置（${detail}）`)
  if (status === 429) return new TtsError(429, `${provider} 请求过于频繁，请稍后重试`)
  return new TtsError(502, `${provider} 合成失败（HTTP ${status}）：${detail}`)
}

function createDeepseekProvider({ fetchImpl, resolveSecret }) {
  return {
    id: 'deepseek',
    label: 'DeepSeek 语音',
    async configured() {
      return (await resolveSecret('deepseek')) !== ''
    },
    voices() {
      return DEEPSEEK_VOICES.slice()
    },
    async synthesize({ text, voice, speed }) {
      const key = await resolveSecret('deepseek')
      if (key === '') throw new TtsError(403, 'DeepSeek API Key 未配置')
      const controller = new AbortController()
      const stop = withTimeout(controller, 60_000)
      try {
        const response = await fetchImpl(DEEPSEEK_TTS_URL, {
          method: 'POST',
          signal: controller.signal,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            text,
            voice_id: DEEPSEEK_VOICES.some((item) => item.id === voice) ? voice : 'stella',
            format: 'wav',
          }),
        })
        if (!response.ok) throw providerError('deepseek', response.status, '', await readErrorBody(response))
        const audio = Buffer.from(await response.arrayBuffer())
        if (audio.length === 0) throw new TtsError(502, 'DeepSeek 返回了空音频')
        return { audio, mime: 'audio/wav', ext: '.wav', speed }
      } catch (error) {
        if (error instanceof TtsError) throw error
        if (error && error.name === 'AbortError') throw new TtsError(504, 'DeepSeek 语音合成超时')
        throw new TtsError(502, `DeepSeek 语音连接失败：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        stop()
      }
    },
  }
}

/**
 * Shared transport for every OpenAI-shaped `/audio/speech` endpoint: one POST,
 * one audio body. Mappers differ (auth, clone fields, error copy), so the
 * caller supplies the body and the HTTP-to-error mapping; transport failures
 * (AbortError from the timeout, connection refused) propagate to the caller.
 */
async function requestSpeechBytes({ fetchImpl, url, headers, body, timeoutMs, onHttpError }) {
  const controller = new AbortController()
  const stop = withTimeout(controller, timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify(body),
    })
    if (!response.ok) throw onHttpError(response.status, await readErrorBody(response))
    const audio = Buffer.from(await response.arrayBuffer())
    const contentType = String(response.headers.get('content-type') || '').toLowerCase()
    // Some engines report the PCM sample rate of a raw stream instead of
    // wrapping it; both spellings are in the wild.
    const sampleRate = Number(response.headers.get('x-sample-rate') || response.headers.get('x-audio-sample-rate'))
    return { audio, contentType, sampleRate }
  } finally {
    stop()
  }
}

function createOpenaiProvider({ fetchImpl, getSettings, resolveSecret }) {
  return {
    id: 'openai',
    label: 'OpenAI 兼容语音',
    async configured() {
      const settings = getSettings()
      return settings.openai.baseUrl !== '' && (await resolveSecret('openai')) !== ''
    },
    voices() {
      // The OpenAI speech contract has no voice-list endpoint; these are the
      // well-known names, and the settings field accepts anything else.
      // `lang` is only a hint: these voices are multilingual, and auto voice
      // selection leaves them alone.
      return [
        { id: 'alloy', label: 'alloy', lang: 'en-US' }, { id: 'echo', label: 'echo', lang: 'en-US' },
        { id: 'fable', label: 'fable', lang: 'en-US' }, { id: 'onyx', label: 'onyx', lang: 'en-US' },
        { id: 'nova', label: 'nova', lang: 'en-US' }, { id: 'shimmer', label: 'shimmer', lang: 'en-US' },
        { id: 'anna', label: 'anna（硅基流动）', lang: 'zh-CN' }, { id: 'bella', label: 'bella（硅基流动）', lang: 'zh-CN' },
      ]
    },
    async synthesize({ text, voice, speed, config = getSettings() }) {
      const settings = config.openai
      if (settings.baseUrl === '') throw new TtsError(400, 'OpenAI 兼容服务的 Base URL 未配置')
      const key = await resolveSecret('openai')
      if (key === '') throw new TtsError(403, 'OpenAI 兼容服务的 API Key 未配置')
      try {
        const { audio, contentType } = await requestSpeechBytes({
          fetchImpl,
          url: `${settings.baseUrl}/audio/speech`,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: {
            model: settings.model,
            input: text,
            voice: voice || settings.voice,
            response_format: settings.format,
            speed: Math.round(clampNumber(speed, 0.5, 2, 1) * 100) / 100,
          },
          timeoutMs: 60_000,
          onHttpError: (status, detail) => providerError('openai', status, '', detail),
        })
        if (audio.length === 0) throw new TtsError(502, '语音服务返回了空音频')
        const mime = contentType.startsWith('audio/') ? contentType.split(';')[0] : settings.format === 'wav' ? 'audio/wav' : 'audio/mpeg'
        const ext = mime.includes('wav') ? '.wav' : '.mp3'
        return { audio, mime, ext, speed }
      } catch (error) {
        if (error instanceof TtsError) throw error
        if (error && error.name === 'AbortError') throw new TtsError(504, '语音合成超时')
        throw new TtsError(502, `语音连接失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}

const SAY_VOICE_PATTERN = /^(.+?)\s*\((.+)\)\s+([A-Za-z]{2,3}[_-][A-Za-z0-9_-]+)\s*(?:#\s*(.*))?$/

function parseSayVoices(output) {
  // `say -v '?'` lists the display name (which may itself contain parentheses,
  // and is reused across locales: "Reed (德语（德国）)", "Reed (英语（美国）)") and
  // the locale. The display name is what `say -v` accepts, so it is the id; a
  // bare name like "Reed" would always resolve to the first locale (German).
  const voices = []
  const seen = new Set()
  for (const raw of String(output).split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const hash = line.indexOf('#')
    const head = (hash === -1 ? line : line.slice(0, hash)).trim()
    const sample = hash === -1 ? '' : line.slice(hash + 1).trim()
    const match = /^(.*\S)\s{2,}([A-Za-z]{2,3}[_-][A-Za-z0-9_-]+)\s*$/.exec(head)
    if (match === null) continue
    const display = match[1].trim()
    if (display === '' || seen.has(display)) continue
    seen.add(display)
    voices.push({
      id: display,
      name: display,
      label: display,
      lang: match[2].replace('_', '-'),
      sample,
    })
  }
  return voices
}

function createMacosProvider({ platform, spawn, rootDir, run }) {
  let voicesCache = null
  let voicesAt = 0

  async function listVoices() {
    if (platform !== 'darwin') return []
    if (voicesCache !== null && Date.now() - voicesAt < 60 * 60 * 1000) return voicesCache
    try {
      const { stdout } = await run('/usr/bin/say', ['-v', '?'], { timeout: 10_000 })
      voicesCache = parseSayVoices(stdout)
      voicesAt = Date.now()
      return voicesCache
    } catch {
      return []
    }
  }

  return {
    id: 'macos',
    label: '本机语音（macOS say）',
    async configured() {
      return platform === 'darwin'
    },
    voices: listVoices,
    async synthesize({ text, voice, speed }) {
      if (platform !== 'darwin') throw new TtsError(400, '本机语音只支持 macOS')
      // The voice id is the full `say` display name, so a locale-specific voice
      // is honoured instead of silently falling back to another language.
      const name = cleanText(voice, TTS_LIMITS.maxVoiceLength)
      // say has no "speed multiplier": words per minute is the closest control.
      const rate = String(Math.round(clampNumber(175 * clampNumber(speed, 0.5, 2, 1), 90, 400)))
      const directory = join(rootDir, 'tts-tmp')
      await fs.mkdir(directory, { recursive: true })
      const target = join(directory, `${randomUUID()}.wav`)
      const speak = (voiceName) => {
        const args = voiceName === null
          ? ['-r', rate, '-o', target, '--data-format=LEI16@22050', text]
          : ['-v', voiceName, '-r', rate, '-o', target, '--data-format=LEI16@22050', text]
        return run('/usr/bin/say', args, { timeout: 60_000 })
      }
      try {
        await speak(name === '' ? null : name)
        const audio = await fs.readFile(target)
        if (audio.length === 0) throw new TtsError(502, '本机语音返回了空音频')
        return { audio, mime: 'audio/wav', ext: '.wav', speed }
      } catch (error) {
        if (error instanceof TtsError) throw error
        throw new TtsError(502, `本机语音合成失败：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        await fs.rm(target, { force: true }).catch(() => undefined)
      }
    },
  }
}

// ------------------------------------------------------------------ Edge TTS

// Public read-aloud credentials used by the Edge browser and by every
// open-source Edge TTS client; they are not user secrets.
const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const EDGE_WSS = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1'
const EDGE_CHROMIUM = process.env.BOOKSHELF_EDGE_CHROMIUM || '143.0.3650.75'
const EDGE_GEC_VERSION = process.env.BOOKSHELF_EDGE_GEC_VERSION || `1-${EDGE_CHROMIUM}`
const EDGE_WIN_EPOCH_SECONDS = 11644473600n
const EDGE_ROUNDING_TICKS = 3000000000n

// A curated subset is enough for the UI and keeps the Host offline-capable;
// the service itself accepts any voice name in this list.
export const EDGE_VOICES = Object.freeze([
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', lang: 'zh-CN', label: '晓晓 · 女声' },
  { id: 'zh-CN-XiaoxuanNeural', name: '晓萱', lang: 'zh-CN', label: '晓萱 · 女声（默认）' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊', lang: 'zh-CN', label: '晓伊 · 女声' },
  { id: 'zh-CN-YunxiNeural', name: '云希', lang: 'zh-CN', label: '云希 · 男声' },
  { id: 'zh-CN-YunyangNeural', name: '云扬', lang: 'zh-CN', label: '云扬 · 男声（新闻）' },
  { id: 'zh-CN-YunjianNeural', name: '云健', lang: 'zh-CN', label: '云健 · 男声（解说）' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻', lang: 'zh-TW', label: '曉臻 · 女声' },
  { id: 'zh-TW-HsiaoYuNeural', name: '曉雨', lang: 'zh-TW', label: '曉雨 · 女声' },
  { id: 'zh-TW-YunJheNeural', name: '雲哲', lang: 'zh-TW', label: '雲哲 · 男声' },
  { id: 'zh-HK-HiuGaaiNeural', name: '曉佳', lang: 'zh-HK', label: '曉佳 · 女声' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼', lang: 'zh-HK', label: '曉曼 · 女声' },
  { id: 'zh-HK-WanLungNeural', name: '雲龍', lang: 'zh-HK', label: '雲龍 · 男声' },
  { id: 'en-US-AriaNeural', name: 'Aria', lang: 'en-US', label: 'Aria · female' },
  { id: 'en-US-JennyNeural', name: 'Jenny', lang: 'en-US', label: 'Jenny · female' },
  { id: 'en-US-GuyNeural', name: 'Guy', lang: 'en-US', label: 'Guy · male' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia', lang: 'en-GB', label: 'Sonia · female' },
  { id: 'ja-JP-NanamiNeural', name: '七海', lang: 'ja-JP', label: '七海 · 女声' },
  { id: 'ko-KR-SunHiNeural', name: '선히', lang: 'ko-KR', label: '선히 · 女声' },
  { id: 'de-DE-KatjaNeural', name: 'Katja', lang: 'de-DE', label: 'Katja · weiblich' },
  { id: 'fr-FR-DeniseNeural', name: 'Denise', lang: 'fr-FR', label: 'Denise · féminin' },
  { id: 'es-ES-ElviraNeural', name: 'Elvira', lang: 'es-ES', label: 'Elvira · femenino' },
  { id: 'ru-RU-SvetlanaNeural', name: 'Svetlana', lang: 'ru-RU', label: 'Svetlana · женский' },
])

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// Sec-MS-GEC = SHA256(ticks + trusted token), ticks rounded down to a
// five-minute window; a stale value is rejected with 403.
export function edgeGecToken(nowMs = Date.now()) {
  const ticks = (BigInt(Math.floor(nowMs / 1000)) + EDGE_WIN_EPOCH_SECONDS) * 10000000n
  const rounded = ticks - (ticks % EDGE_ROUNDING_TICKS)
  return createHash('sha256').update(String(rounded) + EDGE_TRUSTED_TOKEN, 'ascii').digest('hex').toUpperCase()
}

/**
 * The public read-aloud endpoint authenticates through QUERY parameters, so the
 * platform WebSocket can be used directly (the reference implementation,
 * node-edge-tts and this plugin all take this route). Protocol: speech.config
 * and SSML frames out, binary frames whose audio payload follows the
 * `Path:audio` marker, and a text `turn.end` frame when finished.
 */
function createEdgeProvider({ WebSocketImpl }) {
  const makeSocket = (url, headers) => new WebSocketImpl(url, { headers })

  function variantFor(voice, text, speed) {
    const locale = String(voice).split('-').slice(0, 2).join('-') || 'zh-CN'
    const rate = Math.round((clampNumber(speed, 0.5, 2, 1) - 1) * 100)
    return { locale, rate: `${rate >= 0 ? '+' : ''}${rate}%`, pitch: '+0Hz', volume: '+0%' }
  }

  function speakOnce({ chosen, text, speed }) {
    return new Promise((resolve, reject) => {
      const connectionId = randomBytes(16).toString('hex')
      const url = `${EDGE_WSS}?Ocp-Apim-Subscription-Key=${EDGE_TRUSTED_TOKEN}`
        + `&Sec-MS-GEC=${edgeGecToken()}`
        + `&Sec-MS-GEC-Version=${EDGE_GEC_VERSION}`
        + `&ConnectionId=${connectionId}`
      let socket
      try {
        socket = makeSocket(url, {
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM.split('.')[0]}.0.0.0 Safari/537.36 Edg/${EDGE_CHROMIUM.split('.')[0]}.0.0.0`,
          'Accept-Encoding': 'gzip, deflate, br, zstd',
          'Accept-Language': 'en-US,en;q=0.9',
        })
      } catch (error) {
        reject(new TtsError(502, `Edge 语音合成失败：${error instanceof Error ? error.message : String(error)}`))
        return
      }
      socket.binaryType = 'arraybuffer'
      const chunks = []
      let settled = false
      let pendingError = null
      let errorTimer = null
      const timer = setTimeout(() => {
        finish(new TtsError(504, 'Edge 语音服务没有在 20 秒内返回音频'))
      }, 20_000)
      function closeSocket() {
        try {
          socket.close()
        } catch {
          // Already gone.
        }
      }
      function finish(error) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (errorTimer !== null) clearTimeout(errorTimer)
        closeSocket()
        if (error) {
          reject(error instanceof TtsError ? error : new TtsError(502, `Edge 语音合成失败：${error instanceof Error ? error.message : String(error)}`))
          return
        }
        const audio = Buffer.concat(chunks)
        if (audio.length < 100) {
          reject(new TtsError(502, `Edge 语音服务返回的音频过短（${audio.length} 字节）`))
          return
        }
        resolve({ audio, mime: 'audio/mpeg', ext: '.mp3', speed })
      }
      socket.onopen = () => {
        const { locale, rate, pitch, volume } = variantFor(chosen, text, speed)
        const config = {
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'true' },
                outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
              },
            },
          },
        }
        const ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts"'
          + ` xml:lang="${escapeXml(locale)}"><voice name="${escapeXml(chosen)}">`
          + `<prosody rate="${escapeXml(rate)}" pitch="${escapeXml(pitch)}" volume="${escapeXml(volume)}">`
          + `${escapeXml(text)}</prosody></voice></speak>`
        socket.send(`Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${JSON.stringify(config)}`)
        socket.send(`X-RequestId:${randomBytes(16).toString('hex')}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`)
      }
      socket.onmessage = (event) => {
        if (settled) return
        const data = event && event.data
        if (typeof data === 'string') {
          if (data.includes('Path:turn.end')) finish(null)
          return
        }
        if (data === undefined || data === null) return
        const raw = Buffer.from(data)
        const marker = Buffer.from('Path:audio\r\n')
        const index = raw.indexOf(marker)
        if (index >= 0) {
          const payload = raw.subarray(index + marker.length)
          if (payload.length > 0) chunks.push(payload)
        } else if (raw.length > 0) {
          chunks.push(raw)
        }
      }
      socket.onerror = (event) => {
        pendingError = new Error(`Edge 连接出错${event && event.message ? `：${event.message}` : ''}`)
        if (errorTimer !== null) clearTimeout(errorTimer)
        errorTimer = setTimeout(() => finish(pendingError), 1200)
      }
      socket.onclose = (event) => {
        if (settled) return
        const code = event && event.code
        const reason = event && event.reason ? ` ${String(event.reason).slice(0, 100)}` : ''
        finish(pendingError || new Error(`Edge 连接提前关闭（${code ?? '未知状态'}）${reason}`))
      }
    })
  }

  return {
    id: 'edge',
    label: 'Edge 语音（微软，无需 Key）',
    async configured() {
      return typeof WebSocketImpl === 'function'
    },
    async voices() {
      return EDGE_VOICES.slice()
    },
    async synthesize({ text, voice, speed }) {
      if (typeof WebSocketImpl !== 'function') {
        throw new TtsError(501, '当前 Node 运行时不支持 WebSocket，Edge 语音不可用')
      }
      const chosen = EDGE_VOICES.some((item) => item.id === voice) ? voice : EDGE_VOICES[0].id
      let lastError = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await speakOnce({ chosen, text, speed })
        } catch (error) {
          lastError = error
          const message = error instanceof Error ? error.message : String(error)
          // A removed voice or an auth rejection will not improve on retry.
          if (/401|403|1007|Unsupported voice|不支持/i.test(message)) break
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 800))
        }
      }
      throw lastError instanceof TtsError
        ? lastError
        : new TtsError(502, `Edge 语音合成失败：${lastError instanceof Error ? lastError.message : String(lastError)}`)
    },
  }
}

const POWERSHELL = 'powershell.exe'

function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Windows system voices through the .NET System.Speech API: same contract as
 * the macOS `say` provider, different engine and voice identifiers.
 */
function createWindowsProvider({ platform, run, rootDir }) {
  let voicesCache = null
  let voicesAt = 0
  const available = platform === 'win32'

  async function listVoices() {
    if (!available) return []
    if (voicesCache !== null && Date.now() - voicesAt < 60 * 60 * 1000) return voicesCache
    const script = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      "$s.GetInstalledVoices() | ForEach-Object { $i = $_.VoiceInfo; [pscustomobject]@{ name = $i.Name; culture = $i.Culture.Name; gender = [string]$i.Gender } } | ConvertTo-Json -Compress",
    ].join('; ')
    try {
      const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20_000 })
      const parsed = JSON.parse(String(stdout || '[]').trim() || '[]')
      const list = Array.isArray(parsed) ? parsed : [parsed]
      voicesCache = list
        .map((item) => ({
          id: String(item.name || ''),
          name: String(item.name || ''),
          label: `${item.name}${item.culture ? ` · ${item.culture}` : ''}`,
          lang: String(item.culture || '').replace('_', '-'),
          gender: item.gender ? String(item.gender) : '',
        }))
        .filter((voice) => voice.id !== '')
      voicesAt = Date.now()
      return voicesCache
    } catch {
      return []
    }
  }

  return {
    id: 'windows',
    label: '本机语音（Windows SAPI）',
    async configured() {
      return available
    },
    voices: listVoices,
    async synthesize({ text, voice, speed }) {
      if (!available) throw new TtsError(400, '本机语音（Windows）只支持 Windows')
      const name = cleanText(voice, TTS_LIMITS.maxVoiceLength)
      // SAPI rate is an integer from -10 (slowest) to 10 (fastest).
      const rate = Math.round(Math.min(10, Math.max(-10, (clampNumber(speed, 0.5, 2, 1) - 1) * 10)))
      const directory = join(rootDir, 'tts-tmp')
      await fs.mkdir(directory, { recursive: true })
      const target = join(directory, `${randomUUID()}.wav`)
      const script = [
        'Add-Type -AssemblyName System.Speech',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
        name === '' ? '' : `$s.SelectVoice(${powershellQuote(name)})`,
        `$s.Rate = ${rate}`,
        `$s.SetOutputToWaveFile(${powershellQuote(target)})`,
        `$s.Speak(${powershellQuote(text)})`,
        '$s.Dispose()',
      ].filter(Boolean).join('; ')
      try {
        await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 60_000 })
        const audio = await fs.readFile(target)
        if (audio.length === 0) throw new TtsError(502, '本机语音返回了空音频')
        return { audio, mime: 'audio/wav', ext: '.wav', speed }
      } catch (error) {
        if (error instanceof TtsError) throw error
        throw new TtsError(502, `本机语音合成失败：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        await fs.rm(target, { force: true }).catch(() => undefined)
      }
    },
  }
}

// A local engine's voice list lives behind the engine, not in the Host, so the
// fallback is always available even when the service is stopped. The explicit
// voice-list request may wait a little; capabilities never calls this path.
const LOCAL_VOICES_TIMEOUT_MS = 3000
const LOCAL_DEFAULT_SAMPLE_RATE = 24000

function localVoiceEntries(payload) {
  // Engines disagree on the envelope: a bare array, `{ voices }` (Kokoro),
  // OpenAI-style `{ data }` or an `{ models }` list are all seen in the wild.
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.voices) ? payload.voices
      : Array.isArray(payload?.data) ? payload.data
        : Array.isArray(payload?.models) ? payload.models
          : []
  const voices = []
  const seen = new Set()
  for (const item of list) {
    const id = typeof item === 'string'
      ? cleanText(item, TTS_LIMITS.maxVoiceLength)
      : cleanText(
        [item?.id, item?.name, item?.voice, item?.label].find((value) => typeof value === 'string') || '',
        TTS_LIMITS.maxVoiceLength,
      )
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const lang = typeof item === 'string'
      ? ''
      : cleanText(
        [item?.lang, item?.language, item?.locale].find((value) => typeof value === 'string') || '',
        TTS_LIMITS.maxLanguageLength,
      )
    const label = item && typeof item === 'object' && typeof item.label === 'string' ? item.label.slice(0, TTS_LIMITS.maxVoiceLength) : id
    voices.push({ id, name: id, lang: lang === '' ? '*' : lang, label })
    if (voices.length >= 500) break
  }
  return voices
}

function isWavBytes(audio) {
  return audio.length >= 12 && audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE'
}

const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000]

function mp3FrameSize(audio, offset) {
  if (offset + 4 > audio.length || audio[offset] !== 0xff) return 0
  const flags = audio[offset + 1]
  const version = (flags >> 3) & 3
  if ((flags & 0xe6) !== 0xe2 || version === 1) return 0 // Sync bits and Layer III.
  const rates = audio[offset + 2]
  const kbps = (version === 3 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[rates >> 4]
  const baseRate = MPEG1_SAMPLE_RATES[(rates >> 2) & 3]
  if (!kbps || !baseRate) return 0
  const sampleRate = baseRate / (version === 3 ? 1 : version === 2 ? 2 : 4)
  return Math.floor((version === 3 ? 144000 : 72000) * kbps / sampleRate) + ((rates >> 1) & 1)
}

function isMp3Bytes(audio) {
  if (audio.toString('latin1', 0, 3) === 'ID3') return true
  // Raw PCM can start with sync-like bytes. Require a complete frame and, if
  // there is more data, another full frame at the calculated next boundary.
  const first = mp3FrameSize(audio, 0)
  if (!first || first > audio.length) return false
  if (first === audio.length) return true
  const second = mp3FrameSize(audio, first)
  return second > 0 && first + second <= audio.length
}

function localAudioFormat(audio, contentType, local, sampleRate) {
  const type = contentType.split(';')[0].trim()
  const binary = type === '' || type === 'application/octet-stream'
  const prefix = audio.toString('utf8', 0, 160).trimStart()
  if (type.startsWith('text/') || /(?:json|xml)$/.test(type) || /^(?:<(!doctype|\?xml|[a-z][\w:-]*[\s/>])|\{\s*"|\[\s*\{)/i.test(prefix)) {
    throw new TtsError(502, '本地语音服务返回了文本而非音频，请检查 Base URL 和服务响应')
  }
  if (isWavBytes(audio)) return 'wav'
  if (isMp3Bytes(audio)) return 'mp3'
  if (['audio/mpeg', 'audio/mp3', 'audio/x-mp3'].includes(type)) return 'mp3'
  if (['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave'].includes(type)) return 'wav'
  const pcm = ['audio/pcm', 'audio/x-pcm', 'audio/l16', 'audio/x-raw'].includes(type)
  const presetPcm = local.format === 'wav' && findLocalPreset(local.preset).pcm
  if (audio.length % 2 === 0 && (pcm || (binary && (sampleRate > 0 || presetPcm)))) return 'pcm'
  throw new TtsError(502, `本地语音服务返回了不支持的音频格式（${type || '未知'}）`)
}

function pcmSampleRate(value, preset) {
  if (Number.isFinite(value) && value > 0) return Math.round(value)
  if (Number.isFinite(preset.sampleRate) && preset.sampleRate > 0) return Math.round(preset.sampleRate)
  return LOCAL_DEFAULT_SAMPLE_RATE
}

function pcmToWav(pcm, sampleRate) {
  // 16-bit mono little-endian PCM is what these engines stream.
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function localHttpError(status, detail, local) {
  if (status === 404) {
    return new TtsError(404, `本地语音服务没有 /audio/speech 接口（HTTP 404），请检查 Base URL（OpenAI 兼容地址通常以 /v1 结尾）：${detail}`)
  }
  if (status === 401 || status === 403) {
    return new TtsError(403, `本地语音服务拒绝了请求（HTTP ${status}）：${detail}`)
  }
  if (status === 429) return new TtsError(429, '本地语音服务繁忙（HTTP 429），请稍后重试')
  if (status === 400) {
    // A clone failure is almost always the reference audio, which lives on the
    // engine's machine: echo the configured path so the user can check it.
    const hint = local.refAudio !== '' ? `；参考音频来自引擎所在机器上的路径：${local.refAudio}` : ''
    return new TtsError(422, `本地语音服务拒绝了这段文字或音色（HTTP 400）：${detail}${hint}`)
  }
  return new TtsError(502, `本地语音服务返回错误（HTTP ${status}）：${detail}`)
}

/**
 * Local engines (Kokoro-FastAPI, vLLM-Omni, Xinference, self-hosted gateways)
 * speak the same OpenAI-shaped /audio/speech protocol, so the transport is
 * shared with the cloud "openai" provider. What differs: no API key, the
 * clone fields, per-engine timeouts, and error copy that says "the local
 * service is not started" instead of blaming a cloud key.
 */
function createLocalProvider({ fetchImpl = globalThis.fetch, getSettings } = {}) {
  // The first request after an engine-level settings change may load weights
  // (10-60 s), later requests only synthesize. The signature covers the fields
  // that change what the engine has to do; the timeouts themselves do not
  // reset it.
  let warmSignature = ''

  function localSettings() {
    return getSettings().local
  }

  function defaultVoice(local) {
    return cleanText(local.voice, TTS_LIMITS.maxVoiceLength) || findLocalPreset(local.preset).voice
  }

  function defaultVoices() {
    const voice = defaultVoice(localSettings())
    if (voice === '') return []
    return [{ id: voice, name: voice, lang: '*', label: voice }]
  }

  async function endpointVoices(local, preset) {
    if (local.baseUrl === '' || preset.voicesEndpoint !== true) return null
    const controller = new AbortController()
    const stop = withTimeout(controller, LOCAL_VOICES_TIMEOUT_MS)
    try {
      const response = await fetchImpl(`${local.baseUrl}/audio/voices`, {
        method: 'GET',
        signal: controller.signal,
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return null
      return localVoiceEntries(await response.json())
    } catch {
      // A stopped engine, a wrong URL or a non-JSON body all mean "no list";
      // the caller falls back to the preset default voice.
      return null
    } finally {
      stop()
    }
  }

  async function voicesInfo() {
    const local = localSettings()
    const list = await endpointVoices(local, findLocalPreset(local.preset))
    if (list !== null && list.length > 0) return { voices: list, source: 'endpoint' }
    return { voices: defaultVoices(), source: 'default' }
  }

  return {
    id: 'local',
    label: '本地语音（OpenAI 兼容）',
    async configured() {
      const local = localSettings()
      return local.baseUrl !== '' && local.model !== '' && local.voice !== ''
    },
    // Capabilities calls this one synchronously: it must never wait for an
    // engine that may be stopped.
    defaultVoices,
    voices() {
      return voicesInfo().then((info) => info.voices)
    },
    voicesInfo,
    /**
     * Cheap "is the engine process listening?" probe. Any HTTP answer proves the
     * process is up, so only a transport failure counts as not started.
     */
    async reachable({ timeoutMs = 1000 } = {}) {
      const local = localSettings()
      if (local.baseUrl === '') return false
      const preset = findLocalPreset(local.preset)
      const controller = new AbortController()
      const stop = withTimeout(controller, timeoutMs)
      const url = `${local.baseUrl}${preset.voicesEndpoint === true ? '/audio/voices' : '/models'}`
      try {
        const response = await fetchImpl(url, { method: 'GET', signal: controller.signal, headers: { accept: 'application/json' } })
        try {
          await response.body?.cancel?.()
        } catch {
          // The status is all the probe needs.
        }
        return true
      } catch {
        return false
      } finally {
        stop()
      }
    },
    async synthesize({ text, voice, speed, config = getSettings() }) {
      const local = config.local
      const preset = findLocalPreset(local.preset)
      if (local.baseUrl === '') throw new TtsError(400, '本地语音服务的 Base URL 未配置')
      if (local.model === '') throw new TtsError(400, '本地语音服务的模型未配置')
      const signature = [local.preset, local.baseUrl, local.model, local.voice, local.format, local.refAudio, local.refText].join('\u0000')
      const cold = signature !== warmSignature
      // Mark the engine warm before the request: a timeout must not be retried
      // with the long cold-start budget (that would just reload the weights).
      // A transport failure resets the marker again, because an engine that
      // never answered never loaded any weights.
      warmSignature = signature
      const body = {
        model: local.model,
        input: text,
        // A voice picked from the engine's own list wins over the saved default.
        voice: cleanText(voice, TTS_LIMITS.maxVoiceLength) || defaultVoice(local),
        response_format: local.format,
        speed: Math.round(clampNumber(speed, 0.5, 2, 1) * 100) / 100,
      }
      if (local.refAudio !== '') body.ref_audio = local.refAudio
      if (local.refText !== '') body.ref_text = local.refText
      const timeoutMs = cold ? local.firstRequestTimeoutMs : local.timeoutMs
      try {
        const { audio, contentType, sampleRate } = await requestSpeechBytes({
          fetchImpl,
          url: `${local.baseUrl}/audio/speech`,
          headers: { 'content-type': 'application/json' },
          body,
          timeoutMs,
          onHttpError: (status, detail) => localHttpError(status, detail, local),
        })
        if (audio.length === 0) throw new TtsError(502, '本地语音服务返回了空音频')
        const format = localAudioFormat(audio, contentType, local, sampleRate)
        if (format === 'pcm') {
          return { audio: pcmToWav(audio, pcmSampleRate(sampleRate, preset)), mime: 'audio/wav', ext: '.wav', speed }
        }
        return { audio, mime: format === 'wav' ? 'audio/wav' : 'audio/mpeg', ext: `.${format}`, speed }
      } catch (error) {
        if (error instanceof TtsError) throw error
        if (error && error.name === 'AbortError') {
          throw new TtsError(504, cold
            ? `本地语音服务在 ${Math.round(timeoutMs / 1000)} 秒内没有返回音频：首次调用需要加载模型，可以加大「首次请求超时」`
            : `本地语音服务在 ${Math.round(timeoutMs / 1000)} 秒内没有返回音频`)
        }
        // Transport failures (connection refused, DNS, socket reset) land here
        // because anything else above already threw a TtsError: the engine never
        // answered, so nothing was loaded, and after the user starts it the next
        // attempt must get the cold-start budget again instead of the warm one.
        // A timeout or an HTTP error keeps the marker set (rule 8: a timed-out
        // request is never retried automatically).
        warmSignature = ''
        throw new TtsError(502, `本地语音服务未启动或不可达（${local.baseUrl}）：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}

function defaultRun(spawnImpl) {
  return (command, args, options = {}) =>
    new Promise((resolvePromise, rejectPromise) => {
      const child = spawnImpl(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      const timer = options.timeout
        ? setTimeout(() => {
            child.kill('SIGKILL')
            rejectPromise(new Error(`${command} timed out`))
          }, options.timeout)
        : null
      child.stdout?.on('data', (chunk) => { stdout += chunk })
      child.stderr?.on('data', (chunk) => { stderr += chunk })
      child.once('error', (error) => {
        if (timer !== null) clearTimeout(timer)
        rejectPromise(error)
      })
      child.once('close', (code) => {
        if (timer !== null) clearTimeout(timer)
        if (code === 0) resolvePromise({ stdout, stderr })
        else rejectPromise(new Error(stderr.trim() || `${command} exited with ${code}`))
      })
    })
}

export {
  createDeepseekProvider,
  createOpenaiProvider,
  createMacosProvider,
  createEdgeProvider,
  createWindowsProvider,
  createLocalProvider,
  defaultRun,
}

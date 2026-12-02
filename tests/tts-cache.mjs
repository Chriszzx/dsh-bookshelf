// Cache behaviour decides the cost profile of read-aloud: a hit must return the
// exact bytes, an eviction must never exceed the configured size, and a damaged
// directory must not break synthesis.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTtsCache, createTtsService } from '../tts.js'

async function withCache(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bookshelf-tts-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, cache: createTtsCache({ rootDir: root, ...options }) }
}

test('stores and returns exact audio bytes', async t => {
  const { cache } = await withCache(t)
  const bytes = Buffer.from([1, 2, 3, 4])
  assert.equal(await cache.get('x.wav'), null)
  await cache.put('x.wav', bytes)
  const hit = await cache.get('x.wav')
  assert.ok(Buffer.isBuffer(hit))
  assert.deepEqual([...hit], [1, 2, 3, 4])
  const stats = await cache.stats()
  assert.equal(stats.entries, 1)
  assert.equal(stats.bytes, 4)
  assert.equal(stats.limitBytes, 512 * 1024 * 1024)
})

test('evicts least recently used files once over the limit', async t => {
  const { root, cache } = await withCache(t, { limitBytes: 10 })
  await cache.put('a.wav', Buffer.alloc(4))
  await cache.put('b.wav', Buffer.alloc(4))
  // Touch a so b becomes the least recently used.
  await cache.get('a.wav')
  await new Promise(resolve => setTimeout(resolve, 20))
  await cache.put('c.wav', Buffer.alloc(4))
  const names = await readdir(join(root, 'tts-cache'))
  assert.ok(names.length <= 3)
  const total = await cache.stats()
  assert.ok(total.bytes <= 10, `cache kept ${total.bytes} bytes`)
  // The newest file is always kept.
  assert.ok(names.includes('c.wav'))
})

test('clear removes the directory and reports zero usage', async t => {
  const { root, cache } = await withCache(t)
  await cache.put('x.wav', Buffer.alloc(8))
  assert.equal((await cache.stats()).entries, 1)
  assert.deepEqual(await cache.clear(), { ok: true })
  assert.equal((await cache.stats()).entries, 0)
  await assert.rejects(stat(join(root, 'tts-cache')), error => error.code === 'ENOENT')
})

test('a damaged cache directory does not break reads or writes', async t => {
  const { root, cache } = await withCache(t)
  // A regular file where the cache directory should be.
  await writeFile(join(root, 'tts-cache'), 'not a directory')
  assert.equal(await cache.get('x.wav'), null)
  await assert.rejects(cache.put('x.wav', Buffer.from([1])))
})

test('upgrading from 0.6.6 or next: fixed-provider audio is playable without contacting the provider again', async t => {
  // Names from v0.6.6 for the same sentence at 1x. Keep these independent of the current key builder.
  const fixtures = [
    ['deepseek', 'stella', 'a500ef70c75d7fa60aa80272b27b392bb4bd363d0fc6db42f350deece20ab1b2.wav'],
    ['deepseek', '', '284c929a84fe8d5dd4654c6e50b5129808adc586642fee4331879652923f811a.wav'],
    ['macos', 'Tingting', 'f4206c02687d4f319375848cd16c29163137ba3bae40c41d0db47a5a428aa93a.wav'],
    ['windows', 'Huihui', 'b796dfe56478dd647d010961a3c3e36f86411cd124174e67f7446d6bf3dff5f5.wav'],
    ['edge', 'zh-CN-XiaoxiaoNeural', 'c0d9f67b1290610246cfd3a86bedec9f83aa3e43a7e0d555e6231a9d97273ab1.mp3'],
    // The intermediate 0.7.0 next build used a different key even for fixed endpoints.
    ['deepseek', 'tide', 'fc053dc3fe50cdd5a4a028e8d37360e1ac18e73d1147707413c30d47f746c460.wav'],
  ]
  const { root, cache } = await withCache(t)
  for (const [provider, voice, name] of fixtures) {
    const bytes = Buffer.from(name)
    await cache.put(name, bytes)
    const service = createTtsService({
      rootDir: root, platform: provider === 'windows' ? 'win32' : 'darwin',
      fetchImpl: assert.fail, run: assert.fail, resolveSecret: assert.fail, websocket: assert.fail,
    })
    await service.load()
    const result = await service.synthesize({ provider, voice, text: '旧版朗读。', speed: 1 })
    assert.equal(result.name, name)
    assert.equal(result.cached, true)
    assert.deepEqual(result.audio, bytes)
  }
})

test('the cache key covers preset, model, voice, reference hash, speed and text', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bookshelf-tts-key-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let calls = 0
  const service = createTtsService({
    rootDir: root,
    platform: 'linux',
    fetchImpl: async (url, init) => {
      calls += 1
      const format = JSON.parse(init.body).response_format
      return new Response(Buffer.from(`${url}:${format}`), { headers: { 'content-type': format === 'mp3' ? 'audio/mpeg' : 'audio/wav' } })
    },
    logger: { warn() {} },
  })
  await service.load()
  await service.updateSettings({
    local: { preset: 'kokoro-fastapi', baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart', format: 'wav' },
  })
  const synthesize = (text) => service.synthesize({ provider: 'local', text, speed: 1 })

  const first = await synthesize('同一句。')
  assert.match(first.name, /^[0-9a-f]{64}\.wav$/)
  const repeat = await synthesize('同一句。')
  assert.equal(repeat.cached, true)
  assert.equal(repeat.name, first.name)

  // A model change is different audio even with the same text and voice.
  await service.updateSettings({ local: { model: 'kokoro-v2' } })
  const modelChanged = await synthesize('同一句。')
  assert.equal(modelChanged.cached, false)
  assert.notEqual(modelChanged.name, first.name)

  // The preset is part of the key as well.
  await service.updateSettings({ local: { preset: 'custom' } })
  const presetChanged = await synthesize('同一句。')
  assert.equal(presetChanged.cached, false)
  assert.notEqual(presetChanged.name, modelChanged.name)

  // Reference audio enters through the first 16 hex chars of sha256(path \0 text).
  await service.updateSettings({
    local: { preset: 'kokoro-fastapi', model: 'kokoro', refAudio: '/models/ref.wav', refText: '参考文本' },
  })
  const cloned = await synthesize('同一句。')
  assert.equal(cloned.cached, false)
  assert.notEqual(cloned.name, first.name)

  // A different reference transcript never reuses the previous clone audio.
  await service.updateSettings({ local: { refText: '另一段文本' } })
  const otherReference = await synthesize('同一句。')
  assert.equal(otherReference.cached, false)
  assert.notEqual(otherReference.name, cloned.name)

  await service.updateSettings({ local: { baseUrl: 'http://127.0.0.1:8881/v1' } })
  const moved = await synthesize('同一句。')
  assert.notEqual(moved.name, otherReference.name)
  assert.match(moved.audio.toString(), /8881/)
  await service.updateSettings({ local: { format: 'mp3' } })
  const encoded = await synthesize('同一句。')
  assert.equal(encoded.cached, false)
  assert.equal(encoded.mime, 'audio/mpeg')
  assert.equal((await synthesize('同一句。')).name, encoded.name)
  assert.equal(calls, 7, 'each distinct configuration synthesised exactly once')
})

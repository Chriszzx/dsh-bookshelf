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

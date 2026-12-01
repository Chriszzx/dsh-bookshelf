// Host-side annotation persistence: `state.annotations` is stored next to
// bookmarks and settings, sanitised with the same shared model the Reader builds,
// and a malformed entry is dropped instead of failing the whole write.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyTestHost as apply } from './helpers/host-context.mjs'

async function startHost(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-annotations-api-'))
  const owned = await realpath(temporary)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(temporary, 'home')
  let route
  apply({
    effect: fn => fn(),
    webServer: { register(value) { route = value; return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
  })
  const server = createServer((request, response) => route.handler(request, response))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    assert.equal(await realpath(temporary), owned)
    await rm(owned, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  const home = process.env.DSH_HOME
  const origin = `http://127.0.0.1:${server.address().port}/bookshelf/api`
  const json = async (path, options = {}) => {
    const response = await fetch(origin + path, options)
    const payload = await response.json()
    return { status: response.status, payload }
  }
  const send = (method, path, body) => json(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const imported = await json('/books?name=alpha.epub&title=Alpha&format=epub', { method: 'POST', body: 'alpha' })
  assert.equal(imported.status, 201)
  return {
    home, origin,
    book: imported.payload.book,
    statePath: `/books/${imported.payload.book.id}/state`,
    json,
    send,
  }
}

test('a damaged reading record leaves the shelf available and the file intact', async t => {
  const { home, book, json, send, statePath } = await startHost(t)
  const legacy = join(home, 'bookshelf', 'state.json')
  await writeFile(legacy, '{broken')
  const list = await json('/books')
  assert.equal(list.status, 200)
  assert.equal(list.payload.books[0].id, book.id)
  assert.equal(list.payload.stateUnavailable, true)
  assert.equal((await json(statePath)).status, 500)
  assert.equal((await send('PUT', statePath, { bookmarks: [] })).status, 500)
  assert.equal(await readFile(legacy, 'utf8'), '{broken')
})

test('name-only imports and single byte ranges return the requested bytes', async t => {
  const { json, origin } = await startHost(t)
  const pdf = Buffer.from('%PDF-1.7\nreader fixture\n%%EOF')
  const imported = await json('/books?name=sample.PDF', { method: 'POST', body: pdf })
  assert.equal(imported.status, 201)
  const url = `${origin}/books/${imported.payload.book.id}/file`
  for (const [range, start, end] of [['bytes=-4', pdf.length - 4, pdf.length - 1], ['bytes=3-', 3, pdf.length - 1], ['bytes=0-0', 0, 0], ['bytes=-999', 0, pdf.length - 1]]) {
    const response = await fetch(url, { headers: { range } })
    assert.equal(response.status, 206, range)
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${pdf.length}`)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf.subarray(start, end + 1))
  }
  for (const range of ['bytes=-0', 'bytes=999-', 'bytes=4-2']) {
    const response = await fetch(url, { headers: { range } })
    assert.equal(response.status, 416, range)
    assert.equal(response.headers.get('content-range'), `bytes */${pdf.length}`)
  }
  const head = await fetch(url, { method: 'HEAD', headers: { range: 'bytes=-4' } })
  assert.equal(head.status, 206)
  assert.equal(head.headers.get('content-length'), '4')
  assert.equal(await head.text(), '')
  assert.equal((await json('/books?name=sample.txt', { method: 'POST', body: pdf })).status, 415)
})

test('saving one book in a large legacy library preserves the backup, other books and edit tokens', async t => {
  const { home, book, json, send, statePath } = await startHost(t)
  const other = (await json('/books?name=other.epub', { method: 'POST', body: 'other' })).payload.book
  const books = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [String(i), { annotations: [{ quote: 'Q'.repeat(8192) }] }]))
  books[book.id] = { settings: { pageMode: 'scroll' }, recentMarkEdits: ['already-saved'], bookmarks: [], futureField: 'keep' }
  books[other.id] = { bookmarks: [{ id: 'old' }], progress: { percent: 0.5 } }
  const root = join(home, 'bookshelf')
  const legacy = join(root, 'state.json')
  const original = JSON.stringify({ version: 1, books })
  await writeFile(legacy, original)
  const before = await stat(legacy, { bigint: true })
  assert.equal((await json(statePath)).payload.state.settings.pageMode, 'paged')
  await Promise.all([
    send('PATCH', statePath, { markEdits: [{ collection: 'bookmarks', id: 'removed', token: 'already-saved', value: { id: 'removed', format: 'epub' } }] }),
    send('PUT', statePath, { progress: { percent: 0.25 } }),
  ].map(async request => assert.equal((await request).status, 200)))
  const migrated = (await json(statePath)).payload.state
  assert.equal(migrated.futureField, 'keep')
  assert.deepEqual(migrated.bookmarks, [])
  assert.equal(migrated.progress.percent, 0.25)
  assert.equal((await json('/books')).payload.books.find(entry => entry.id === other.id).bookmarkCount, 1)
  assert.deepEqual(await readdir(join(root, 'states')), [`${book.id}.json`])
  assert.equal((await stat(legacy, { bigint: true })).mtimeNs, before.mtimeNs)
  assert.equal(await readFile(legacy, 'utf8'), original)
  const file = join(root, 'states', `${book.id}.json`)
  assert.ok((await stat(file)).size < 1024)
  await writeFile(file, '{broken')
  const list = (await json('/books')).payload
  assert.equal(list.stateUnavailable, true)
  assert.equal(list.books.find(entry => entry.id === other.id).progress.percent, 0.5)
  assert.equal((await send('PUT', statePath, { bookmarks: [] })).status, 500)
  assert.equal(await readFile(file, 'utf8'), '{broken')
  for (const removed of await Promise.all([book, other].map(entry => json(`/books/${entry.id}`, { method: 'DELETE' })))) {
    assert.equal(removed.status, 200)
  }
  const remaining = JSON.parse(await readFile(legacy, 'utf8')).books
  assert.equal(remaining[book.id], undefined)
  assert.equal(remaining[other.id], undefined)
  assert.equal(Object.keys(remaining).length, 1000)
  assert.deepEqual(await readdir(join(root, 'states')), [])
})

function annotation(overrides = {}) {
  return {
    id: 'an_test0001',
    type: 'highlight',
    chapterIndex: 2,
    start: 10,
    end: 24,
    quote: '第一处标注原文',
    prefix: '前文',
    suffix: '后文',
    color: '#FFD23F',
    strength: 0.5,
    thickness: 3,
    underlineStyle: 'dashed',
    createdAt: 1710000000000,
    ...overrides,
  }
}

test('concurrent patches preserve progress, bookmarks, annotations and settings', async t => {
  const { json, send, statePath } = await startHost(t)
  const writes = await Promise.all([
    send('PUT', statePath, { progress: { chapterIndex: 3, percent: 0.4 } }),
    send('PUT', statePath, { bookmarks: [{ id: 'bm_race0001', label: 'Concurrent bookmark', chapterIndex: 1 }] }),
    send('PUT', statePath, { annotations: [annotation()] }),
    send('PUT', statePath, { settings: { fontSize: 21 } }),
  ])
  assert.deepEqual(writes.map(result => result.status), [200, 200, 200, 200])
  const { state } = (await json(statePath)).payload
  assert.equal(state.progress.chapterIndex, 3)
  assert.equal(state.bookmarks[0].id, 'bm_race0001')
  assert.equal(state.annotations[0].id, 'an_test0001')
  assert.equal(state.settings.fontSize, 21)
})

test('annotation state round-trips without disturbing progress, bookmarks or settings', async t => {
  const { json, send, statePath, home, book } = await startHost(t)

  // Progress, bookmarks and settings are the baseline an annotation write must
  // leave alone.
  const bookmark = {
    id: 'bm_first0001', label: '第一页', format: 'epub', chapterIndex: 1, percent: 0.1, createdAt: 1700000000000,
    pageLocator: '4.0:2', locatorRevision: 'shelf-file-v1:test', chapterPath: 'one.xhtml', textOffset: 19,
  }
  const baselinePut = await send('PUT', statePath, {
    progress: { chapterIndex: 4, percent: 0.25 },
    bookmarks: [bookmark],
    settings: { theme: 'dark', fontSize: 18 },
  })
  assert.equal(baselinePut.status, 200)
  const baseline = baselinePut.payload.state
  assert.equal(baseline.progress.chapterIndex, 4)
  assert.deepEqual(baseline.bookmarks, [bookmark])
  assert.equal(baseline.settings.theme, 'dark')

  // A legal annotation is normalised, echoed back and persisted to its book record.
  const put = await send('PUT', statePath, {
    annotations: [annotation({ quote: '  第一处标注原文  ', color: '#FFD23F' })],
  })
  assert.equal(put.status, 200)
  const stored = put.payload.state.annotations
  assert.deepEqual(stored, [{
    id: 'an_test0001',
    type: 'highlight',
    chapterIndex: 2,
    start: 10,
    end: 24,
    quote: '第一处标注原文',
    prefix: '前文',
    suffix: '后文',
    color: '#ffd23f',
    strength: 0.5,
    thickness: 3,
    underlineStyle: 'dashed',
    createdAt: 1710000000000,
    label: '第一处标注原文',
  }])

  // The annotations-only patch left the other fields exactly as they were.
  const after = (await json(statePath)).payload.state
  assert.deepEqual(after.progress, baseline.progress)
  assert.deepEqual(after.bookmarks, baseline.bookmarks)
  assert.deepEqual(after.settings, baseline.settings)
  assert.deepEqual(after.annotations, stored)

  const onDisk = JSON.parse(await readFile(join(home, 'bookshelf', 'states', `${book.id}.json`), 'utf8'))
  assert.deepEqual(onDisk.state.annotations, stored)

  // Malformed entries are dropped one by one; the rest of the batch still lands.
  const mixed = await send('PUT', statePath, {
    annotations: [
      annotation({ id: 'an_keep0001', quote: '保留这一条' }),
      null,
      'not-an-object',
      42,
      { type: 'strikethrough', chapterIndex: 0, start: 0, end: 4, quote: '未知类型' },
      { type: 'highlight', chapterIndex: -1, start: 0, end: 4, quote: '负数章节' },
      { type: 'highlight', chapterIndex: 0, start: 5, end: 5, quote: '空范围' },
      { type: 'highlight', chapterIndex: 0, start: 0, end: 4, quote: '' },
      {
        type: 'highlight',
        chapterIndex: 0,
        start: 0,
        end: 4,
        quote: '颜色非法',
        color: 'javascript:alert(1)',
        strength: 99,
        thickness: -3,
        underlineStyle: 'zigzag',
      },
      { type: 'underline', chapterIndex: 1, start: 4, end: 9, quote: '第二条' },
      // The same id twice keeps only the first entry.
      { type: 'highlight', id: 'an_dup00001', chapterIndex: 2, start: 0, end: 3, quote: '重复甲' },
      { type: 'underline', id: 'an_dup00001', chapterIndex: 3, start: 0, end: 3, quote: '重复乙' },
    ],
  })
  assert.equal(mixed.status, 200)
  const kept = mixed.payload.state.annotations
  assert.deepEqual(kept.map(item => item.quote), ['保留这一条', '颜色非法', '第二条', '重复甲'])
  // Out-of-range style fields clamp to the documented bounds instead of failing
  // the entry, and an unknown colour falls back to the default.
  assert.equal(kept[1].color, '#ffd23f')
  assert.equal(kept[1].strength, 0.9)
  assert.equal(kept[1].thickness, 1)
  assert.equal(kept[1].underlineStyle, 'solid')

  // A non-array value is a client error, exactly like bookmarks.
  assert.equal((await send('PUT', statePath, { annotations: 'nope' })).status, 400)
  assert.equal((await send('PUT', statePath, { annotations: { 0: annotation() } })).status, 400)
  assert.equal((await send('PUT', statePath, { annotations: null })).status, 400)
  // Failed writes changed nothing.
  assert.deepEqual((await json(statePath)).payload.state.annotations, kept)

  // The per-book annotation style (plan §4.1) is kept with the other settings so
  // a selection created after a reload uses the same style.
  const stylePut = await send('PUT', statePath, {
    settings: {
      theme: 'dark',
      fontSize: 18,
      annotationStyle: { mode: 'underline', color: '#00ff88', strength: 0.6, thickness: 4, underlineStyle: 'wavy' },
    },
  })
  assert.equal(stylePut.status, 200)
  assert.deepEqual(stylePut.payload.state.settings.annotationStyle, {
    mode: 'underline',
    color: '#00ff88',
    strength: 0.6,
    thickness: 4,
    underlineStyle: 'wavy',
  })
  assert.equal(stylePut.payload.state.settings.theme, 'dark')
  const badStyle = await send('PUT', statePath, {
    settings: { annotationStyle: { mode: 'ghost', color: 'red', strength: 4, thickness: 99 } },
  })
  assert.equal(badStyle.status, 200)
  assert.deepEqual(badStyle.payload.state.settings.annotationStyle, {
    mode: 'highlight',
    color: '#ffd23f',
    strength: 0.9,
    thickness: 6,
    underlineStyle: 'solid',
  })
})

test('annotation lists are capped at 1000 entries per book', async t => {
  const { send, statePath, home, book } = await startHost(t)

  const many = Array.from({ length: 1200 }, (_, index) => ({
    type: index % 2 === 0 ? 'highlight' : 'underline',
    chapterIndex: index % 50,
    start: index * 4,
    end: index * 4 + 3,
    quote: `第${index}处标注`,
  }))
  const put = await send('PUT', statePath, { annotations: many })
  assert.equal(put.status, 200)
  assert.equal(put.payload.state.annotations.length, 1000)
  // Truncation keeps the first valid entries in order.
  assert.equal(put.payload.state.annotations[0].quote, '第0处标注')
  assert.equal(put.payload.state.annotations.at(-1).quote, '第999处标注')

  const onDisk = JSON.parse(await readFile(join(home, 'bookshelf', 'states', `${book.id}.json`), 'utf8'))
  assert.equal(onDisk.state.annotations.length, 1000)
})

test('a retried mark addition cannot restore a mark deleted after the first response', async t => {
  const { send, json, statePath } = await startHost(t)
  const item = annotation()
  const edit = { collection: 'annotations', id: item.id, token: 'first-add', value: item }
  const patch = markEdits => send('PATCH', statePath, { markEdits })
  assert.equal((await patch([edit])).status, 200)
  assert.equal((await patch([{ ...edit, token: 'peer-remove', value: null }])).status, 200)
  assert.equal((await patch([edit])).status, 200)
  assert.deepEqual((await json(statePath)).payload.state.annotations, [])
  const invalid = await patch([edit, { ...edit, id: 'other', token: 'mismatched' }])
  assert.equal(invalid.status, 400)
  assert.deepEqual((await json(statePath)).payload.state.annotations, [])
})

test('mark capacity rejects the whole write and a reader can remove an item and retry', async t => {
  const { send, json, statePath } = await startHost(t)
  const bookmarks = Array.from({ length: 500 }, (_, i) => ({ id: 'b' + i, label: String(i) }))
  await send('PUT', statePath, { bookmarks })
  const add = { collection: 'bookmarks', id: 'extra', token: 'add-extra', value: { id: 'extra' } }
  const remove = { collection: 'bookmarks', id: 'b1', token: 'remove-b1', value: null }
  assert.equal((await send('PATCH', statePath, { markEdits: [add] })).status, 409)
  assert.deepEqual((await json(statePath)).payload.state.bookmarks.map(b => b.id), bookmarks.map(b => b.id))
  const retried = await send('PATCH', statePath, { markEdits: [add, remove] })
  assert.equal(retried.status, 200)
  assert.equal(retried.payload.state.bookmarks.length, 500)
  assert.equal(retried.payload.state.bookmarks[0].id, 'extra')
  assert.ok(!retried.payload.state.bookmarks.some(b => b.id === 'b1'))
})

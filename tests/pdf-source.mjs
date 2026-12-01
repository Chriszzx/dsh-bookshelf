import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPdfSource } from '../assets/lib/pdf-source.mjs'

const url = 'http://localhost/bookshelf/api/books/sample/file'
const chunk = 128 * 1024
const length = chunk + 8

function partial(begin, end, tag = 'first') {
  return new Response(new Uint8Array(end - begin), {
    status: 206, headers: { 'Content-Range': `bytes ${begin}-${end - 1}/${length}`, ETag: tag },
  })
}

test('a Host serving the full PDF in response to Range still opens the book', async t => {
  const bytes = Uint8Array.of(37, 80, 68, 70)
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes))
  const source = await loadPdfSource({}, url, new AbortController(), assert.fail)
  assert.deepEqual(source.data, bytes)
})

test('PDF ranges reject changed documents and keep closed readers quiet', async t => {
  const pdfjs = { PDFDataRangeTransport: class { onDataRange() { assert.fail('unexpected bytes') } } }
  let respond
  t.mock.method(globalThis, 'fetch', async (_, { headers }) => {
    if (headers.Range === `bytes=0-${chunk - 1}`) return partial(0, chunk)
    assert.equal(headers.Range, `bytes=${chunk}-${length - 1}`)
    return new Promise(resolve => { respond = resolve })
  })
  const controller = new AbortController()
  const { promise: failure, resolve: onFailure } = Promise.withResolvers()
  const { range } = await loadPdfSource(pdfjs, url, controller, onFailure)
  range.requestDataRange(chunk, length)
  respond(partial(chunk, length, 'changed'))
  assert.match((await failure).message, /changed PDF/)
  assert.equal(controller.signal.aborted, true)

  const closed = await loadPdfSource(pdfjs, url, new AbortController(), assert.fail)
  closed.range.requestDataRange(chunk, length)
  closed.range.abort()
  respond(partial(chunk, length))
  await new Promise(resolve => setImmediate(resolve))
})

test('truncated initial PDF data fails before starting a worker', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(4), {
    status: 206, headers: { 'Content-Range': `bytes 0-${chunk - 1}/${length}` },
  }))
  await assert.rejects(loadPdfSource({}, url, new AbortController(), assert.fail), /Incomplete PDF/)
})

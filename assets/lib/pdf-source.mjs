// PDF.js's built-in HTTP range detection skips Desktop's dsh-app scheme.
// Use the shelf's ordinary admitted fetch URL on every carrier.
const chunkSize = 128 * 1024

export async function loadPdfSource(pdfjs, url, controller, onFailure) {
  const { signal } = controller
  let length, etag
  async function read(begin, end) {
    const response = await fetch(url, { headers: { Range: `bytes=${begin}-${end - 1}` }, signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    if (response.status === 200 && length === undefined) {
      // Older Hosts can serve only the complete document.
      return new Uint8Array(await response.arrayBuffer())
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '')
    const total = Number(range?.[3])
    const tag = response.headers.get('ETag')
    if (response.status !== 206 || !range || !Number.isSafeInteger(total) || total <= begin ||
        Number(range[1]) !== begin || Number(range[2]) !== Math.min(end, total) - 1 ||
        (length !== undefined && (total !== length || tag !== etag))) throw new Error('Invalid or changed PDF byte range')
    length = total
    etag = tag
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length !== Math.min(end, total) - begin) throw new Error('Incomplete PDF byte range')
    return bytes
  }
  const first = await read(0, chunkSize)
  if (length === undefined || first.length === length) return { data: first }
  const range = new pdfjs.PDFDataRangeTransport(length, first)
  range.requestDataRange = (begin, end) => {
    read(begin, end).then(bytes => { if (!signal.aborted) range.onDataRange(begin, bytes) }).catch(error => {
      if (!signal.aborted) { controller.abort(); onFailure(error) }
    })
  }
  range.abort = () => controller.abort()
  return { range, rangeChunkSize: chunkSize, disableAutoFetch: true, disableStream: true }
}

import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import { replaceFile } from '../assets/atomic-file.mjs'
import { HttpError } from './http.js'

function normalize(state) {
  if (state?.settings?.pageMode === 'scroll') {
    return { ...state, settings: { ...state.settings, pageMode: 'paged' } }
  }
  return state
}

function summary(state) {
  return { progress: state?.progress ?? null, bookmarkCount: state?.bookmarks?.length || 0 }
}

function fileStamp(stat) {
  return `${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`
}

// A book acquires its own file on its first successful save. Until then its
// full legacy record is authoritative, including fields unknown to this version.
export function createReadingStore(rootDir, logger) {
  const directory = join(rootDir, 'states')
  const legacyFile = join(rootDir, 'state.json')
  const summaries = new Map()
  const writes = new Map()
  let legacy
  let legacyDeletion = Promise.resolve()

  async function readLegacy() {
    let stat
    try { stat = await fs.stat(legacyFile, { bigint: true }) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      legacy = undefined
      return { books: {} }
    }
    const stamp = fileStamp(stat)
    if (stamp !== legacy?.stamp) {
      const document = fs.readFile(legacyFile, 'utf8').then(raw => {
        const parsed = JSON.parse(raw)
        if (!parsed?.books || typeof parsed.books !== 'object' || Array.isArray(parsed.books)) {
          throw new HttpError(500, 'bookshelf state.json has no books map')
        }
        return parsed
      })
      legacy = { stamp, document }
      // A transient read failure should be retried even if the file is unchanged.
      document.catch(() => { if (legacy?.document === document) legacy = undefined })
    }
    return legacy.document
  }

  // An explicit deletion removes the original record too. Only deletes need
  // to serialize on the legacy file; ordinary page turns never rewrite it.
  function removeLegacyRecord(id) {
    const work = legacyDeletion.then(async () => {
      const document = await readLegacy()
      if (!Object.hasOwn(document.books, id)) return
      const books = { ...document.books }
      delete books[id]
      const temporary = `${legacyFile}.${process.pid}.tmp`
      await fs.writeFile(temporary, JSON.stringify({ ...document, books }))
      await replaceFile(temporary, legacyFile)
      legacy = undefined
    })
    legacyDeletion = work.catch(() => undefined)
    return work
  }

  async function readRecord(path) {
    const record = JSON.parse(await fs.readFile(path, 'utf8'))
    if (record?.version !== 1 || !record.state || typeof record.state !== 'object' || Array.isArray(record.state)) {
      throw new HttpError(500, 'invalid per-book reading state')
    }
    return normalize(record.state)
  }

  async function readState(id) {
    try { return await readRecord(join(directory, `${id}.json`)) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return normalize((await readLegacy()).books[id])
    }
  }

  function updateState(id, change) {
    const file = join(directory, `${id}.json`)
    const previous = writes.get(id) || Promise.resolve()
    const work = previous.then(async () => {
      if (!change) {
        await fs.rm(file, { force: true })
        summaries.delete(id)
        await removeLegacyRecord(id)
        return
      }
      const state = await change(await readState(id))
      await fs.mkdir(directory, { recursive: true })
      const temporary = `${file}.${process.pid}.tmp`
      await fs.writeFile(temporary, JSON.stringify({ version: 1, state }))
      await replaceFile(temporary, file)
      summaries.delete(id)
      return state
    })
    const settled = work.catch(() => undefined)
    writes.set(id, settled)
    settled.then(() => { if (writes.get(id) === settled) writes.delete(id) })
    return work
  }

  async function listSummaries(books) {
    let files
    try { files = await fs.readdir(directory) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      files = []
    }
    const names = new Set(files)
    const result = new Map()
    let unavailable = false
    const warn = error => { unavailable = true; logger.warn(error) }
    let old = {}
    if (books.some(book => !names.has(`${book.id}.json`))) {
      try { old = (await readLegacy()).books } catch (error) { warn(error) }
    }
    const migrated = []
    for (const { id } of books) {
      if (names.has(`${id}.json`)) migrated.push(id)
      else result.set(id, summary(old[id]))
    }
    // Bound open files on cold start. Warm shelves only stat each record and
    // retain its progress and count, never its annotation text.
    for (let index = 0; index < migrated.length; index += 16) {
      await Promise.all(migrated.slice(index, index + 16).map(async id => {
        try {
          const path = join(directory, `${id}.json`)
          const stamp = fileStamp(await fs.stat(path, { bigint: true }))
          let cached = summaries.get(id)
          if (cached?.stamp !== stamp) {
            cached = { stamp, value: summary(await readRecord(path)) }
            summaries.set(id, cached)
          }
          result.set(id, cached.value)
        } catch (error) { warn(error) }
      }))
    }
    return { values: result, unavailable }
  }

  return { readState, updateState, listSummaries }
}

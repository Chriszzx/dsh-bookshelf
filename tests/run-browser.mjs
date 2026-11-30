import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, openSync, writeSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBrowser } from './helpers/browser-env.mjs'

// One process per browser suite. The groups below are the single source of truth
// for CI: browser.yml reads them with `--list-groups --json`, so registering a new
// suite here never needs a workflow edit. Measured totals (Windows/Node 25, plan
// appendix) stay within a few seconds of each other and the heaviest suites
// (pagination-geometry, tab-persistence, tts-playback, settings-dialog,
// layout-fonts) are split across groups. Append new suites to the lightest group.
const SUITE_GROUPS = {
  a: ['reading-snapshot', 'file-import', 'pagination-geometry', 'plugin-config-page'], // ~71s + plugin-config-page
  b: ['discussion-handoff', 'tab-persistence', 'shelf-tags', 'tts-playback', 'annotations-panel', 'guide-dialog'], // ~69s + guide-dialog
  c: [
    'layout-fonts', 'finish-prompt', 'list-layout', 'settings-dialog', 'audiobook-dialog',
    'audiobook-playback', 'annotations-ui', 'selection-menu', 'highlights-browser',
    'selection-speech-browser', 'toc-sticky', 'shelf-grid',
  ], // ~72s
}
const GROUP_NAMES = Object.keys(SUITE_GROUPS)
const SUITES = Object.values(SUITE_GROUPS).flat()
const SUITE_TIMEOUT_MS = 240000
const TAIL_LINES = 20
const TAIL_BUFFER = 200

// A suite listed twice or left out of every group would silently change a
// group's runtime, so fail before anything is spawned.
for (const [index, name] of SUITES.entries()) {
  if (SUITES.indexOf(name) !== index) throw new Error(`Browser suite listed twice: ${name}`)
}

// The failure artifact must survive a read-only checkout, so the log falls back
// to the OS temp directory and only degrades to console-only when both fail.
let logHandle = null
let logPath = null

function appendLog(text) {
  if (logHandle === null) return
  try {
    writeSync(logHandle, text)
  } catch {
    // Losing the artifact must not hide results that already reached the console.
    logHandle = null
  }
}

function say(text) {
  console.log(text)
  appendLog(`${text}\n`)
}

function warn(text) {
  console.error(text)
  appendLog(`${text}\n`)
}

async function openLog() {
  const root = fileURLToPath(new URL('../', import.meta.url))
  for (const path of [join(root, '.local', 'browser-run.log'), join(tmpdir(), 'bookshelf-browser-run.log')]) {
    try {
      await mkdir(dirname(path), { recursive: true })
      logHandle = openSync(path, 'w')
      logPath = path
      return
    } catch { /* Try the next writable location. */ }
  }
}

function closeLog() {
  if (logHandle === null) return
  try { closeSync(logHandle) } catch { /* The run already finished; nothing to repair. */ }
  logHandle = null
}

function seconds(milliseconds) {
  return `${(milliseconds / 1000).toFixed(1)}s`
}

// GitHub splits workflow commands on raw line breaks and expands `%` escapes, so
// the whole tail has to be encoded into one line to stay a single annotation.
function escapeCommand(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

// Point the annotation at the throwing assertion when the stack names a line, so
// the failure opens tests/<suite>.mjs at the statement instead of the file top.
function failureLine(result) {
  const pattern = new RegExp(`[/\\\\]${result.name}\\.mjs:(\\d+)`)
  for (const line of result.tail) {
    const match = pattern.exec(line)
    if (match) return match[1]
  }
  return null
}

function annotateFailure(result) {
  const reason = result.timedOut
    ? `timed out after ${SUITE_TIMEOUT_MS / 1000}s`
    : `failed with exit code ${result.code} after ${seconds(result.milliseconds)}`
  const tail = result.tail.slice(-TAIL_LINES)
  const message = [`${result.name}: ${reason}`, ...tail].join('\n')
  const line = failureLine(result)
  const properties = [`file=tests/${result.name}.mjs`, line ? `line=${line}` : null, `title=${result.name}`].filter(Boolean).join(',')
  say(`::error ${properties}::${escapeCommand(message)}`)
}

// Mirror one child stream to its own console stream and to the log, one
// `[suite]`-prefixed line at a time: a child may split a line across writes, and
// a log without prefixes cannot be attributed after the fact.
function tee(stream, output, name, tail) {
  let pending = ''
  const flush = line => {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line
    const rendered = text ? `[${name}] ${text}\n` : `[${name}]\n`
    output.write(rendered)
    appendLog(rendered)
    tail.push(text)
    if (tail.length > TAIL_BUFFER) tail.shift()
  }
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const line of lines) flush(line)
  })
  stream.on('end', () => {
    if (pending) flush(pending)
    pending = ''
  })
}

async function stopTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'inherit' })
      killer.once('error', () => { child.kill(); resolve() })
      killer.once('exit', resolve)
    })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}

async function runSuite(name, browser) {
  say(`\nRunning browser suite: ${name}`)
  const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-suite-'))
  const owned = await realpath(temporary)
  const parent = await realpath(tmpdir())
  const tail = []
  const started = performance.now()
  let child, timer, stopping, timedOut = false
  let code
  try {
    // Child homes, fixtures and browser profiles stay inside this owned root,
    // including when a failed suite cannot reach its own finally block.
    child = spawn(process.execPath, [fileURLToPath(new URL(`${name}.mjs`, import.meta.url))], {
      // Piped so every line reaches the log; stdin stays unused by the suites.
      stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      env: { ...process.env, CHROME_BIN: browser, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
    tee(child.stdout, process.stdout, name, tail)
    tee(child.stderr, process.stderr, name, tail)
    timer = setTimeout(() => {
      warn(`Browser suite timed out after ${SUITE_TIMEOUT_MS / 1000} seconds: ${name}`)
      timedOut = true
      stopping = stopTree(child)
    }, SUITE_TIMEOUT_MS)
    code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      // Wait for 'close' instead of 'exit' so the piped output is fully drained.
      child.once('close', (status, signal) => resolve(signal ? 1 : status ?? 1))
    })
  } finally {
    clearTimeout(timer)
    await (stopping ?? stopTree(child))
    assert.equal(await realpath(temporary), owned)
    assert.equal(dirname(owned), parent)
    assert.ok(basename(owned).startsWith('bookshelf-suite-'))
    await rm(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  return { name, code, milliseconds: performance.now() - started, tail, timedOut }
}

function summarize(results) {
  const total = results.reduce((sum, result) => sum + result.milliseconds, 0)
  say('')
  say(`Browser suite summary: ${results.length} suite(s), ${seconds(total)} total`)
  for (const result of results) say(`  ${result.code === 0 ? 'pass' : 'FAIL'}  ${result.name.padEnd(26)}${seconds(result.milliseconds)}`)
  if (results.length > 0 && results.every(result => result.code === 0)) say('All selected browser suites passed.')
  say(`Log: ${logPath ?? 'not written (no writable location)'}`)
}

// Returns the suites to run, or null when only printing the group table.
function parseArguments() {
  const requestedSuites = []
  const requestedGroups = []
  let listGroups = false
  let json = false
  const argumentsList = process.argv.slice(2)
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index]
    if (argument === '--group') {
      const group = argumentsList[index + 1]
      index += 1
      if (!group || !Object.hasOwn(SUITE_GROUPS, group)) throw new Error(`Unknown browser suite group: ${group}. Choose ${GROUP_NAMES.join(', ')}.`)
      requestedGroups.push(group)
    } else if (argument === '--list-groups') {
      listGroups = true
    } else if (argument === '--json') {
      json = true
    } else if (argument.startsWith('--')) {
      throw new Error(`Unknown option: ${argument}. Pass suite names, --group <name>, or --list-groups [--json].`)
    } else {
      if (!SUITES.includes(argument)) throw new Error(`Unknown browser suite: ${argument}. Choose ${SUITES.join(', ')}.`)
      requestedSuites.push(argument)
    }
  }
  if (requestedSuites.length > 0 && requestedGroups.length > 0) throw new Error('Choose suite names or --group, not both.')
  if (listGroups) {
    if (json) console.log(JSON.stringify(GROUP_NAMES))
    else for (const group of GROUP_NAMES) console.log(`${group}: ${SUITE_GROUPS[group].join(', ')}`)
    return null
  }
  if (requestedSuites.length > 0) return requestedSuites
  if (requestedGroups.length > 0) return requestedGroups.flatMap(group => SUITE_GROUPS[group])
  return SUITES
}

async function main() {
  const selected = parseArguments()
  if (selected === null) return
  await openLog()
  const results = []
  let failure
  try {
    if (logPath) say(`Browser suites log: ${logPath}`)
    else warn('Could not create a browser suite log; continuing with console output only.')
    say(`Started ${new Date().toISOString()} · ${process.platform} · node ${process.version}`)
    const browser = await findBrowser()
    // setup-chrome reports the resolved version as CHROME_VERSION, which keeps the
    // runner image's real browser visible in the artifact log and not only in CI.
    const version = process.env.CHROME_VERSION
    say(`Browser: ${browser}${version ? ` (Chrome ${version})` : ''}`)
    for (const name of selected) {
      const result = await runSuite(name, browser)
      results.push(result)
      if (result.code === 0) continue
      annotateFailure(result)
      failure = result
      break
    }
  } finally {
    // Summarize even when the harness itself throws, so the artifact always ends
    // with the per-suite durations and the log path.
    summarize(results)
    closeLog()
  }
  // A non-zero exit still lets the piped console output drain before Node exits.
  if (failure) process.exitCode = failure.code || 1
}

await main()

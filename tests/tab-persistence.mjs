// Functional lifecycle regression, not a visual preview of DSH.
// Uses a detected Chromium browser, pinned React dev dependencies and generated books.
// BOOKSHELF_TEST_FIXTURES can override the generated fixtures.
//
// Timing convention (shared with the other browser suites, see
// tests/helpers/condition.mjs): wait for the observable a step produces with
// `until(predicate, {timeout, message})`; use `hold(ms, predicate, message)`
// only to prove "nothing changed" over a bounded window, and `settle(ms)` only
// for a repaint that has no observable signal. The poll budget and the settle
// window scale 1.5x on CI.
import { conditionRuntimeScript, until as pollUntil } from './helpers/condition.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, writeFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareBrowserEnvironment, browserLaunchArgs, navigateTestPage } from './helpers/browser-env.mjs'
import { once } from 'node:events'

const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-tab-test-'))
const ownedPath = await realpath(temporary)
process.env.DSH_HOME = join(temporary, 'home')
import { applyTestHost as apply } from './helpers/host-context.mjs'
let route
apply({ effect: fn => fn(), webServer: { port: 0, register(value) { route = value; return () => {} } }, logger: { info() {}, warn() {}, error() {} } })
let chrome, socket, server
const page = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}</style></head><body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>window.__ModuleLoader__={load(d){window.definition=d}};</script><script src="/client.js"></script>
<script>
window.errors=[];window.addEventListener('error',e=>errors.push(e.message));window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
const originalError=console.error;console.error=(...args)=>{errors.push(args.map(String).join(' '));originalError(...args)};
const t=(key,p)=>key+(p?'('+Object.entries(p).map(([k,v])=>k+'='+v).join(',')+')':'');
const regs=[];
const plugin=definition.factory(id=>{if(id==='react')return React;throw Error(id)});
plugin.apply({effect:fn=>fn(),locale:{register(){return()=>{}},bind(){return t}},slots:{inject(k,fn){fn()},register(o,C){regs.push({o,C});return()=>{}}}});
const Panel=regs.find(r=>r.o.name==='main').C;
const root=ReactDOM.createRoot(document.getElementById('root'));
window.mount=()=>ReactDOM.flushSync(()=>root.render(React.createElement(Panel,{t})));
window.unmount=()=>ReactDOM.flushSync(()=>root.render(React.createElement('div',null,'another DSH panel')));
${conditionRuntimeScript()}
window.labels=()=>[...document.querySelectorAll('.bs-control-label')].map(e=>e.textContent).find(s=>s.includes('pageOf')||s.includes('pageRangeOf'))||'';
window.click=title=>{const node=document.querySelector('button[title="'+title+'"]');if(!node)throw Error('missing '+title);ReactDOM.flushSync(()=>node.click())};
window.openBook=async(title)=>{await until(()=>[...document.querySelectorAll('.bs-book-title')].some(e=>e.textContent===title));const card=[...document.querySelectorAll('.bs-book-title')].find(e=>e.textContent===title).closest('.bs-card');ReactDOM.flushSync(()=>card.querySelector('.bs-cover').click())};
window.check=(condition,message)=>{if(!condition)throw Error(message)};
window.roundTrip=async()=>{const expected=labels();unmount();await settle(25);mount();await until(()=>{const frame=document.querySelector('.bs-epub-frame');const ready=frame?.contentDocument?.body?.childElementCount>0||[...document.querySelectorAll('.bs-pdf-page canvas')].some(canvas=>canvas.style.opacity==='1');return !!document.querySelector('.bs-reader')&&ready&&labels()===expected});await hold(100,()=>labels()===expected,'restored reader did not settle on '+expected)};
mount();
</script></body></html>`
let delayWrites = false
let delayDefaults = false
let failWrites = false
let failReads = false
let writesDuringFailedRead = 0
// Observable server state so waits can follow a request instead of a sleep:
// the delayed defaults response and the number of finished state writes.
let delayedDefaultsServed = 0
let pendingStateWrites = 0
let completedStateWrites = 0
const failedEpubAssets = new Set()
try {
  const { fixtures, chromePath } = await prepareBrowserEnvironment(temporary, { books: true })
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://test').pathname
      const files = { '/react.js': join(fixtures, 'node_modules/react/umd/react.development.js'), '/react-dom.js': join(fixtures, 'node_modules/react-dom/umd/react-dom.development.js'), '/client.js': join(pluginDir, 'client.js') }
      if (path === '/test.html') { res.setHeader('content-type', 'text/html'); res.end(page); return }
      if (files[path]) { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(files[path])); return }
      if (failedEpubAssets.has(path)) {
        res.writeHead(503)
        res.end()
        return
      }
      if (delayDefaults && req.method === 'GET' && path.endsWith('/settings')) {
        await new Promise(r => setTimeout(r, 3500))
        delayedDefaultsServed++
      }
      if (failReads && path.endsWith('/state')) {
        if (req.method === 'GET') {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'simulated read failure' }))
          return
        }
        writesDuringFailedRead++
      }
      if (failWrites && ['PUT', 'PATCH'].includes(req.method) && path.endsWith('/state')) {
        req.resume()
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'simulated write failure' }))
        return
      }
      if (delayWrites && req.method === 'PUT' && path.endsWith('/state')) await new Promise(r => setTimeout(r, 800))
      const tracksStateWrite = ['PUT', 'PATCH'].includes(req.method) && path.endsWith('/state')
      if (tracksStateWrite) pendingStateWrites++
      try {
        await route.handler(req, res)
      } finally {
        if (tracksStateWrite) { pendingStateWrites--; completedStateWrites++ }
      }
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  async function importBook(title, format, file, settings, progress) {
    const response = await fetch(`${origin}/bookshelf/api/books?name=${title}.${format}&title=${title}&format=${format}`, { method: 'POST', body: await readFile(join(fixtures, file)) })
    assert.equal(response.status, 201)
    const { book } = await response.json()
    if (title === 'EPUB') {
      const legacy = { version: 1, books: { [book.id]: { settings: { ...settings, pageMode: 'scroll' }, progress,
        bookmarks: [{ id: 'legacy', label: 'Legacy bookmark', format: 'epub', chapterIndex: 0, scrollRatio: .4 }] } } }
      await writeFile(join(process.env.DSH_HOME, 'bookshelf', 'state.json'), JSON.stringify(legacy))
      return book.id
    }
    const saved = await fetch(`${origin}/bookshelf/api/books/${book.id}/state`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings, progress }) })
    assert.equal(saved.status, 200)
    return book.id
  }
  const epubId = await importBook('EPUB', 'epub', 'paged-long.epub', { pageMode: 'paged', pageMargin: 'compact' }, { format: 'epub', chapterIndex: 0, scrollRatio: .4, percent: .4 })
  const pdfId = await importBook('PDF', 'pdf', 'mixed.pdf', { pdfView: 'single', pdfFit: 'page' }, { format: 'pdf', page: 2, percent: .4 })
  await importBook('FreshPDF', 'pdf', 'mixed.pdf', undefined, undefined)
  await importBook('Fresh', 'epub', 'paged-long.epub', undefined, undefined)
  assert.equal((await fetch(`${origin}/bookshelf/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings: { fontSize: 20, pageMode: 'paged', pageMargin: 'fill' } }) })).status, 200)
  // Seed genuine pre-upgrade files, bypassing the current settings sanitizer.
  const statePath = join(process.env.DSH_HOME, 'bookshelf', 'state.json')
  const legacy = JSON.parse(await readFile(statePath, 'utf8'))
  const defaultsPath = join(process.env.DSH_HOME, 'bookshelf', 'defaults.json')
  const defaults = JSON.parse(await readFile(defaultsPath, 'utf8'))
  defaults.settings.pageMode = 'scroll'
  await writeFile(defaultsPath, JSON.stringify(defaults))
  chrome = spawn(chromePath, [...browserLaunchArgs(), '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking', `--user-data-dir=${join(temporary, 'chrome')}`, '--remote-debugging-port=0', '--window-size=1400,1000', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const browserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Chrome startup timeout')), 10000)
    let log = ''
    chrome.once('error', error => { clearTimeout(timer); reject(error) })
    chrome.stderr.on('data', chunk => { log += chunk; const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]) } })
  })
  const debugOrigin = 'http://' + new URL(browserUrl).host
  const targets = await (await fetch(`${debugOrigin}/json`)).json()
  const target = targets.find(p => p.url === 'about:blank')
  assert.ok(target, 'test target')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r, j) => { socket.onopen = r; socket.onerror = j })
  await navigateTestPage(socket, `${origin}/test.html`)
  let sequence = 0
  async function evaluate(expression) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.removeEventListener('message', listener); reject(Error('CDP evaluation timeout')) }, 45000)
      const listener = event => {
        const message = JSON.parse(event.data)
        if (message.id !== id) return
        clearTimeout(timer); socket.removeEventListener('message', listener)
        const result = message.result
        if (message.error || result?.exceptionDetails) reject(Error(JSON.stringify(message.error || result.exceptionDetails)))
        else resolve(result?.result?.value)
      }
      socket.addEventListener('message', listener)
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
  }
  const startup = Date.now()
  while (true) {
    try { if (await evaluate('Boolean(window.openBook)')) break } catch (error) {
      if (!error.message.includes('Execution context was destroyed')) throw error
    }
    assert.ok(Date.now() - startup < 10000, 'test page initialized')
    await new Promise(r => setTimeout(r, 100))
  }
  failReads = true
  await evaluate(`(async()=>{
    await openBook('EPUB')
    await until(()=>document.querySelector('.bs-reader-state-error')?.textContent.includes('readingLoadFailed'))
    check(!document.querySelector('.bs-epub-frame'),'failed load must not start a new book')
    await hold(850,()=>!document.querySelector('.bs-epub-frame'),'failed load must stay without a book frame')
  })()`)
  assert.equal(writesDuringFailedRead, 0)
  await assert.rejects(readFile(join(process.env.DSH_HOME, 'bookshelf', 'states', `${epubId}.json`)), { code: 'ENOENT' })
  const afterFailure = JSON.parse(await readFile(statePath, 'utf8')).books[epubId]
  assert.deepEqual(afterFailure, legacy.books[epubId], 'failure leaves all saved fields untouched')
  failReads = false
  const locationAsset = '/bookshelf/assets/lib/epub-location.mjs'
  const paginationAsset = '/bookshelf/assets/lib/epub-pagination.mjs'
  failedEpubAssets.add(locationAsset)
  failedEpubAssets.add(paginationAsset)
  await evaluate(`(async()=>{
    document.querySelector('.bs-reader-state-error button').click()
    await until(()=>document.querySelector('.bs-reader-state-error')?.textContent.includes('openFailed'))
    check(!document.querySelector('.bs-epub-frame'),'EPUB must wait for its required modules')
    // Retry the failed module load: the error copy must stay switched to the
    // module failure and no frame may start. Poll both conditions together
    // over a bounded window so a late retry that did open a frame is caught.
    await hold(850,()=>{
      const error=document.querySelector('.bs-reader-state-error')
      return Boolean(error&&error.textContent.includes('openFailed')&&!document.querySelector('.bs-epub-frame'))
    },'module failure keeps the error and no book frame')
  })()`)
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).books[epubId], afterFailure, 'module failure preserves progress and bookmarks')
  failedEpubAssets.delete(locationAsset)
  await evaluate(`(async()=>{
    const previousError = document.querySelector('.bs-reader-state-error')
    const previousMessage = previousError.textContent
    previousError.querySelector('button').click()
    await until(()=>{
      const message = document.querySelector('.bs-reader-state-error')?.textContent
      return message !== previousMessage && message?.includes('epub-pagination.mjs')
    })
    check(!document.querySelector('.bs-epub-frame'),'EPUB must still wait for pagination')
  })()`)
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).books[epubId], afterFailure, 'pagination failure preserves progress and bookmarks')
  failedEpubAssets.delete(paginationAsset)
  await evaluate(`(async()=>{
    document.querySelector('.bs-reader-state-error button').click()
    await until(()=>labels())
    document.querySelectorAll('.bs-aside-tab')[1].click()
    await until(()=>document.querySelector('.bs-reading-label')?.textContent==='Legacy bookmark')
  })()`)
  const epub = await evaluate(`(async()=>{await until(()=>labels());await until(()=>{const label=labels();const current=Number(/current=(\\d+)/.exec(label)?.[1]);const total=Number(/total=(\\d+)/.exec(label)?.[1]);return Number.isFinite(current)&&Number.isFinite(total)&&Math.abs(current-(1+.4*(total-1)))<=2},{message:'legacy 40% position is restored'});const before=labels();await roundTrip();check(labels()===before,'EPUB page changed: '+before+' -> '+labels());click('nextPage');const turned=labels();await roundTrip();check(labels()===turned,'EPUB immediate switch lost page');return {before,after:labels()}})()`)
  const migrated = (await (await fetch(`${origin}/bookshelf/api/books/${epubId}/state`)).json()).state
  assert.equal(migrated.settings.pageMode, 'paged')
  assert.equal(migrated.bookmarks[0].id, 'legacy')
  const initialPage = Number(epub.before.match(/current=(\d+)/)[1])
  const totalPages = Number(epub.before.match(/total=(\d+)/)[1])
  assert.ok(Math.abs(initialPage - (1 + .4 * (totalPages - 1))) <= 2, 'legacy 40% position restores within one spread')
  console.log('EPUB legacy position restored in paged layout', epub)
  delayWrites = true
  const pdf = await evaluate(`(async()=>{click('back');await openBook('PDF');await until(()=>document.querySelector('.bs-pdf-page'));await until(()=>labels()==='pageOf(current=2,total=5)',{message:'PDF restores its saved page'});const before=labels();await roundTrip();check(labels()===before,'PDF initial page changed');click('nextPage');const turned=labels();await roundTrip();check(labels()===turned,'PDF immediate switch lost page: '+turned+' -> '+labels());return {before,after:labels()}})()`)
  console.log('PDF single + delayed writes', pdf)
  const continuous = await evaluate(`(async()=>{const before=labels();click('pdfViewMode');const scroller=document.querySelector('.bs-pdf-scroll');check(!!scroller,'PDF switched to continuous mode');scroller.scrollTop=0;scroller.dispatchEvent(new Event('scroll'));await hold(600,()=>labels()===before,'PDF mode switch lost current page: '+before);await roundTrip();check(labels()===before,'PDF continuous page changed');check(document.querySelectorAll('.bs-pdf-page').length>1,'PDF view lost');return labels()})()`)
  console.log('PDF continuous', continuous)
  await evaluate(`(async()=>{
    click('back')
    await openBook('FreshPDF')
    await until(()=>document.querySelector('button[title="nextPage"]:enabled'))
    document.querySelector('button[title="nextPage"]').click()
    const chosen='pageOf(current=2,total=5)'
    await until(()=>labels()===chosen,{message:'the early page turn applies'})
    // The late initial restore is what used to overwrite the page turn; hold
    // the "page stays chosen" invariant over the window it would have landed.
    await hold(500,()=>labels()===chosen,'initial PDF restore overwrote an early page turn')
    await roundTrip()
    check(labels()===chosen,'the early page turn must survive reopening')
    click('back')
    await openBook('PDF')
    await until(()=>labels()==='pageOf(current=3,total=5)')
  })()`)
  delayWrites = false
  delayDefaults = true
  const defaultsBaseline = delayedDefaultsServed
  console.log('PDF independent of EPUB defaults', await evaluate(`(async()=>{unmount();await settle(25);const start=performance.now();mount();await until(()=>document.querySelector('.bs-pdf-page'));const elapsed=performance.now()-start;check(elapsed<2500,'PDF blocked by unrelated defaults GET');return {elapsedMs:Math.round(elapsed)}})()`))
  // The stale defaults response must land (and be applied by the client) before
  // the next fixture changes the same switches; both are observable.
  await pollUntil(()=>delayedDefaultsServed>defaultsBaseline,{message:'the delayed Host defaults response completed'})
  await evaluate('settle(300)')
  delayDefaults = false
  await evaluate(`(async()=>{
    click('back');await openBook('EPUB');await until(()=>labels());
    click('readingSettings');
    await until(()=>[...document.querySelectorAll('.bs-segment')].some(node=>node.textContent==='spreadSingle'),{message:'the paged layout choices are rendered'});
    const choices=[...document.querySelectorAll('.bs-segment')].map(node=>node.textContent);
    check(!choices.includes('modeScroll')&&!choices.includes('modePaged'),'obsolete mode selector');
    check(choices.includes('spreadSingle')&&choices.includes('spreadAuto'),'missing paged layout choices');
    click('back');unmount();await settle(25);mount();await until(()=>document.querySelector('.bs-book-title'));
    check(!document.querySelector('.bs-reader')&&!!document.querySelector('.bs-shelf'),'explicit back did not retain shelf');
  })()`)
  const shelf = await evaluate(`(async()=>{const input=document.querySelector('.bs-search-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'EPUB');input.dispatchEvent(new Event('input',{bubbles:true}));await until(()=>{const titles=[...document.querySelectorAll('.bs-book-title')].map(node=>node.textContent);return titles.length===2&&titles.includes('EPUB')&&titles.includes('Fresh')},{message:'search narrows the shelf to the EPUB volumes'});const select=document.querySelector('.bs-sort-select');select.value='title';select.dispatchEvent(new Event('change',{bubbles:true}));await settle(80);unmount();await settle(25);mount();await until(()=>document.querySelector('.bs-search-input'));check(document.querySelector('.bs-search-input').value==='EPUB','query lost');check(document.querySelector('.bs-sort-select').value==='title','sort lost');return {query:document.querySelector('.bs-search-input').value,sort:document.querySelector('.bs-sort-select').value}})()`)
  console.log('Shelf', shelf)
  // Scroll events are dispatched by the event loop, so the view state that the
  // remount restores only updates after a bounded settle; that window is the
  // "no observable signal" case this helper keeps.
  console.log('Shelf scroll', await evaluate(`(async()=>{document.getElementById('root').style.height='260px';await until(()=>{const scroll=document.querySelector('.bs-scroll');return scroll&&scroll.scrollHeight-scroll.clientHeight>120},{message:'the shortened shelf overflows'});document.querySelector('.bs-scroll').scrollTop=120;await settle(80);const before=document.querySelector('.bs-scroll').scrollTop;check(before>0,'shelf must scroll');unmount();await settle(25);mount();await until(()=>document.querySelector('.bs-book-title'));await until(()=>document.querySelector('.bs-scroll').scrollTop===before,{message:'the shelf scroll position is restored'});const after=document.querySelector('.bs-scroll').scrollTop;check(before===after,'shelf scroll lost');document.getElementById('root').style.height='100%';return {before,after}})()`))
  await pollUntil(async()=>{
    const [pdfState, epubState] = await Promise.all([
      (await fetch(`${origin}/bookshelf/api/books/${pdfId}/state`)).json(),
      (await fetch(`${origin}/bookshelf/api/books/${epubId}/state`)).json(),
    ])
    return pdfState.state.progress.page === 3 && epubState.state.progress.scrollRatio > 0
  },{message:'the saved PDF page and EPUB scroll ratio are persisted'})
  const savedPdf = await (await fetch(`${origin}/bookshelf/api/books/${pdfId}/state`)).json()
  assert.equal(savedPdf.state.progress.page, 3)
  const savedEpub = await (await fetch(`${origin}/bookshelf/api/books/${epubId}/state`)).json()
  assert.ok(savedEpub.state.progress.scrollRatio > 0)
  await evaluate(`(async()=>{
    const input=document.querySelector('.bs-search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'');
    input.dispatchEvent(new Event('input',{bubbles:true}));
    await openBook('PDF');await until(()=>document.querySelector('.bs-pdf-page'));await until(()=>labels()==='pageOf(current=3,total=5)',{message:'PDF restored the saved page before the save-failure test'});
  })()`)
  failWrites = true
  await evaluate(`(async()=>{
    click('addBookmark');
    await until(()=>document.querySelector('.bs-banner-error')?.textContent.includes('readingSaveFailed'));
    const failures=()=>window.errors.filter(message=>message.includes('simulated write failure')).length;
    const before=failures();
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    await until(()=>failures()>before,{message:'Escape retried the pending bookmark write'});
    check(!!document.querySelector('.bs-reader'),'Escape discarded the pending bookmark');
  })()`)
  failWrites = false
  await evaluate(`(async()=>{
    document.querySelector('.bs-banner-error button').click();
    await until(()=>!document.querySelector('.bs-banner-error'));
    click('back');await until(()=>document.querySelector('.bs-shelf'));
  })()`)
  const retriedPdf = await (await fetch(`${origin}/bookshelf/api/books/${pdfId}/state`)).json()
  assert.equal(retriedPdf.state.bookmarks.length, 1, 'retry persists the original bookmark')
  delayDefaults = true
  console.log('EPUB waits for Host defaults', await evaluate(`(async()=>{const input=document.querySelector('.bs-search-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'');input.dispatchEvent(new Event('input',{bubbles:true}));unmount();await settle(25);mount();await openBook('Fresh');await hold(300,()=>!document.querySelector('.bs-epub-frame'),'EPUB mounted with fallback defaults');await until(()=>document.querySelector('.bs-epub-frame'));const font=()=>document.querySelector('.bs-epub-frame').contentDocument.documentElement.style.getPropertyValue('--bb-font-size');await until(()=>font()==='20px',{message:'the Host default font size is applied'});check(!!labels(),'Host default paged mode not applied');unmount();await settle(25);mount();await until(()=>document.querySelector('.bs-epub-frame'));await until(()=>font()==='20px',{message:'the Host default font size survives remount'});check(font()==='20px','default font lost on remount');click('back');return {font:'20px',mode:'paged'}})()`))
  delayDefaults = false
  const writesBeforeDelete = completedStateWrites
  await evaluate(`(async()=>{await openBook('EPUB');await until(()=>document.querySelector('.bs-epub-frame'));await until(()=>labels(),{message:'the EPUB page is ready before delete'});await settle(700);unmount()})()`)
  // The reader saves on open and flushes on unmount; both are observable on the
  // Host, so wait for that write instead of sleeping, or a late 404 write would
  // add a console error after the delete.
  await pollUntil(()=>pendingStateWrites===0&&completedStateWrites>writesBeforeDelete,{message:'the unmount progress write completed before deleting the book'})
  assert.equal((await fetch(`${origin}/bookshelf/api/books/${epubId}`, { method: 'DELETE' })).status, 200)
  await evaluate(`(async()=>{mount();await until(()=>document.querySelector('.bs-search-input'));check(!document.querySelector('.bs-reader'),'deleted book must not reopen');check(!document.querySelector('.bs-reader-state-error'),'deleted book caused reader error');unmount();mount();await until(()=>document.querySelector('.bs-search-input'));check(!document.querySelector('.bs-reader'),'deleted selection not cleared')})()`)
  assert.deepEqual(await evaluate('window.errors'), ['bookshelf: could not load reading state Error: simulated read failure', 'bookshelf: could not save reading state Error: simulated write failure', 'bookshelf: could not save reading state Error: simulated write failure'])
  console.log('PASS: durable state, deleted-book recovery and console checks')
} finally {
  socket?.close()
  if (chrome && chrome.exitCode === null) { const exited = once(chrome, 'exit'); chrome.kill('SIGTERM'); await exited }
  if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)) }
  // Delete only the exact temporary directory created and resolved above.
  assert.equal(await realpath(temporary), ownedPath)
  await rm(ownedPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

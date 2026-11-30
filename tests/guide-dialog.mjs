// The first-run usage guide: it opens by itself once after the shelf list
// loads, never again once the marker exists, reopens from the header info
// button, closes on Escape and on the backdrop, returns focus to the button,
// keeps that focus when the shelf re-renders behind it, and stays inside a
// 390px-wide panel without horizontal overflow. The real Host and Client run in
// isolated Chrome.
// Run: node tests/guide-dialog.mjs (needs Chrome and React UMD fixtures).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareBrowserEnvironment, browserLaunchArgs, navigateTestPage } from './helpers/browser-env.mjs'

const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-guide-'))
process.env.DSH_HOME = join(temporary, 'home')
import { applyTestHost as apply } from './helpers/host-context.mjs'
let route, chrome, socket, server

apply({
  effect: fn => fn(),
  webServer: { register(value) { route = value; return () => {} } },
  logger: { info() {}, warn() {}, error() {} },
})

// The one-time marker: its presence is what keeps a reload from repeating the
// tour, so the suite writes and reads the same key the Client uses.
const GUIDE_KEY = 'bookshelf.guide.v1'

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
window.wait=ms=>new Promise(r=>setTimeout(r,ms));
window.until=async(fn)=>{const start=Date.now();while(Date.now()-start<20000){if(fn())return;await wait(40)}throw Error('Timed out: '+fn)};
window.check=(condition,message)=>{if(!condition)throw Error(message)};
window.dialog=()=>document.querySelector('.bs-guide-dialog');
window.guideTrigger=()=>document.querySelector('.bs-guide-trigger');
window.marker=()=>localStorage.getItem('${GUIDE_KEY}');
window.escape=()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
window.sections=()=>[...document.querySelectorAll('.bs-guide-section')];
window.openGuide=async()=>{const button=guideTrigger();button.focus();button.click();await until(()=>dialog())};
window.mount();
</script></body></html>`

try {
  const { fixtures, chromePath } = await prepareBrowserEnvironment(temporary, { books: true })
  const staticFiles = {
    '/react.js': [join(fixtures, 'node_modules/react/umd/react.development.js'), 'text/javascript'],
    '/react-dom.js': [join(fixtures, 'node_modules/react-dom/umd/react-dom.development.js'), 'text/javascript'],
    '/client.js': [join(pluginDir, 'client.js'), 'text/javascript'],
    '/docs/preview.svg': [join(pluginDir, 'docs/preview.svg'), 'image/svg+xml'],
    '/docs/preview.zh.svg': [join(pluginDir, 'docs/preview.zh.svg'), 'image/svg+xml'],
  }
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://test').pathname
      if (path === '/test.html') { res.setHeader('content-type', 'text/html'); res.end(page); return }
      const file = staticFiles[path]
      if (file) { res.setHeader('content-type', file[1]); res.end(await readFile(file[0])); return }
      await route.handler(req, res)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const api = `${origin}/bookshelf/api`

  // Two books keep the shelf tools (and the layout toggle) mounted, so the info
  // button is exercised in both shelf layouts.
  for (const [name, title, format] of [['mixed.pdf', 'Mixed', 'pdf'], ['paged-long.epub', 'Paged', 'epub']]) {
    const imported = await fetch(`${api}/books?name=${name}&title=${title}&format=${format}`, {
      method: 'POST',
      body: await readFile(join(fixtures, name)),
    })
    assert.equal(imported.status, 201)
  }

  chrome = spawn(chromePath, [
    ...browserLaunchArgs(), '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    `--user-data-dir=${join(temporary, 'chrome')}`, '--remote-debugging-port=0',
    '--window-size=1240,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  const browserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Chrome startup timeout')), 10000)
    let log = ''
    chrome.once('error', error => { clearTimeout(timer); reject(error) })
    chrome.stderr.on('data', chunk => {
      log += chunk
      const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
  })
  const debugOrigin = 'http://' + new URL(browserUrl).host
  const targets = await (await fetch(`${debugOrigin}/json`)).json()
  const target = targets.find(entry => entry.url === 'about:blank')
  assert.ok(target, 'test target')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  await navigateTestPage(socket, `${origin}/test.html`)
  let sequence = 0
  function send(method, params) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.removeEventListener('message', listener); reject(Error(`${method} timeout`)) }, 45000)
      const listener = event => {
        const message = JSON.parse(event.data)
        if (message.id !== id) return
        clearTimeout(timer); socket.removeEventListener('message', listener)
        if (message.error) reject(Error(JSON.stringify(message.error)))
        else resolve(message.result)
      }
      socket.addEventListener('message', listener)
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result?.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails))
    return result?.result?.value
  }
  const waitForMount = async () => {
    const startup = Date.now()
    while (true) {
      try { if (await evaluate('Boolean(window.mount && document.querySelector(".bs-shelf"))')) return } catch (error) {
        if (!error.message.includes('Execution context was destroyed')) throw error
      }
      assert.ok(Date.now() - startup < 10000, 'test page initialized')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  await waitForMount()

  // First load with no marker: the guide opens itself once, after the list is
  // there, with the dialog contract the plan asks for.
  assert.equal(await evaluate(`(async()=>{
    await until(()=>document.querySelectorAll('.bs-card').length===2);
    await until(()=>dialog());
    const node=dialog();
    check(node.getAttribute('role')==='dialog','role=dialog: '+node.getAttribute('role'));
    check(node.getAttribute('aria-modal')==='true','aria-modal=true: '+node.getAttribute('aria-modal'));
    const labelled=node.getAttribute('aria-labelledby');
    const title=labelled?document.getElementById(labelled):null;
    check(!!title&&title.textContent==='guideTitle','aria-labelledby points at the dialog title: '+labelled);
    check(sections().length===6,'six sections: '+sections().length);
    check(document.querySelectorAll('.bs-guide-dialog').length===1,'only one guide dialog');
    check(node.contains(document.activeElement),'focus moved into the dialog: '+document.activeElement?.className);
    check(marker()==='1','marker written when it opens: '+marker());
    const close=[...node.querySelectorAll('.bs-icon-button')].find(button=>button.getAttribute('aria-label')==='dismiss');
    check(!!close,'close button present');
    return true;
  })()`), true)

  // The × closes it and focus lands back on the header button.
  assert.equal(await evaluate(`(async()=>{
    [...dialog().querySelectorAll('.bs-icon-button')].find(button=>button.getAttribute('aria-label')==='dismiss').click();
    await until(()=>!dialog());
    check(!document.querySelector('.bs-apple-backdrop'),'backdrop removed with the dialog');
    await until(()=>document.activeElement===guideTrigger());
    check(document.activeElement===guideTrigger(),'focus returns to the info button: '+document.activeElement?.className);
    return true;
  })()`), true)

  // A reload with the marker present must not reopen it.
  await navigateTestPage(socket, `${origin}/test.html`)
  await waitForMount()
  assert.equal(await evaluate(`(async()=>{
    await until(()=>document.querySelectorAll('.bs-card').length===2);
    await wait(600);
    check(marker()==='1','marker survives the reload: '+marker());
    check(!dialog(),'a stored marker keeps the guide closed');
    // The manual entry still works after the first run.
    await openGuide();
    check(dialog().contains(document.activeElement),'manual open moves focus into the dialog');
    return true;
  })()`), true)

  // Escape closes it and returns focus to the trigger.
  assert.equal(await evaluate(`(async()=>{
    escape();
    await until(()=>!dialog());
    await until(()=>document.activeElement===guideTrigger());
    check(document.activeElement===guideTrigger(),'Escape returns focus to the info button: '+document.activeElement?.className);
    return true;
  })()`), true)

  // A click inside the dialog keeps it open; a backdrop click closes it.
  assert.equal(await evaluate(`(async()=>{
    await openGuide();
    document.querySelector('.bs-guide-body').click();
    await wait(120);
    check(!!dialog(),'a click inside the dialog does not dismiss it');
    document.querySelector('.bs-apple-backdrop').click();
    await until(()=>!dialog());
    await until(()=>document.activeElement===guideTrigger());
    check(document.activeElement===guideTrigger(),'backdrop dismiss returns focus to the info button');
    return true;
  })()`), true)

  // Both shelf layouts keep the info button, and it still opens the guide.
  assert.equal(await evaluate(`(async()=>{
    document.querySelector('[aria-label="layoutList"]').click();
    await until(()=>document.querySelector('.bs-shelf').getAttribute('data-layout')==='list'&&document.querySelector('.bs-row'));
    const listButton=guideTrigger();
    check(!!listButton&&listButton.getAttribute('aria-label')==='guideOpen','info button in the list layout');
    check(!listButton.disabled,'the info button is always available');
    await openGuide();
    check(sections().length===6,'list layout opens the same six sections');
    escape();
    await until(()=>!dialog());
    document.querySelector('[aria-label="layoutCover"]').click();
    await until(()=>document.querySelector('.bs-shelf').getAttribute('data-layout')==='grid');
    check(!!guideTrigger(),'info button survives switching back to the cover grid');
    return true;
  })()`), true)

  // 390px: single column, dialog inside the panel, no horizontal scrolling
  // anywhere on the page, header or dialog.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: false })
  const narrow = await evaluate(`(async()=>{
    await wait(160);
    await openGuide();
    await wait(160);
    const node=dialog();
    const rect=node.getBoundingClientRect();
    const body=document.querySelector('.bs-guide-body');
    const header=document.querySelector('.bs-header');
    const trigger=guideTrigger().getBoundingClientRect();
    const lefts=sections().map(section=>Math.round(section.getBoundingClientRect().left));
    return {
      innerWidth, innerHeight,
      documentOverflow: document.documentElement.scrollWidth-innerWidth,
      dialogLeft: rect.left, dialogRight: rect.right, dialogWidth: rect.width, dialogHeight: rect.height,
      dialogOverflow: node.scrollWidth-node.clientWidth,
      bodyOverflow: body.scrollWidth-body.clientWidth,
      bodyOverflowY: getComputedStyle(body).overflowY,
      headerOverflow: header.scrollWidth-header.clientWidth,
      triggerLeft: trigger.left, triggerRight: trigger.right, triggerWidth: trigger.width,
      sectionCount: sections().length,
      sectionLeftMin: Math.min(...lefts), sectionLeftMax: Math.max(...lefts),
      bodyScrolls: body.scrollHeight>body.clientHeight,
    };
  })()`)
  assert.equal(narrow.innerWidth, 390, `narrow viewport applied: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.documentOverflow <= 0, `no page-level horizontal overflow: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.dialogLeft >= 0 && narrow.dialogRight <= 390, `the dialog stays inside the panel: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.dialogOverflow <= 1, `the dialog does not scroll sideways: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.bodyOverflow <= 1, `the guide body does not scroll sideways: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.bodyOverflowY, 'auto', `the guide body is the scroll container: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.headerOverflow <= 1, `the shelf header does not scroll sideways: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.triggerWidth > 0 && narrow.triggerLeft >= 0 && narrow.triggerRight <= 390, `the info button stays reachable: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.sectionCount, 6, `six sections at 390px: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.sectionLeftMin, narrow.sectionLeftMax, `sections stack in one column: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.dialogHeight <= Math.min(narrow.innerHeight, 620) + 1, `the dialog height is bounded: ${JSON.stringify(narrow)}`)
  assert.equal(await evaluate(`(async()=>{escape();await until(()=>!dialog());await until(()=>document.activeElement===guideTrigger());check(document.activeElement===guideTrigger(),'focus returns at 390px');return true})()`), true)
  await send('Emulation.clearDeviceMetricsOverride')

  // Regression: a shelf re-render must not pull focus back out of the dialog.
  // The cover grid re-measures its row width on resize, which is an ordinary
  // state update while the guide is open; the focus effect used to depend on the
  // caller's inline onClose, so it re-ran, re-focused the container and dropped
  // the user from the control they were about to press.
  assert.equal(await evaluate(`(async()=>{
    await openGuide();
    const done=[...dialog().querySelectorAll('button')].find(button=>button.textContent==='guideDone');
    check(!!done,'the guide foot has its primary button');
    done.focus();
    check(document.activeElement===done,'the footer button takes focus: '+document.activeElement?.className);
    // The inline grid template is written by React only, so a changed value
    // proves the panel re-rendered instead of only being re-laid-out by CSS.
    const template=()=>document.querySelector('.bs-grid').style.gridTemplateColumns;
    const before=template();
    document.getElementById('root').style.width='720px';
    await until(()=>template()!==before);
    check(document.activeElement===done,'a shelf re-render keeps focus on the dialog control: '+document.activeElement?.className);
    check(!!dialog()&&dialog().contains(done),'the guide stays open through a re-render');
    escape();
    await until(()=>!dialog());
    await until(()=>document.activeElement===guideTrigger());
    document.getElementById('root').style.width='';
    return true;
  })()`), true)

  // The detail-page illustrations must render on their own (no external font or
  // asset): the plugin page shows these two files verbatim.
  assert.equal(await evaluate(`(async()=>{
    const widths=await Promise.all(['/docs/preview.svg','/docs/preview.zh.svg'].map(src=>new Promise((resolve,reject)=>{
      const image=new Image();
      image.onload=()=>resolve(image.naturalWidth);
      image.onerror=()=>reject(Error('could not render '+src));
      image.src=src;
    })));
    return widths.join(',');
  })()`), '600,600')

  assert.deepEqual(await evaluate('window.errors'), [])
  console.log('guide dialog: first-run once, marker, info button, Escape, focus return, re-render focus, 390px layout')
} finally {
  try { socket?.close() } catch {}
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill('SIGKILL')
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))])
  }
  if (server) await new Promise(resolve => server.close(resolve))
  await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

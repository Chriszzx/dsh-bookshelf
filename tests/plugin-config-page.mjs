// The DSH Plugins-page configuration page for the ui-bookshelf row: the
// `plugins.row.config` keyed slot registration, its summary one-liner, the deep
// local-speech form (both request timeouts, no device field), preset application,
// save/cancel against /bookshelf/api/tts/settings, and the 390px layout.
// Run: node tests/plugin-config-page.mjs (needs Chrome and React UMD fixtures).
//
// Timing convention (shared with the other browser suites, see
// tests/helpers/condition.mjs): never sleep for a state to appear; wait for the
// observable it produces with `until(predicate, {message})`, and use
// `hold(ms, predicate, message)` only to prove "nothing changed" over a bounded
// window. The page installs both through `conditionRuntimeScript()`.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareBrowserEnvironment, browserLaunchArgs, navigateTestPage } from './helpers/browser-env.mjs'
import { conditionRuntimeScript, scaled } from './helpers/condition.mjs'
import * as localForm from '../assets/lib/tts-local-form.mjs'

const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-plugin-config-'))
process.env.DSH_HOME = join(temporary, 'home')
import { applyTestHost as apply } from './helpers/host-context.mjs'
let route, chrome, socket, server, engine
const calls = { puts: 0 }
let engineOrigin = ''

// The local row configuration key: `<package name>#<row id>` as package.json and
// cordis.patch.yml declare them.
const ROW_CONFIG_KEY = 'dsh-bookshelf#ui-bookshelf'

apply(
  {
    effect: fn => fn(),
    webServer: { register(value) { route = value; return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
  },
  {
    tts: {
      platform: 'darwin',
      run: async () => ({ stdout: '' }),
    },
  },
)

// A port nothing listens on: the Host probe fails immediately and the page has
// to report "not connected" without inventing anything.
async function reserveDeadPort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

// A stand-in OpenAI-compatible engine. The Host really probes it over HTTP, so a
// configured address can turn the status line ready without stubbing the Host.
async function startLocalEngine() {
  engine = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ voices: [{ id: 'af_heart' }] }))
  })
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve))
  engineOrigin = `http://127.0.0.1:${engine.address().port}`
}

const page = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}#root{width:100%}</style></head><body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>window.__ModuleLoader__={load(d){window.definition=d}};</script><script src="/client.js"></script>
<script>
window.errors=[];window.addEventListener('error',e=>errors.push(e.message));window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
const originalError=console.error;console.error=(...args)=>{errors.push(args.map(String).join(' '));originalError(...args)};
const t=(key,p)=>key+(p?'('+Object.entries(p).map(([k,v])=>k+'='+v).join(',')+')':'');
const regs=[];
const plugin=definition.factory(id=>{if(id==='react')return React;throw Error(id)});
plugin.apply({effect:fn=>fn(),locale:{register(){return()=>{}},bind(){return t}},slots:{inject(k,fn){fn()},register(o,C){regs.push({o,C});return()=>{}}}});
const rowConfig=regs.find(r=>r.o.name==='plugins.row.config')||null;
window.registration=rowConfig?{name:rowConfig.o.name,key:rowConfig.o.key,locale:rowConfig.o.locale,hasComponent:typeof rowConfig.C==='function'}:null;
const root=ReactDOM.createRoot(document.getElementById('root'));
window.renderPage=()=>ReactDOM.flushSync(()=>root.render(React.createElement(rowConfig.C,{t,view:'page'})));
window.unmount=()=>ReactDOM.flushSync(()=>root.render(null));
window.renderSummary=()=>ReactDOM.flushSync(()=>root.render(React.createElement(rowConfig.C,{t,view:'summary'})));
${conditionRuntimeScript({ budget: scaled(20000) })}
window.check=(condition,message)=>{if(!condition)throw Error(message)};
window.field=(label)=>{const node=document.querySelector('[aria-label="'+label+'"]');check(!!node,'field '+label);return node};
window.button=(text)=>{const node=[...document.querySelectorAll('button')].find(item=>item.textContent===text);check(!!node,'button '+text);return node};
window.setInput=(selector,value)=>{const input=document.querySelector(selector);check(!!input,'input '+selector);const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;setter.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}))};
window.choose=(label,value)=>{const select=document.querySelector('select[aria-label="'+label+'"]');check(!!select,'select '+label);const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;setter.call(select,value);select.dispatchEvent(new Event('change',{bubbles:true}))};
window.summary=()=>document.querySelector('.bs-cfg-summary');
window.pageValues=()=>({
  preset:field('ttsLocalPreset').value,
  baseUrl:field('ttsLocalBaseUrl').value,
  model:field('ttsLocalModel').value,
  voice:field('ttsLocalVoice').value,
  format:field('ttsLocalFormat').value,
  language:field('ttsLocalLanguage').value,
  refAudio:document.querySelector('input[aria-label="ttsLocalRefAudio"]')?field('ttsLocalRefAudio').value:'',
  refText:document.querySelector('input[aria-label="ttsLocalRefText"]')?field('ttsLocalRefText').value:'',
  timeoutMs:Number(field('ttsLocalTimeout').value),
  firstRequestTimeoutMs:Number(field('ttsLocalFirstRequestTimeout').value),
});
check(!!rowConfig,'plugins.row.config registration');
renderPage();
</script></body></html>`

try {
  const { fixtures, chromePath } = await prepareBrowserEnvironment(temporary)
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://test').pathname
      if (path === '/bookshelf/api/tts/settings' && req.method === 'PUT') calls.puts += 1
      if (path === '/test.html') { res.setHeader('content-type', 'text/html'); res.end(page); return }
      const files = {
        '/react.js': join(fixtures, 'node_modules/react/umd/react.development.js'),
        '/react-dom.js': join(fixtures, 'node_modules/react-dom/umd/react-dom.development.js'),
        '/client.js': join(pluginDir, 'client.js'),
      }
      if (files[path]) { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(files[path])); return }
      await route.handler(req, res)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const api = `${origin}/bookshelf/api`
  const deadUrl = `http://127.0.0.1:${await reserveDeadPort()}/v1`

  // Seed a configured-but-unreachable Kokoro engine so the page has stored
  // values to load, a status line to report and the "not connected" copy.
  const seeded = await fetch(`${api}/tts/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      settings: {
        local: {
          preset: 'kokoro-fastapi',
          baseUrl: deadUrl,
          model: 'kokoro',
          voice: 'af_heart',
          format: 'wav',
          timeoutMs: 60000,
          firstRequestTimeoutMs: 120000,
        },
      },
    }),
  })
  assert.equal(seeded.status, 200)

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
  const waitForBoot = async () => {
    const startup = Date.now()
    while (true) {
      try {
        const raw = await evaluate('JSON.stringify({ booted: Boolean(window.registration && document.querySelector(".bs-cfg")), errors: window.errors })')
        assert.equal(typeof raw, 'string', `boot probe returned ${String(raw)}`)
        const state = JSON.parse(raw)
        const bootErrors = Array.isArray(state.errors) ? state.errors : []
        if (bootErrors.length > 0) throw Error(bootErrors.join(' | '))
        if (state.booted) return
      } catch (error) {
        if (!error.message.includes('Execution context was destroyed')) throw error
      }
      assert.ok(Date.now() - startup < 10000, 'test page initialized')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  await waitForBoot()

  // The captured registration is the contract: exact slot name, the
  // `<package name>#<row id>` key and the bookshelf locale namespace. The stub
  // deliberately registers into slot names it does not know, which is the older
  // DSH shape this registration must survive.
  assert.deepEqual(await evaluate('window.registration'), {
    name: 'plugins.row.config',
    key: ROW_CONFIG_KEY,
    locale: 'bookshelf',
    hasComponent: true,
  })

  // Page view: the deep form loads the stored settings and renders every field
  // the compact shelf dialog omits, plus the status line, cold-start note and the
  // read-only example command for the stored preset.
  assert.equal(await evaluate(`(async()=>{
    await until(()=>document.querySelector('.bs-cfg .bs-tts-field'));
    check(!!field('ttsLocalPreset'),'preset select');
    check(!!field('ttsLocalBaseUrl'),'endpoint field');
    check(!!field('ttsLocalModel'),'model field');
    check(!!field('ttsLocalVoice'),'voice field');
    check(!!field('ttsLocalFormat'),'format field');
    check(!!field('ttsLocalLanguage'),'language field');
    check(!document.querySelector('input[aria-label="ttsLocalRefAudio"]'),'kokoro cannot clone, so its reference pair stays hidden');
    const status=document.querySelector('.bs-cfg .bs-local-status');
    check(!!status,'status line');
    check(status.getAttribute('data-kind')==='unreachable','dead engine is not connected: '+status.getAttribute('data-kind'));
    check(status.textContent.includes('localStatusUnreachable'),'shared unreachable copy');
    check(status.textContent.includes('localColdStartHint'),'cold-start note');
    check(document.querySelector('.bs-cfg').textContent.includes('localSectionHint'),'section hint');
    check(document.querySelector('.bs-cfg').textContent.includes('localConfigTitle'),'page heading');
    // The deep-only fields the shelf dialog omits, bound to the stored values.
    check(field('ttsLocalTimeout').value==='60000','stored request timeout: '+field('ttsLocalTimeout').value);
    check(field('ttsLocalFirstRequestTimeout').value==='120000','stored first-request timeout: '+field('ttsLocalFirstRequestTimeout').value);
    check(document.querySelector('.bs-cfg').textContent.includes('localTimeoutHint'),'timeout hint');
    // The removed device placeholder must not come back.
    check(!document.querySelector('input[aria-label="ttsLocalDevice"],select[aria-label="ttsLocalDevice"]'),'device field is gone');
    check(![...document.querySelectorAll('.bs-cfg option')].some(option=>option.value==='cpu'||option.value==='gpu'),'CPU/GPU options are gone');
    // A display-only command block for the stored preset, never an input.
    const command=document.querySelector('pre[aria-label="ttsLocalStartCommand"]');
    check(!!command,'example start command block');
    check(command.tagName==='PRE','the command is a read-only pre block');
    check(command.textContent.includes('kokoro-fastapi-cpu'),'kokoro start command: '+command.textContent);
    check(!!button('localCopyCommand'),'copy command button');
    check(document.querySelector('.bs-cfg').textContent.includes('localStartCommandHint'),'command caption');
    // Keyboard reachability of the controls.
    field('ttsLocalTimeout').focus();
    check(document.activeElement===field('ttsLocalTimeout'),'timeout input is focusable');
    button('localSave').focus();
    check(document.activeElement===button('localSave'),'save button is focusable');
    return true;
  })()`), true)

  // A preset only fills empty fields; the clone pair follows the draft preset and
  // the command block switches with it.
  assert.equal(await evaluate(`(async()=>{
    setInput('input[aria-label="ttsLocalBaseUrl"]','${deadUrl}');
    setInput('input[aria-label="ttsLocalModel"]','');
    setInput('input[aria-label="ttsLocalVoice"]','');
    choose('ttsLocalPreset','vllm-omni-qwen3');
    // A preset only fills empty fields, so the filled model proves the two
    // cleared inputs reached the form model before the preset was applied.
    await until(()=>document.querySelector('input[aria-label="ttsLocalRefAudio"]')
      &&field('ttsLocalModel').value==='Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      {message:'the preset fills the cleared model and shows the reference pair'});
    check(field('ttsLocalBaseUrl').value==='${deadUrl}','a preset must not overwrite a typed address: '+field('ttsLocalBaseUrl').value);
    check(field('ttsLocalModel').value==='Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice','model filled from the preset: '+field('ttsLocalModel').value);
    check(field('ttsLocalVoice').value==='vivian','voice filled from the preset: '+field('ttsLocalVoice').value);
    check(!!field('ttsLocalRefText'),'reference text for a cloning preset');
    check(document.querySelector('.bs-cfg').textContent.includes('localRefAudioHint'),'the reference path is labelled as the engine machine path');
    check(document.querySelector('.bs-cfg').textContent.includes('localPresetApplied'),'preset application is reported');
    const command=document.querySelector('pre[aria-label="ttsLocalStartCommand"]');
    check(!!command&&command.textContent.includes('vllm serve'),'qwen start command: '+(command?command.textContent:'none'));
    choose('ttsLocalPreset','custom');
    await until(()=>!document.querySelector('pre[aria-label="ttsLocalStartCommand"]'));
    return true;
  })()`), true)

  // Save: one PUT, the shared toLocalPatch() shape, both timeouts included and
  // the removed legacy keys gone.
  const putsBeforeSave = calls.puts
  const expected = await evaluate(`(async()=>{
    setInput('input[aria-label="ttsLocalBaseUrl"]','${deadUrl}');
    setInput('input[aria-label="ttsLocalModel"]','kokoro');
    setInput('input[aria-label="ttsLocalVoice"]','af_heart');
    setInput('input[aria-label="ttsLocalLanguage"]','zh-CN');
    setInput('input[aria-label="ttsLocalTimeout"]','90000');
    setInput('input[aria-label="ttsLocalFirstRequestTimeout"]','150000');
    // The save reads the form model, so snapshot only once the form reports all
    // six typed values: a future async commit fails here instead of saving a
    // stale draft silently.
    const values=await until(()=>{
      const current=pageValues();
      const committed=current.baseUrl==='${deadUrl}'&&current.model==='kokoro'&&current.voice==='af_heart'
        &&current.language==='zh-CN'&&current.timeoutMs===90000&&current.firstRequestTimeoutMs===150000;
      return committed?current:false;
    },{message:'the form reports every edited value before saving'});
    button('localSave').click();
    await until(()=>document.querySelector('.bs-cfg').textContent.includes('localSaved'));
    return values;
  })()`)
  assert.equal(calls.puts - putsBeforeSave, 1, 'save issues exactly one PUT')
  const saved = (await (await fetch(`${api}/tts/settings`)).json()).settings.local
  assert.deepEqual(saved, localForm.toLocalPatch(expected), 'save writes exactly the toLocalPatch shape')
  assert.equal(Object.hasOwn(saved, 'endpoint'), false, 'the legacy endpoint key is gone')
  assert.equal(Object.hasOwn(saved, 'device'), false, 'the removed device key is gone')
  assert.equal(saved.timeoutMs, 90000, 'the deep request timeout is stored')
  assert.equal(saved.firstRequestTimeoutMs, 150000, 'the deep first-request timeout is stored')

  // A half-empty form is rejected by the shared validateLocalForm() before any
  // request: the error copy comes from LOCAL_ERROR_KEYS with the field label.
  const putsBeforeInvalid = calls.puts
  assert.equal(await evaluate(`(async()=>{
    setInput('input[aria-label="ttsLocalModel"]','');
    button('localSave').click();
    const text=await until(()=>{const node=document.querySelector('.bs-cfg-error');return node?node.textContent:false},
      {message:'the empty model is rejected with the shared validation copy'});
    check(text.includes('localErrorModelRequired'),'localised validation error: '+text);
    check(text.includes('localModel'),'the error names the field: '+text);
    return true;
  })()`), true)
  assert.equal(calls.puts, putsBeforeInvalid, 'an invalid form never reaches the PUT')

  // Cancel is a local reset: edits after a save are dropped, the stored values
  // come back and no second PUT is issued.
  const putsBeforeCancel = calls.puts
  assert.equal(await evaluate(`(async()=>{
    setInput('input[aria-label="ttsLocalBaseUrl"]','http://127.0.0.1:1/v1');
    setInput('input[aria-label="ttsLocalTimeout"]','60000');
    button('localCancel').click();
    // Cancel is a repaint from the stored form: wait for the stored values to be
    // back instead of sleeping past the render.
    await until(()=>field('ttsLocalBaseUrl').value==='${deadUrl}'&&field('ttsLocalTimeout').value==='90000',
      {message:'cancel restores the stored address and timeout'});
    check(field('ttsLocalBaseUrl').value==='${deadUrl}','cancel restores the stored address: '+field('ttsLocalBaseUrl').value);
    check(field('ttsLocalTimeout').value==='90000','cancel restores the stored timeout: '+field('ttsLocalTimeout').value);
    check(field('ttsLocalModel').value==='kokoro','cancel restores the stored model: '+field('ttsLocalModel').value);
    check(!document.querySelector('.bs-cfg-error'),'cancel clears the validation error');
    return true;
  })()`), true)
  assert.equal(calls.puts, putsBeforeCancel, 'cancel never writes')

  // Summary view: one line that follows the status line. The stored custom
  // endpoint is unreachable; pointing it at a running engine makes it ready.
  assert.equal(await evaluate(`(async()=>{
    unmount();
    renderSummary();
    await until(()=>summary()&&summary().getAttribute('data-kind')!=='checking');
    const text=summary().textContent;
    check(summary().getAttribute('data-kind')==='unreachable','summary follows the unreachable status: '+summary().getAttribute('data-kind'));
    check(text.includes('localStatusUnreachable'),'summary carries the status label: '+text);
    check(text.includes('localPresetCustom'),'summary names the preset: '+text);
    check(text.includes('af_heart'),'summary names the voice: '+text);
    check(!document.querySelector('.bs-cfg'),'the summary renders no page form');
    return true;
  })()`), true)
  await startLocalEngine()
  const engineUrl = `${engineOrigin}/v1`
  const repointed = await fetch(`${api}/tts/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings: { local: { preset: 'kokoro-fastapi', baseUrl: engineUrl } } }),
  })
  assert.equal(repointed.status, 200, 'the saved engine address is accepted')
  assert.equal((await (await fetch(`${api}/tts/settings`)).json()).settings.local.baseUrl, engineUrl)
  assert.equal(await evaluate(`(async()=>{
    unmount();
    renderSummary();
    await until(()=>summary()&&summary().getAttribute('data-kind')==='ready');
    const text=summary().textContent;
    check(text.includes('localStatusReady'),'summary follows the ready status: '+text);
    check(text.includes('localPresetKokoro'),'summary names the preset: '+text);
    return true;
  })()`), true)

  // 390px: one column, the deep page and its command block fit inside the
  // viewport without horizontal scrolling.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: false })
  const narrow = await evaluate(`(async()=>{
    unmount();
    renderPage();
    await until(()=>document.querySelector('.bs-cfg .bs-tts-field'));
    choose('ttsLocalPreset','kokoro-fastapi');
    await until(()=>document.querySelector('pre[aria-label="ttsLocalStartCommand"]'));
    // The preset switch repaints in one React commit; hold the narrow-layout
    // invariant for a bounded window so a late reflow cannot slip past the
    // snapshot below, instead of sleeping blindly.
    await hold(180,()=>{
      const current=document.querySelector('.bs-cfg');
      return !!current&&current.scrollWidth<=current.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth;
    },'the 390px form must keep fitting the viewport');
    const container=document.querySelector('.bs-cfg');
    const command=document.querySelector('pre[aria-label="ttsLocalStartCommand"]');
    const base=field('ttsLocalBaseUrl').getBoundingClientRect();
    const model=field('ttsLocalModel').getBoundingClientRect();
    const timeout=field('ttsLocalTimeout').getBoundingClientRect();
    const firstTimeout=field('ttsLocalFirstRequestTimeout').getBoundingClientRect();
    const save=button('localSave').getBoundingClientRect();
    const copy=button('localCopyCommand').getBoundingClientRect();
    const widths=[...container.querySelectorAll('input,select')].map(node=>node.getBoundingClientRect());
    return {
      innerWidth,
      documentOverflow: document.documentElement.scrollWidth-innerWidth,
      containerOverflow: container.scrollWidth-container.clientWidth,
      commandOverflow: command.scrollWidth-command.clientWidth,
      baseLeft: Math.round(base.left), baseRight: Math.round(base.right),
      modelLeft: Math.round(model.left), modelRight: Math.round(model.right),
      timeoutLeft: Math.round(timeout.left), timeoutRight: Math.round(timeout.right),
      firstTimeoutLeft: Math.round(firstTimeout.left), firstTimeoutRight: Math.round(firstTimeout.right),
      saveRight: Math.round(save.right), saveLeft: Math.round(save.left),
      copyLeft: Math.round(copy.left), copyRight: Math.round(copy.right),
      widestRight: Math.round(Math.max(...widths.map(rect=>rect.right))),
      commandText: command.textContent,
      saveText: button('localSave').textContent,
    };
  })()`)
  assert.equal(narrow.innerWidth, 390, `narrow viewport applied: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.documentOverflow <= 0, `no page-level horizontal overflow: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.containerOverflow <= 1, `the page does not scroll sideways: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.commandOverflow <= 1, `the command block wraps instead of overflowing: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.baseLeft, narrow.modelLeft, `fields stack in one column: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.timeoutLeft, narrow.firstTimeoutLeft, `the timeout pair stacks in one column: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.baseRight <= 390 && narrow.modelRight <= 390 && narrow.timeoutRight <= 390 && narrow.firstTimeoutRight <= 390,
    `every field stays inside 390px: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.widestRight <= 390, `no input or select overflows: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.saveLeft >= 0 && narrow.saveRight <= 390, `save stays reachable: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.copyLeft >= 0 && narrow.copyRight <= 390, `copy command stays reachable: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.commandText.includes('kokoro-fastapi-cpu'), `the command block is present at 390px: ${JSON.stringify(narrow)}`)
  await send('Emulation.clearDeviceMetricsOverride')

  // The copy control reports either outcome instead of throwing; the block text
  // itself never leaves the page.
  assert.equal(await evaluate(`(async()=>{
    button('localCopyCommand').click();
    await until(()=>document.querySelector('.bs-cfg').textContent.includes('localCopied')||document.querySelector('.bs-cfg').textContent.includes('localCopyFailed'));
    return true;
  })()`), true)

  assert.deepEqual(await evaluate('window.errors'), [])
  console.log('plugin config page: row.config registration, summary status, deep form, preset fill, save/cancel, 390px')
} finally {
  try { socket?.close() } catch {}
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill('SIGKILL')
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))])
  }
  if (server) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)) }
  if (engine) { engine.closeAllConnections?.(); await new Promise(resolve => engine.close(resolve)) }
  await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

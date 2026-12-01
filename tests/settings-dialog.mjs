// The shelf settings window: tabs for reading, read-aloud and other options.
// Verifies that read-aloud is configurable without opening a book, and that the
// existing reading settings still persist from the new dialog.
// Run: node tests/settings-dialog.mjs (needs Chrome and React UMD fixtures).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareBrowserEnvironment, browserLaunchArgs, navigateTestPage } from './helpers/browser-env.mjs'
import * as localForm from '../assets/lib/tts-local-form.mjs'

const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-settings-dialog-'))
process.env.DSH_HOME = join(temporary, 'home')
import { applyTestHost as apply } from './helpers/host-context.mjs'
let route, chrome, socket, server, engine
const calls = { settings: 0, ttsSettings: 0, cacheClear: 0, synthesize: [] }
let hangSynthesize = false
let failLocalVoices = false
let captureSynthesize = false
let engineOrigin = ''

// A stand-in local OpenAI-compatible engine. The Host really talks to it over
// HTTP (probe, voice list, synthesis), so the suite exercises the same request
// shapes a user's engine sees instead of stubbing the Host routes.
function silentWav(bytes = 320) {
  const buffer = Buffer.alloc(44 + bytes)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + bytes, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(24000, 24)
  buffer.writeUInt32LE(48000, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(bytes, 40)
  return buffer
}

let engineVoices = 0

async function startLocalEngine() {
  engine = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://engine').pathname
    if (path.endsWith('/audio/voices')) {
      engineVoices += 1
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ voices: [{ id: 'af_heart' }, { id: 'af_bella' }] }))
      return
    }
    if (path.endsWith('/audio/speech')) {
      for await (const chunk of req) { void chunk }
      res.setHeader('content-type', 'audio/wav')
      res.end(silentWav())
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve))
  engineOrigin = `http://127.0.0.1:${engine.address().port}`
}

// A port nothing listens on: the Host's probe then fails fast and the status
// line has to report "not connected" without inventing anything.
async function reserveDeadPort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

function makeRun() {
  return async (command, args) => {
    if (args[0] === '-v' && args[1] === '?') {
      return { stdout: 'Tingting (中文（中国大陆）)     zh_CN    # 你好！我叫婷婷。\nMeijia (中文（台湾）)  zh_TW  # 你好，我叫美佳。\n' }
    }
    const out = args[args.indexOf('-o') + 1]
    if (typeof out === 'string' && out.endsWith('.wav')) {
      await (await import('node:fs/promises')).writeFile(out, Buffer.from('RIFFmockwav'))
    }
    return { stdout: '' }
  }
}

apply(
  {
    effect: fn => fn(),
    webServer: { register(value) { route = value; return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
  },
  { tts: { platform: 'darwin', run: makeRun() } },
)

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
window.dialog=()=>document.querySelector('.bs-settings-dialog');
window.tab=(label)=>[...document.querySelectorAll('.bs-settings-tab')].find(node=>node.textContent===label);
window.choose=(label,value)=>{const select=document.querySelector('select[aria-label="'+label+'"]');check(!!select,'select '+label);const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;setter.call(select,value);select.dispatchEvent(new Event('change',{bubbles:true}))};
window.setInput=(selector,value)=>{const input=document.querySelector(selector);check(!!input,'input '+selector);const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;setter.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}))};
window.openSettings=async()=>{document.querySelector('[aria-label="shelfSettings"]').click();await until(()=>dialog())};
window.closeSettings=async()=>{document.querySelector('.bs-settings-dialog [aria-label="dismiss"]').click();await until(()=>!dialog())};
mount();
</script></body></html>`

try {
  const { fixtures, chromePath } = await prepareBrowserEnvironment(temporary)
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://test').pathname
      if (path === '/bookshelf/api/settings' && req.method === 'PUT') calls.settings += 1
      if (path === '/bookshelf/api/tts/settings' && req.method === 'PUT') calls.ttsSettings += 1
      if (path === '/bookshelf/api/tts/cache' && req.method === 'DELETE') calls.cacheClear += 1
      if (hangSynthesize && path === '/bookshelf/api/tts/synthesize') return
      if (failLocalVoices && path === '/bookshelf/api/tts/voices') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'voice list down' }))
        return
      }
      // Replay-free interception: the test button's request body is what matters
      // here, so read it once and answer with a canned audio URL.
      if (captureSynthesize && path === '/bookshelf/api/tts/synthesize' && req.method === 'POST') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        calls.synthesize.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        if (captureSynthesize === 'fail') {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'engine exploded' }))
          return
        }
        // Slow enough for the suite to observe the pending state.
        await new Promise(resolve => setTimeout(resolve, 400))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ url: `/bookshelf/api/tts/audio/${'0'.repeat(64)}.wav`, mime: 'audio/wav', cached: false }))
        return
      }
      const files = {
        '/react.js': join(fixtures, 'node_modules/react/umd/react.development.js'),
        '/react-dom.js': join(fixtures, 'node_modules/react-dom/umd/react-dom.development.js'),
        '/client.js': join(pluginDir, 'client.js'),
      }
      if (path === '/test.html') { res.setHeader('content-type', 'text/html'); res.end(page); return }
      if (files[path]) { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(files[path])); return }
      await route.handler(req, res)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const api = `${origin}/bookshelf/api`
  await fetch(`${api}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fontFamily: 'serif', fontSize: 15, pageMode: 'paged' }),
  })
  // One synthesised sentence so the cache panel has something to clear.
  const seededAudio = await fetch(`${api}/tts/synthesize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'macos', voice: 'Tingting', text: '缓存测试。', speed: 1 }),
  })
  assert.equal(seededAudio.status, 200)

  chrome = spawn(chromePath, [
    ...browserLaunchArgs(), '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    `--user-data-dir=${join(temporary, 'chrome')}`, '--remote-debugging-port=0',
    '--window-size=1400,1000', 'about:blank',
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

  // The settings window opens with three tabs and starts on reading.
  assert.equal(await evaluate(`(async()=>{
    await openSettings();
    const tabs=[...document.querySelectorAll('.bs-settings-tab')].map(node=>node.textContent);
    check(tabs.join(',')==='settingsTabReading,settingsTabSpeech,settingsTabOther','tabs: '+tabs.join(','));
    check(tab('settingsTabReading').getAttribute('aria-selected')==='true','reading tab selected');
    check(!!document.querySelector('select[aria-label="fontFamily"]'),'reading controls are present');
    return true;
  })()`), true)

  // Reading settings still persist from the dialog.
  await evaluate(`(async()=>{choose('fontFamily','preset:mono');await wait(600)})()`)
  assert.ok(calls.settings > 0, 'font choice must save')
  const savedDefaults = await (await fetch(`${api}/settings`)).json()
  assert.equal(savedDefaults.settings.fontFamily, 'mono')

  // Read-aloud is configurable here without opening a book.
  assert.equal(await evaluate(`(async()=>{
    tab('settingsTabSpeech').click();
    await until(()=>document.querySelector('.bs-tts-settings') || document.querySelector('.bs-settings-body .bs-tts-field'));
    await until(()=>[...document.querySelectorAll('.bs-settings-body select')].some(node=>[...node.options].some(option=>option.value==='deepseek')));
    const providers=[...document.querySelectorAll('.bs-settings-body select')][0];
    check(providers.value==='macos','default provider is the local voice: '+providers.value);
    const openaiOption=[...providers.options].find(option=>option.value==='openai');
    check(!!openaiOption,'openai option available');
    check(!openaiOption.disabled,'openai option must stay selectable before it is configured');
    const unavailable=[...providers.options].filter(option=>option.disabled).map(option=>option.value);
    check(unavailable.join(',')==='windows','only the foreign-OS engine is disabled: '+unavailable.join(','));
    check([...providers.options].filter(option=>!option.disabled).length>=5,'cloud and local providers stay selectable');
    const ids=[...providers.options].map(option=>option.value);
    for(const expected of ['macos','windows','edge','deepseek','openai','local']){
      check(ids.includes(expected),'provider '+expected+' listed: '+ids.join(','));
    }
    check(!!document.querySelector('.bs-settings-cache'),'cache row is shown');
    const voiceSelect=document.querySelector('select[aria-label="ttsVoice"]');
    check(!!voiceSelect,'voice select is present');
    check(voiceSelect.options[0].value===''&&voiceSelect.options[0].textContent==='ttsVoiceAuto','automatic voice is the first option: '+[...voiceSelect.options].map(o=>o.value).join(','));
    check(voiceSelect.value==='','automatic language selection is the default');
    check(voiceSelect.options.length===3,'two host voices plus automatic: '+voiceSelect.options.length);
    const languageFilter=document.querySelector('select[aria-label="ttsLanguage"]');
    check(!!languageFilter,'language filter for multi-locale voices');
    // Choosing a concrete voice pins it (and must not snap back to automatic).
    const voiceSetter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;
    const manual=voiceSelect.options[1].value;
    voiceSetter.call(voiceSelect,manual);voiceSelect.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(400);
    check(voiceSelect.value===manual,'manual voice sticks: '+voiceSelect.value);
    return true;
  })()`), true)

  // A local engine address that nothing listens on: the status line has to say
  // "not connected" without inventing anything.
  const deadPort = await reserveDeadPort()
  const deadUrl = `http://127.0.0.1:${deadPort}/v1`

  // The Windows engine is advertised but not selectable on macOS; Edge and the
  // local engine are, and the local section renders the shared form.
  assert.equal(await evaluate(`(async()=>{
    const providerSelect=[...document.querySelectorAll('.bs-settings-body select')][0];
    const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;
    const chooseProvider=(value)=>{setter.call(providerSelect,value);providerSelect.dispatchEvent(new Event('change',{bubbles:true}))};
    const windowsOption=[...providerSelect.options].find(option=>option.value==='windows');
    check(windowsOption.disabled,'windows provider is disabled on macOS');
    chooseProvider('edge');
    await until(()=>[...document.querySelectorAll('.bs-settings-body select')].some(node=>node.getAttribute('aria-label')==='ttsVoice'));
    const edgeVoices=[...document.querySelectorAll('.bs-settings-body select')].find(node=>node.getAttribute('aria-label')==='ttsVoice');
    check(edgeVoices.options.length>5,'edge voices listed: '+edgeVoices.options.length);
    chooseProvider('local');
    await until(()=>document.querySelector('.bs-settings-body select[aria-label="ttsLocalPreset"]'));
    const status=document.querySelector('.bs-settings-body .bs-local-status');
    check(!!status,'local status line');
    check(status.getAttribute('data-kind')==='unconfigured','empty local settings are unconfigured: '+status.getAttribute('data-kind'));
    check(status.textContent.includes('localStatusUnconfigured'),'unconfigured copy');
    check(status.textContent.includes('localColdStartHint'),'cold-start hint');
    check(!document.querySelector('input[aria-label="ttsLocalDevice"],select[aria-label="ttsLocalDevice"]'),'device field is gone');
    check(![...document.querySelectorAll('.bs-settings-body option')].some(option=>option.value==='cpu'||option.value==='gpu'),'CPU/GPU options are gone');
    check(!!document.querySelector('input[aria-label="ttsLocalBaseUrl"]'),'endpoint field');
    check(!!document.querySelector('input[aria-label="ttsLocalRefAudio"]'),'the custom preset exposes the clone pair');
    return true;
  })()`), true)

  // A preset fills only empty fields: the typed address survives, and the
  // clone-only pair follows the selected preset.
  assert.equal(await evaluate(`(async()=>{
    setInput('input[aria-label="ttsLocalBaseUrl"]','${deadUrl}');
    await wait(120);
    choose('ttsLocalPreset','kokoro-fastapi');
    await wait(180);
    const address=document.querySelector('input[aria-label="ttsLocalBaseUrl"]').value;
    check(address==='${deadUrl}','preset must not overwrite a typed address: '+address);
    check(document.querySelector('input[aria-label="ttsLocalModel"]').value==='kokoro','model comes from the preset');
    check(document.querySelector('input[aria-label="ttsLocalVoice"]').value==='af_heart','voice comes from the preset');
    check(document.querySelector('select[aria-label="ttsLocalFormat"]').value==='wav','format comes from the preset');
    check(document.body.textContent.includes('localPresetApplied'),'preset application is reported');
    check(!document.querySelector('input[aria-label="ttsLocalRefAudio"]'),'clone fields are hidden for kokoro (it cannot clone)');
    choose('ttsLocalPreset','vllm-omni-qwen3');
    await until(()=>document.querySelector('input[aria-label="ttsLocalRefAudio"]'));
    check(!!document.querySelector('input[aria-label="ttsLocalRefText"]'),'reference text for a cloning preset');
    check(document.body.textContent.includes('localRefAudioHint'),'reference path is labelled as an engine-machine path');
    choose('ttsLocalPreset','kokoro-fastapi');
    await until(()=>!document.querySelector('input[aria-label="ttsLocalRefAudio"]'));
    return true;
  })()`), true)

  // Saving PUTs the shared toLocalPatch() shape, then probes the saved address.
  assert.equal(await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-foot button')].find(node=>node.textContent==='settingsSaveSpeech').click();
    await until(()=>{const node=document.querySelector('.bs-local-status');return node&&node.getAttribute('data-kind')==='unreachable'});
    check(document.body.textContent.includes('settingsSaved'),'save notice');
    return true;
  })()`), true)
  const savedDead = (await (await fetch(`${api}/tts/settings`)).json()).settings.local
  assert.deepEqual(savedDead, localForm.toLocalPatch({
    preset: 'kokoro-fastapi', baseUrl: deadUrl, model: 'kokoro', voice: 'af_heart', format: 'wav',
  }), 'save writes exactly the toLocalPatch shape')
  assert.equal(Object.hasOwn(savedDead, 'endpoint'), false, 'the legacy endpoint key is gone')
  assert.equal(Object.hasOwn(savedDead, 'device'), false, 'the removed device key is gone')

  // Start a stand-in engine: saving probes it and the status line turns ready.
  await startLocalEngine()
  const engineUrl = `${engineOrigin}/v1`
  assert.equal(await evaluate(`(async()=>{
    setInput('input[aria-label="ttsLocalBaseUrl"]','${engineUrl}');
    await wait(150);
    [...document.querySelectorAll('.bs-settings-foot button')].find(node=>node.textContent==='settingsSaveSpeech').click();
    await until(()=>{const node=document.querySelector('.bs-local-status');return node&&node.getAttribute('data-kind')==='ready'});
    check(document.querySelector('.bs-local-status').textContent.includes('localStatusReady'),'ready copy');
    return true;
  })()`), true)
  const savedReady = (await (await fetch(`${api}/tts/settings`)).json()).settings.local
  assert.deepEqual(savedReady, localForm.toLocalPatch({
    preset: 'kokoro-fastapi', baseUrl: engineUrl, model: 'kokoro', voice: 'af_heart', format: 'wav',
  }), 'the saved local segment round-trips the shared patch')

  // The voice list can only be read through the saved settings, so the refresh
  // button is disabled while the endpoint field holds unsaved edits.
  assert.equal(await evaluate(`(async()=>{
    const button=()=>[...document.querySelectorAll('.bs-settings-body button')].find(node=>node.textContent==='localRefreshVoices');
    check(!!button(),'refresh voices button exists');
    check(!button().disabled,'refresh is enabled while the endpoint matches the saved settings');
    setInput('input[aria-label="ttsLocalBaseUrl"]','${engineOrigin}/v2');
    await until(()=>button() && button().disabled);
    setInput('input[aria-label="ttsLocalBaseUrl"]','${engineUrl}');
    await until(()=>button() && !button().disabled);
    return true;
  })()`), true)

  // The voice list is read through the Host from the engine's own endpoint.
  const voicesBefore = engineVoices
  assert.equal(await evaluate(`(async()=>{
    const refresh=[...document.querySelectorAll('.bs-settings-body button')].find(node=>node.textContent==='localRefreshVoices');
    check(!!refresh,'refresh voices button for a preset with a voice list');
    refresh.click();
    await until(()=>document.querySelector('select[aria-label="ttsLocalVoiceList"]'));
    const ids=[...document.querySelector('select[aria-label="ttsLocalVoiceList"]').options].map(option=>option.value);
    check(ids.includes('af_bella'),'engine voice ids listed: '+ids.join(','));
    return true;
  })()`), true)
  assert.ok(engineVoices > voicesBefore, 'refresh voices reaches the engine endpoint')

  // A failed list falls back to the free-text voice without blocking anything.
  failLocalVoices = true
  assert.equal(await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-body button')].find(node=>node.textContent==='localRefreshVoices').click();
    await until(()=>[...document.querySelectorAll('.bs-local-voice-hint')].some(node=>node.textContent.includes('localVoicesFailed')));
    check(!document.querySelector('select[aria-label="ttsLocalVoiceList"]'),'the failed list falls back to free text');
    check(!!document.querySelector('input[aria-label="ttsLocalVoice"]'),'the voice field stays editable');
    return true;
  })()`), true)
  failLocalVoices = false

  // The test button synthesizes through the Host; a success makes the status
  // line record the last successful request.
  assert.equal(await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-foot button')].find(node=>node.textContent==='ttsTest').click();
    await until(()=>{const node=document.querySelector('.bs-settings-notice');return node&&node.textContent.includes('ttsTestOk')});
    await until(()=>document.querySelector('.bs-local-status').textContent.includes('localStatusLastSuccess'));
    return true;
  })()`), true)

  // A captured synthesis: the local test opts out of the cache, shows the
  // cold-start hint while pending and is never retried.
  captureSynthesize = true
  assert.equal(await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-foot button')].find(node=>node.textContent==='ttsTest').click();
    await until(()=>document.querySelector('.bs-settings-testing'));
    check(document.querySelector('.bs-settings-testing').textContent.includes('localColdStartHint'),'cold-start hint while pending');
    await until(()=>{const node=document.querySelector('.bs-settings-notice');return node&&node.textContent.includes('ttsTestOk')});
    return true;
  })()`), true)
  captureSynthesize = false
  assert.equal(calls.synthesize.length, 1, 'the local test is not retried')
  assert.equal(calls.synthesize[0].provider, 'local')
  assert.equal(calls.synthesize[0].cache, false, 'the local test opts out of the cache')

  // A refused request maps through describeLocalFailure() to the shared copy.
  captureSynthesize = 'fail'
  assert.equal(await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-foot button')].find(node=>node.textContent==='ttsTest').click();
    await until(()=>{const node=document.querySelector('.bs-rename-error');return node&&node.textContent.includes('localErrorRequestFailed')});
    return true;
  })()`), true)
  captureSynthesize = false

  // Choosing another provider shows its fields; saving persists.
  assert.equal(await evaluate(`(async()=>{
    const providerSelect=[...document.querySelectorAll('.bs-settings-body select')][0];
    const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;
    setter.call(providerSelect,'openai');providerSelect.dispatchEvent(new Event('change',{bubbles:true}));
    await until(()=>[...document.querySelectorAll('.bs-settings-body input[type="url"]')].length>0);
    // Quick setup fills the base URL and model for a known service.
    const preset=document.querySelector('.bs-settings-body select[aria-label="ttsPreset"]')||[...document.querySelectorAll('.bs-settings-body select')].find(node=>[...node.options].some(option=>option.value==='siliconflow'));
    check(!!preset,'quick setup select');
    const presetSetter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;
    presetSetter.call(preset,'siliconflow');preset.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(150);
    const urlValue=document.querySelector('.bs-settings-body input[type="url"]').value;
    check(urlValue==='https://api.siliconflow.cn/v1','preset filled base url: '+urlValue);
    const urlInput=document.querySelector('.bs-settings-body input[type="url"]');
    const inputSetter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
    inputSetter.call(urlInput,'https://api.siliconflow.cn/v1');urlInput.dispatchEvent(new Event('input',{bubbles:true}));
    [...document.querySelectorAll('.bs-settings-footer button, .bs-settings-foot button')].find(node=>node.textContent==='settingsSaveSpeech').click();
    await until(()=>document.querySelector('.bs-settings-notice'));
    return true;
  })()`), true)
  assert.ok(calls.ttsSettings > 0, 'read-aloud settings must save')
  const ttsSettings = await (await fetch(`${api}/tts/settings`)).json()
  assert.equal(ttsSettings.settings.provider, 'openai')
  assert.equal(ttsSettings.settings.autoVoice, false, 'picking a manual voice turns automatic off')
  assert.equal(ttsSettings.settings.openai.baseUrl, 'https://api.siliconflow.cn/v1')

  // The cache can be cleared from the same tab.
  assert.equal(await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-cache button')].find(node=>node.textContent==='ttsCacheClear').click();
    await wait(400);
    return true;
  })()`), true)
  assert.ok(calls.cacheClear > 0, 'cache clear must reach the Host')

  // A stuck speech service must abort the test button instead of hanging.
  hangSynthesize = true
  assert.equal(await evaluate(`(async()=>{
    await closeSettings();
    await openSettings();
    tab('settingsTabSpeech').click();
    await until(()=>document.querySelector('select[aria-label="ttsProvider"]'));
    const button=[...document.querySelectorAll('.bs-settings-foot button')].find(node=>node.textContent==='ttsTest');
    check(!!button,'test button');
    const startedAt=Date.now();
    button.click();
    await until(()=>document.querySelector('.bs-rename-error'));
    const elapsed=Date.now()-startedAt;
    const text=document.querySelector('.bs-rename-error').textContent;
    check(text.includes('ttsTimeout'),'timeout is reported: '+text);
    check(elapsed<15000,'the test aborts instead of hanging: '+elapsed+'ms');
    return true;
  })()`), true)
  hangSynthesize = false

  // Other options live on their own tab.
  assert.equal(await evaluate(`(async()=>{
    tab('settingsTabOther').click();
    await until(()=>document.querySelector('.bs-settings-tab[aria-selected="true"]').textContent==='settingsTabOther');
    check(!!document.querySelector('.bs-settings-body'),'other tab body');
    return true;
  })()`), true)

  // Escape closes the window, and reopening keeps the saved read-aloud choice.
  assert.equal(await evaluate(`(async()=>{
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    await until(()=>!dialog());
    await openSettings();
    tab('settingsTabSpeech').click();
    await until(()=>[...document.querySelectorAll('.bs-settings-body select')].some(node=>node.value==='openai'));
    return true;
  })()`), true)

  await evaluate(`(async()=>{await closeSettings();return true})()`)
  process.env.DSH_HOME = join(temporary, 'windows-host')
  const nativeVoices = ['Fixture SAPI One', 'Fixture SAPI Two']
  const spoken = []
  apply({ effect: fn => fn(), webServer: { register(value) { route = value; return () => {} } }, logger: { info() {}, warn() {}, error() {} } }, {
    tts: { platform: 'win32', async run(command, args) {
      const script = args.at(-1)
      if (script.includes('GetInstalledVoices')) return { stdout: JSON.stringify(nativeVoices.map(name => ({ name, culture: 'en-US' }))) }
      spoken.push(script)
      const target = /SetOutputToWaveFile\('([^']+)'\)/.exec(script)[1]
      await writeFile(target, silentWav())
      return { stdout: '' }
    } },
  })
  await evaluate(`(async()=>{
    await openSettings();tab('settingsTabSpeech').click();
    await until(()=>document.querySelector('[aria-label="ttsProvider"]')?.value==='windows');
    choose('ttsVoice','Fixture SAPI Two');
    document.querySelectorAll('.bs-settings-foot button').forEach(b=>{if(b.textContent==='ttsTest')b.click()});
    await until(()=>dialog().textContent.includes('ttsTestOk'));
  })()`)
  assert.ok(spoken.some(script => script.includes("SelectVoice('Fixture SAPI Two')")), 'the test plays the chosen SAPI voice')
  await fetch(`${api}/tts/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings: { autoPageTurn: false, speed: 1.25, openai: { model: 'edited-elsewhere' } } }) })
  await evaluate(`(async()=>{
    [...document.querySelectorAll('.bs-settings-foot button')].find(b=>b.textContent==='settingsSaveSpeech').click();
    await until(()=>dialog().textContent.includes('settingsSaved'));await closeSettings();
    await openSettings();tab('settingsTabSpeech').click();
    await until(()=>document.querySelector('[aria-label="ttsVoice"]')?.value==='Fixture SAPI Two');
  })()`)
  const windows = (await (await fetch(`${api}/tts/settings`)).json()).settings
  assert.equal(windows.voice, nativeVoices[1])
  assert.equal(windows.autoVoice, false)
  assert.equal(windows.speed, 1.25)
  assert.equal(windows.autoPageTurn, false)
  assert.equal(windows.openai.model, 'edited-elsewhere')
  assert.deepEqual(await evaluate('window.errors'), [])
  console.log('settings dialog: tabs, reading persistence, read-aloud configuration, cache clear')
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

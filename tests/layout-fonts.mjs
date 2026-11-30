// Real Host/Client functional regression in an owned browser profile. Font-access
// responses are controlled fixtures; no personal font permission is granted.
//
// Timing convention (shared with the other browser suites, see
// tests/helpers/condition.mjs): wait for the observable a step produces with
// `until(predicate, {timeout, message})`; use `hold(ms, predicate, message)`
// only to prove "nothing changed" over a bounded window, and `settle(ms)` only
// for a repaint that has no observable signal. The poll budget and the settle
// window scale 1.5x on CI.
import { installVisibleTextProbe } from './helpers/visible-text-probe.mjs'
import { conditionRuntimeScript, until as pollUntil } from './helpers/condition.mjs'
import assert from 'node:assert/strict'
import { embeddedFontFixtures, verifyEmbeddedFonts } from './helpers/embedded-fonts.mjs'
import { createServer } from 'node:http'
import { readFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareBrowserEnvironment, browserLaunchArgs, navigateTestPage } from './helpers/browser-env.mjs'

const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-layout-fonts-'))
const owned = await realpath(temporary)
process.env.DSH_HOME = join(temporary, 'home')
import { applyTestHost as apply } from './helpers/host-context.mjs'
let route, chrome, socket, server
apply({ effect: fn => fn(), webServer: { register(value) { route = value; return () => {} } }, logger: { info() {}, warn() {}, error() {} } })
const page = `<!doctype html><html data-platform="win32" data-windows-titlebar style="--dsh-frame-top-clearance:36px"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;font:14px Arial}#root{width:1600px;height:900px}</style></head><body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script><script>window.__ModuleLoader__={load(d){window.definition=d}};</script><script src="/client.js"></script><script>
window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
const originalError=console.error;console.error=(...a)=>{errors.push(a.map(String).join(' '));originalError(...a)};
const t=(key,p)=>key+(p?'('+Object.entries(p).map(([k,v])=>k+'='+v).join(',')+')':'');
const regs=[];definition.factory(id=>{if(id==='react')return React;throw Error(id)}).apply({effect:fn=>fn(),locale:{register(){return()=>{}},bind(){return t}},slots:{inject(k,fn){fn()},register(o,C){regs.push({o,C});return()=>{}}}});
const Panel=regs.find(r=>r.o.name==='main').C;const root=ReactDOM.createRoot(document.getElementById('root'));root.render(React.createElement(Panel,{t}));
${conditionRuntimeScript()}
window.click=title=>{const b=document.querySelector('button[title="'+title+'"]');if(!b)throw Error('missing '+title);ReactDOM.flushSync(()=>b.click())};
// The chapter iframe is replaced on remount/reopen, so a direct
// contentDocument read must wait for its document instead of assuming the
// frame element already carries one.
window.mountedFrame=async()=>{await until(()=>document.querySelector('.bs-epub-frame')?.contentDocument?.body,{message:'the chapter frame is mounted'});return document.querySelector('.bs-epub-frame')};
window.choose=(label,value)=>{const s=document.querySelector('select[aria-label="'+label+'"]');if(!s)throw Error('missing '+label);if(![...s.options].some(o=>o.value===String(value)))throw Error('missing option '+value+' for '+label);s.value=String(value);ReactDOM.flushSync(()=>s.dispatchEvent(new Event('change',{bubbles:true})))};
window.nativeFontBlob=(weight,italic,variable)=>{
 const tables=variable?2:1,os=12+tables*16,fvar=os+64,b=new ArrayBuffer(fvar+(variable?36:0)),v=new DataView(b),tag=(p,s)=>{for(let i=0;i<4;i++)v.setUint8(p+i,s.charCodeAt(i))};
 v.setUint32(0,65536);v.setUint16(4,tables);tag(12,'OS/2');v.setUint32(20,os);v.setUint32(24,64);v.setUint16(os+4,weight);v.setUint16(os+62,italic?1:0);
 if(variable){tag(28,'fvar');v.setUint32(36,fvar);v.setUint32(40,36);v.setUint16(fvar,1);v.setUint16(fvar+4,16);v.setUint16(fvar+8,1);v.setUint16(fvar+10,20);tag(fvar+16,'wght');v.setInt32(fvar+20,200*65536);v.setInt32(fvar+24,400*65536);v.setInt32(fvar+28,900*65536)}
 return new Blob([b]);
};
window.scanMode='success';window.scanCalls=0;
window.queryLocalFonts=async()=>{
 if(!navigator.userActivation.isActive)throw Error('font access lost user gesture');scanCalls++;
 if(scanMode==='denied')throw new DOMException('test permission denied','NotAllowedError');
 return [['Georgia','Regular',400,false,false],['Georgia','Bold',700,false,false],['Georgia','Italic',400,true,false],['Georgia','Bold Italic',700,true,false],['Noto Serif SC','Regular',400,false,true],['Source Han Serif CN','Medium',500,false,false]].map(([family,style,weight,italic,variable])=>({family,style,blob:async()=>nativeFontBlob(weight,italic,variable)}));
};
window.fontQueryFixture=window.queryLocalFonts;
(${installVisibleTextProbe.toString()})();
</script></body></html>`

try {
  const { fixtures, chromePath } = await prepareBrowserEnvironment(temporary, { books: true })
  const embedded = embeddedFontFixtures(await readFile(join(pluginDir, 'tests/fixtures/wasteland-woff.epub')))
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://test').pathname
      if (await embedded.serve(path, res)) return
      const files = { '/react.js': join(fixtures, 'node_modules/react/umd/react.development.js'), '/react-dom.js': join(fixtures, 'node_modules/react-dom/umd/react-dom.development.js'), '/client.js': join(pluginDir, 'client.js') }
      if (path === '/test.html') { res.setHeader('content-type', 'text/html'); res.end(page); return }
      if (files[path]) { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(files[path])); return }
      await route.handler(req, res)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const archive = await readFile(join(fixtures, 'paged-long.epub'))
  const sample = await readFile(join(pluginDir, 'tests/fixtures/typography-reference.epub'))
  const books = []
  for (let i = 0; i < 16; i++) {
    const response = await fetch(`${origin}/bookshelf/api/books?name=layout-${i}.epub&title=Layout%20${i}&format=epub`, { method: 'POST', body: i === 2 ? sample : embedded.books[i - 3] || archive })
    assert.equal(response.status, 201)
    books.push((await response.json()).book)
  }
  for (const [book, settings] of [
    ...books.slice(3, 8).map(book => [book, { fontFamily: 'publisher', fontSize: 20, pageSpread: 'single' }]),
    [books[2], { fontFamily: 'publisher', fontSize: 19 }],
    [books[0], { fontFamily: 'mono', fontSize: 18 }],
    [books[1], { fontFamily: 'serif', fontName: 'Unavailable Font For Test', fontWeight: 0, fontStyle: 'normal' }],
  ]) {
    assert.equal((await fetch(`${origin}/bookshelf/api/books/${book.id}/state`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }) })).status, 200)
  }
  await fetch(`${origin}/bookshelf/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fontFamily: 'sans', pageMode: 'paged', pageSpread: 'single' }) })
  chrome = spawn(chromePath, [...browserLaunchArgs(), '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking', `--user-data-dir=${join(temporary, 'chrome')}`, '--remote-debugging-port=0', '--window-size=1800,1000', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const browserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Chrome startup timeout')), 10000)
    let output = ''
    chrome.once('error', error => { clearTimeout(timer); reject(error) })
    chrome.stderr.on('data', chunk => { output += chunk; const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]) } })
  })
  const targets = await (await fetch('http://' + new URL(browserUrl).host + '/json')).json()
  const target = targets.find(entry => entry.url === 'about:blank')
  assert.ok(target)
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  await navigateTestPage(socket, `${origin}/test.html`)
  let sequence = 0
  async function command(method, params) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.removeEventListener('message', listener); reject(Error('CDP timeout')) }, 45000)
      const listener = event => {
        const result = JSON.parse(event.data)
        if (result.id !== id) return
        clearTimeout(timer); socket.removeEventListener('message', listener)
        if (result.error || result.result?.exceptionDetails) reject(Error(JSON.stringify(result.error || result.result.exceptionDetails)))
        else resolve(result.result)
      }
      socket.addEventListener('message', listener)
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  const evaluate = async expression => (await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value
  const trustedClick = async label => {
    const point = await evaluate(`(()=>{const b=document.querySelector('button[aria-label="${label}"]');b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`)
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  }
  const started = Date.now()
  while (true) {
    try { if (await evaluate('typeof window.until === \"function\"')) break } catch (error) { if (!error.message.includes('Execution context was destroyed')) throw error }
    assert.ok(Date.now() - started < 10000, 'test page initialized')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  await evaluate(`(async()=>{await until(()=>document.querySelectorAll('.bs-card').length===16)})()`)
  const widths = []
  for (const width of [1260, 1600, 480, 1600]) {
    const state = await evaluate(`(async()=>{document.getElementById('root').style.width='${width}px';await settle(120);const root=document.querySelector('.bs-root'),g=document.querySelector('.bs-grid'),cards=[...g.children],a=cards[0].getBoundingClientRect(),r=root.getBoundingClientRect();const row=cards.filter(c=>Math.abs(c.getBoundingClientRect().top-a.top)<1);const last=row[row.length-1].getBoundingClientRect();return{viewport:innerWidth,left:a.left-r.left,card:a.width,columns:row.length,rowRight:last.right,gridRight:g.getBoundingClientRect().right,width:r.width,overflow:root.scrollWidth-root.clientWidth}})()`)
    assert.equal(state.width, width)
    assert.ok(Math.abs(state.left - (width <= 720 ? 20 : 24)) < 1, 'grid starts at the content padding')
    assert.ok(state.card >= 163.5, 'cards keep a comfortable minimum width')
    assert.ok(Math.abs(state.rowRight - state.gridRight) < 1.5, 'a full row reaches the grid edge')
    assert.ok(state.overflow < 2, 'content width does not overflow')
    widths.push(state)
  }
  assert.ok(widths[1].columns > widths[0].columns, 'collapsing a sidebar adds columns without changing the window width')
  assert.equal(widths[0].viewport, widths[1].viewport)
  await evaluate(`(async()=>{click('shelfSettings');await until(()=>!document.querySelector('button[aria-label="scanSystemFonts"]').disabled)})()`)
  await evaluate('window.queryLocalFonts=undefined')
  await trustedClick('scanSystemFonts')
  await evaluate(`until(()=>document.querySelector('.bs-font-status').textContent.includes('fontAccessUnavailable'),{message:'the unavailable font-access hint is shown'})`)
  assert.ok(await evaluate(`document.querySelector('.bs-font-status').textContent.includes('fontAccessUnavailable')`))
  await evaluate('window.queryLocalFonts=window.fontQueryFixture')
  await trustedClick('scanSystemFonts')
  await evaluate(`until(()=>scanCalls===1,{message:'the font scan runs once per user gesture'})`)
  assert.equal(await evaluate('scanCalls'), 1)
  await evaluate(`(async()=>{await until(()=>[...document.querySelector('select[aria-label="fontFamily"]').options].some(o=>o.value==='font:Source Han Serif CN'));choose('fontFamily','font:Source Han Serif CN');await until(()=>[...document.querySelector('select[aria-label="fontWeight"]').options].some(o=>o.value==='500'));choose('fontWeight',500)})()`)
  await pollUntil(async()=>{
    const saved = await (await fetch(`${origin}/bookshelf/api/settings`)).json()
    return saved.settings.fontName === 'Source Han Serif CN' && saved.settings.fontWeight === 500
  },{message:'the named font default is saved through the Host'})
  let defaults = await (await fetch(`${origin}/bookshelf/api/settings`)).json()
  assert.equal(defaults.settings.fontName, 'Source Han Serif CN')
  assert.equal(defaults.settings.fontWeight, 500)
  await evaluate(`(async()=>{window.scanMode='denied'})()`)
  await trustedClick('scanSystemFonts')
  await evaluate(`until(()=>document.querySelector('.bs-font-status').textContent.includes('fontAccessDenied'),{message:'the denied font-access hint is shown'})`)
  assert.ok(await evaluate(`document.querySelector('.bs-font-status').textContent.includes('fontAccessDenied')`))
  assert.equal(await evaluate(`document.querySelector('select[aria-label="fontFamily"]').value`), 'font:Source Han Serif CN')
  await evaluate(`(async()=>{click('dismiss');document.querySelector('.bs-cover').click();await until(()=>document.querySelector('.bs-epub-frame'));const frame=document.querySelector('.bs-epub-frame');await until(()=>frame.contentWindow.getComputedStyle(frame.contentDocument.body).fontFamily.includes('Source Han Serif CN'),{message:'the named font reaches the chapter'});await frame.contentDocument.fonts.ready})()`)
  const title = await evaluate(`document.querySelector('.bs-reader-title').textContent`)
  async function verifyToolbarAlignment() {
    const geometry = await evaluate(`(()=>{
      const bar=document.querySelector('.bs-reader-bar')
      const buttons=[...bar.querySelectorAll('button')]
      const centers=buttons.map(button=>{const r=button.getBoundingClientRect();return r.top+r.height/2})
      const icon=bar.querySelector('[aria-label="discussPage"] img')
      const glyphSpans=buttons.map(button=>{
        const svg=button.querySelector('svg')
        if(!svg){
          const canvas=document.createElement('canvas')
          canvas.width=icon.naturalWidth;canvas.height=icon.naturalHeight
          const ctx=canvas.getContext('2d')
          ctx.drawImage(icon,0,0)
          const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data
          let top=canvas.height,bottom=-1
          for(let i=3;i<pixels.length;i+=4){
            if(pixels[i]<128)continue
            const y=Math.floor((i>>2)/canvas.width)
            top=Math.min(top,y);bottom=Math.max(bottom,y)
          }
          return (bottom-top+1)*icon.height/canvas.height
        }
        const bounds=svg.getBBox()
        return Math.max(bounds.width,bounds.height)*svg.getScreenCTM().a+1.5
      })
      return {spread:Math.max(...centers)-Math.min(...centers),width:icon.naturalWidth,glyphSpans,
        equalTargets:buttons.every(b=>b.offsetWidth===30&&b.offsetHeight===30),
        navigation:[...bar.querySelectorAll('.bs-reader-navigation button')].map(button=>button.getAttribute('aria-label'))}
    })()`)
    assert.deepEqual(geometry.navigation, ['back', 'toc'])
    assert.ok(geometry.equalTargets, 'every reader icon has a 30px square hit area')
    assert.ok(geometry.glyphSpans.every(v=>v>=15 && v<=17.5), 'visible icon sizes: '+geometry.glyphSpans)
    assert.equal(geometry.width, 96, 'the selected discussion artwork loads')
    assert.ok(geometry.spread <= 1, `toolbar centerlines differ by ${geometry.spread}px`)
  }
  await verifyToolbarAlignment()
  const winHeader = await evaluate(`(()=>{const b=document.querySelector('.bs-reader-bar'),r=b.getBoundingClientRect();return{height:r.height,padding:parseFloat(getComputedStyle(b).paddingTop),subtitle:getComputedStyle(document.querySelector('.bs-reader-sub')).display}})()`)
  assert.equal(winHeader.padding, 6, 'Windows caption space is not added a second time')
  assert.ok(winHeader.height >= 48 && winHeader.height < 51)
  assert.notEqual(winHeader.subtitle, 'none')
  assert.ok((await evaluate(`(async()=>{const frame=await mountedFrame();return frame.contentWindow.getComputedStyle(frame.contentDocument.body).fontFamily})()`)).includes('Source Han Serif CN'))
  await evaluate(`(async()=>{const frame=await mountedFrame();const scrollBefore=frame.contentDocument.body.scrollLeft;click('nextPage');await until(()=>frame.contentDocument.body.scrollLeft!==scrollBefore,{message:'the page turns before the font pass'});capture();click('readingSettings');await until(()=>[...document.querySelector('select[aria-label="fontFamily"]').options].some(o=>o.value==='font:Georgia'));choose('fontFamily','font:Georgia');await until(()=>[...document.querySelector('select[aria-label="fontWeight"]').options].some(o=>o.value==='700'));choose('fontWeight',700);choose('fontStyle','italic');const style=()=>frame.contentWindow.getComputedStyle(frame.contentDocument.body);await until(()=>{const s=style();return s.fontFamily.includes('Georgia')&&s.fontWeight==='700'&&s.fontStyle==='italic'},{message:'family, weight and italic reach the chapter'});await frame.contentDocument.fonts.ready})()`)
  assert.ok(await evaluate('anchorVisible().visible'), 'font family, weight and italic changes retain the visible reading anchor')
  const applied = await evaluate(`(async()=>{const f=await mountedFrame(),s=f.contentWindow.getComputedStyle(f.contentDocument.body);return{family:s.fontFamily,weight:s.fontWeight,style:s.fontStyle}})()`)
  assert.ok(applied.family.includes('Georgia'), JSON.stringify(applied))
  assert.equal(applied.weight, '700')
  assert.equal(applied.style, 'italic')
  const popup = await evaluate(`(()=>{const p=document.querySelector('.bs-reader-settings').getBoundingClientRect(),b=document.querySelector('.bs-reader-bar').getBoundingClientRect();return{top:p.top,bottom:b.bottom}})()`)
  assert.ok(popup.top >= popup.bottom + 6 && popup.top <= popup.bottom + 10, 'settings follow measured toolbar geometry')
  await evaluate(`(async()=>{document.documentElement.dataset.platform='darwin';document.documentElement.style.setProperty('--dsh-frame-top-clearance','48px');await until(()=>parseFloat(getComputedStyle(document.querySelector('.bs-reader-bar')).paddingTop)===54,{message:'macOS keeps its overlay clearance'})})()`)
  assert.equal(await evaluate(`parseFloat(getComputedStyle(document.querySelector('.bs-reader-bar')).paddingTop)`), 54, 'macOS keeps its overlay clearance')
  await evaluate(`(async()=>{document.documentElement.dataset.platform='win32';document.getElementById('root').style.width='480px';await until(()=>parseFloat(getComputedStyle(document.querySelector('.bs-reader-bar')).paddingTop)===6&&document.getElementById('root').getBoundingClientRect().width===480,{message:'the narrow Windows layout is measured'})})()`)
  const narrow = await evaluate(`(()=>{const s=document.querySelector('.bs-reader').getBoundingClientRect(),p=document.querySelector('.bs-reader-settings').getBoundingClientRect();return{inside:p.left>=s.left&&p.right<=s.right+1&&p.bottom<=s.bottom+1,subtitle:getComputedStyle(document.querySelector('.bs-reader-sub')).display}})()`)
  await verifyToolbarAlignment()
  // Reserve the depth of a classic horizontal scrollbar even on overlay-scrollbar hosts.
  await evaluate("document.querySelector('.bs-reader-controls').style.paddingBottom='12px'")
  await verifyToolbarAlignment()
  await evaluate("document.querySelector('.bs-reader-controls').style.removeProperty('padding-bottom')")
  assert.ok(narrow.inside, 'narrow settings stay inside the content panel')
  assert.notEqual(narrow.subtitle, 'none')
  await evaluate(`(async()=>{click('dismiss');click('back');await until(()=>document.querySelector('.bs-cover'));document.getElementById('root').style.width='1600px';document.querySelector('.bs-cover').click();await until(()=>document.querySelector('.bs-epub-frame'));const frame=document.querySelector('.bs-epub-frame');await until(()=>frame.contentWindow.getComputedStyle(frame.contentDocument.body).fontStyle==='italic',{message:'the per-book italic style survives reopen'})})()`)
  assert.equal(await evaluate(`document.querySelector('.bs-reader-title').textContent`), title)
  assert.equal(await evaluate(`document.querySelector('.bs-epub-frame').contentWindow.getComputedStyle(document.querySelector('.bs-epub-frame').contentDocument.body).fontStyle`), 'italic', 'per-book font style survives reopen')
  defaults = await (await fetch(`${origin}/bookshelf/api/settings`)).json()
  assert.equal(defaults.settings.fontName, 'Source Han Serif CN', 'book changes preserve global defaults')
  await evaluate(`(async()=>{click('back');await until(()=>document.querySelector('.bs-card'));[...document.querySelectorAll('.bs-card')].find(c=>c.querySelector('.bs-book-title')?.textContent==='Layout 0').querySelector('.bs-cover').click();await until(()=>document.querySelector('.bs-epub-frame'));const frame=document.querySelector('.bs-epub-frame');await until(()=>frame.contentWindow.getComputedStyle(frame.contentDocument.body).fontFamily.includes('monospace'),{message:'the legacy per-book preset wins over the named default'})})()`)
  const legacyFont = await evaluate(`document.querySelector('.bs-epub-frame').contentWindow.getComputedStyle(document.querySelector('.bs-epub-frame').contentDocument.body).fontFamily`)
  assert.ok(legacyFont.includes('monospace') && !legacyFont.includes('Source Han'), 'legacy per-book presets override new named global defaults')
  await evaluate(`(async()=>{click('back');await until(()=>document.querySelector('.bs-card'));[...document.querySelectorAll('.bs-card')].find(c=>c.querySelector('.bs-book-title')?.textContent==='Layout 1').querySelector('.bs-cover').click();await until(()=>document.querySelector('.bs-epub-frame'));click('readingSettings');await until(()=>document.querySelector('select[aria-label="fontFamily"]')?.value==='font:Unavailable Font For Test',{message:'the missing font stays the saved preference'})})()`)
  assert.equal(await evaluate(`document.querySelector('select[aria-label="fontFamily"]').value`), 'font:Unavailable Font For Test')
  assert.ok(await evaluate(`document.querySelector('.bs-reader-settings').textContent.includes('fontMissingHint')`), 'missing fonts retain the saved preference and explain the fallback')
  assert.ok(await evaluate(`document.querySelector('.bs-epub-frame').contentDocument.querySelector('p').getBoundingClientRect().height>0`), 'missing fonts still render readable content')
  await evaluate(`(async()=>{
    click('dismiss'); click('back');
    await until(()=>document.querySelector('.bs-card'));
    const card=[...document.querySelectorAll('.bs-card')].find(c=>c.querySelector('.bs-book-title')?.textContent==='Layout 2');
    card.querySelector('.bs-cover').click();
    await until(()=>document.querySelector('.bs-epub-frame')?.contentDocument?.getElementById('note'));
    click('readingSettings');
    await until(()=>document.querySelector('select[aria-label="fontFamily"]'));
  })()`)
  for (const [mode, size] of [['publisher', 19], ['mono', 20], ['publisher', 20]]) {
    await evaluate(`choose('fontFamily','preset:${mode}')`)
    if (mode === 'mono') await evaluate(`click('fontLarger')`)
    const result = await evaluate(`(async()=>{
      const wanted=${size}, mode='${mode}';
      function sample(selector) {
        const frame=document.querySelector(selector), doc=frame?.contentDocument;
        if (!doc?.getElementById('note')) return null;
        const style=selector=>frame.contentWindow.getComputedStyle(doc.querySelector(selector));
        const base=parseFloat(style('#body').fontSize);
        return {
          base, family:style('#body').fontFamily, title:parseFloat(style('h1').fontSize)/base,
          subtitle:parseFloat(style('#subtitle').fontSize)/base, note:parseFloat(style('#note').fontSize)/base,
          weight:style('#kicker').fontWeight, headingFamily:style('h1').fontFamily,
          indent:parseFloat(style('#poem').marginLeft)/base, quote:parseFloat(style('blockquote').paddingLeft),
          code:parseFloat(style('pre code').fontSize)/base, language:doc.documentElement.lang,
          ruby:doc.querySelector('[lang="ja"] rt').textContent,
        };
      }
      const visible=()=>sample('.bs-epub-frame'), probe=()=>sample('.bs-epub-probe');
      await until(()=>visible()?.base===wanted && (mode==='mono'?visible().family.includes('monospace'):visible().family.includes('Songti'))
        && JSON.stringify(visible())===JSON.stringify(probe()));
      return visible();
    })()`)
    assert.ok(Math.abs(result.title - 1.7) < .001)
    assert.ok(Math.abs(result.subtitle - 1.15) < .001)
    assert.ok(Math.abs(result.note - .8) < .001)
    assert.equal(result.weight, '700')
    assert.equal(result.headingFamily, 'sans-serif')
    assert.equal(result.indent, 2)
    assert.ok(result.quote > 0)
    assert.ok(Math.abs(result.code - .86) < .001)
    assert.equal(result.language, 'zh-Hans')
    assert.equal(result.ruby, 'みなも')
  }
  const chapterRules = await evaluate(`(async()=>{
    const { renderChapterHtml } = await import('/bookshelf/assets/epub.mjs')
    const html = '<html><head><link rel="stylesheet" href="../missing.css"><style>.title{font:bold 24px serif;position:fixed;background-image:url(/unused.png)} .caption{font-size:75%}</style></head>' +
      '<body class="chapter"><h1 class="title">Title</h1><p class="caption" xml:lang="fr" style="font-size:12pt">Caption</p></body></html>'
    const result = renderChapterHtml({ data:{chapters:[{path:'text/chapter.xhtml',html}], language:'en'},
      chapterIndex:0, resourceIndex:new Map(), imageCache:new Map(), readingCss:':root{font-size:20px}' })
    const frame=document.createElement('iframe')
    const loaded=new Promise(resolve=>{frame.onload=resolve})
    frame.srcdoc=result; document.body.appendChild(frame); await loaded
    const doc=frame.contentDocument, css=el=>frame.contentWindow.getComputedStyle(doc.querySelector(el))
    const actual={title:css('h1').fontSize,weight:css('h1').fontWeight,caption:css('p').fontSize,
      lang:doc.documentElement.lang,captionLang:doc.querySelector('p').lang,body:doc.body.className,position:css('h1').position,
      image:css('h1').backgroundImage,link:!!doc.querySelector('link')}
    frame.remove()
    return actual
  })()`)
  assert.deepEqual(chapterRules, {title:'30px', weight:'700', caption:'20px', lang:'en',
    captionLang:'fr', body:'chapter', position:'static', image:'none', link:false})
  await verifyEmbeddedFonts({ evaluate, command, fixture: embedded, state: async () => (await (await fetch(`${origin}/bookshelf/api/books/${books[3].id}/state`)).json()).state })
  assert.deepEqual(await evaluate('errors'), [])
  console.log('Layout, platform clearance, font access fallback, native styles, persistence and reading-anchor regressions passed.', widths)
} finally {
  if (socket) socket.close()
  if (chrome && chrome.exitCode === null) {
    await new Promise(resolve => { chrome.once('exit', resolve); chrome.kill() })
  }
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  assert.equal(await realpath(temporary), owned)
  assert.equal(dirname(owned), await realpath(tmpdir()))
  assert.ok(basename(owned).startsWith('bookshelf-layout-fonts-'))
  await rm(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

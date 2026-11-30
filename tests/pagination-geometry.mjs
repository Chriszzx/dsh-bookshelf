// Functional browser regression of the installed reader's pagination geometry.
// Uses an isolated Host and generated EPUB; does not inspect a personal browser
// or claim to verify the live DSH shell. React fixtures come from pinned dev dependencies.
//
// Timing convention (shared with the other browser suites, see
// tests/helpers/condition.mjs): never sleep for a layout to happen. Wait for the
// observable it produces with `until(predicate, {timeout, message})`; use
// `hold(ms, predicate, message)` only to prove "nothing changed" over a bounded
// window, and `settle(ms)` only for a repaint that truly has no observable
// signal. The poll budget and the settle window scale 1.5x on CI.
import { installVisibleTextProbe } from './helpers/visible-text-probe.mjs'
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
import { zipSync, strToU8 } from '../assets/fflate.mjs'

const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'bookshelf-geometry-'))
const ownedPath = await realpath(temporary)
process.env.DSH_HOME = join(temporary, 'home')
import { applyTestHost as apply } from './helpers/host-context.mjs'
let route, chrome, socket, server
apply({ effect: fn => fn(), webServer: { register(value) { route = value; return () => {} } }, logger: { info() {}, warn() {}, error() {} } })
const page = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}#root{width:1400px;height:900px}</style></head><body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>window.__ModuleLoader__={load(d){window.definition=d}};</script><script src="/client.js"></script>
<script>
window.errors=[];window.addEventListener('error',e=>errors.push(e.message));window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
const originalError=console.error;console.error=(...a)=>{errors.push(a.map(String).join(' '));originalError(...a)};
const t=(key,p)=>key+(p?'('+Object.entries(p).map(([k,v])=>k+'='+v).join(',')+')':'');
const regs=[];const plugin=definition.factory(id=>{if(id==='react')return React;throw Error(id)});
plugin.apply({effect:fn=>fn(),locale:{register(){return()=>{}},bind(){return t}},slots:{inject(k,fn){fn()},register(o,C){regs.push({o,C});return()=>{}}}});
const Panel=regs.find(r=>r.o.name==='main').C;
const root=ReactDOM.createRoot(document.getElementById('root'));root.render(React.createElement(Panel,{t}));
${conditionRuntimeScript()}
window.click=title=>{const b=document.querySelector('button[title="'+title+'"]');if(!b)throw Error('missing '+title);ReactDOM.flushSync(()=>b.click())};
window.segment=text=>{const b=[...document.querySelectorAll('.bs-segment')].find(b=>b.textContent===text);if(!b)throw Error('missing '+text);ReactDOM.flushSync(()=>b.click())};
window.label=()=>[...document.querySelectorAll('.bs-control-label')].map(e=>e.textContent).find(s=>s.includes('pageOf')||s.includes('pageRangeOf'))||'';
// The last page is spelled pageOf(current=N,total=N) in single-page mode and
// pageRangeOf(current=…,end=N,total=N) in a spread; both forms advance to N.
window.atLastPage=()=>{const text=label(),total=text.match(/total=(\\d+)/)?.[1];if(!total)return false;const last=new RegExp((text.includes('pageRangeOf')?'end=':'current=')+total+',total='+total);return last.test(text)};
window.remount=()=>{ReactDOM.flushSync(()=>root.render(null));ReactDOM.flushSync(()=>root.render(React.createElement(Panel,{t})))};
window.inspect=()=>{
 // A remount/reopen detaches the frame between polls. Report that condition
 // instead of letting getComputedStyle throw, so settled()/until()/hold() can
 // keep waiting instead of failing the suite from a transient state.
 const f=document.querySelector('.bs-epub-frame'),d=f?.contentDocument,w=d?.defaultView,b=d?.body;
 if(!b||!w)return {mounted:false,label:label()};
 const s=w.getComputedStyle(b);
 const left=parseFloat(s.paddingLeft),right=w.innerWidth-parseFloat(s.paddingRight),top=parseFloat(s.paddingTop),bottom=w.innerHeight-parseFloat(s.paddingBottom);
 const columns=parseInt(s.columnCount)||1,step=b.getBoundingClientRect().width/columns;
 const leaks=[];const tops=[];let visible=0;const walker=d.createTreeWalker(b,NodeFilter.SHOW_TEXT);
 while(walker.nextNode()){const node=walker.currentNode;if(!node.textContent.trim()||node.parentElement.closest('.bb-table-wrap'))continue;const r=d.createRange();r.selectNodeContents(node);for(const q of r.getClientRects()){
   if(q.width<.1||q.height<.1||q.right<=0||q.left>=w.innerWidth||q.bottom<=0||q.top>=w.innerHeight)continue;
   const col=Math.floor((q.left-left+1)/step),colLeft=left+col*step,colRight=colLeft+step-parseFloat(s.columnGap);
   visible++;tops.push(Math.round(q.top*100)/100);if(col<0||col>=columns||q.left<colLeft-1||q.right>colRight+1||q.top<top-1||q.bottom>bottom+1)leaks.push({left:q.left,right:q.right,top:q.top,bottom:q.bottom,text:node.textContent.slice(0,35)});
 }}
 // The real line box at this font size: the most common gap between distinct
 // text tops. Fixtures derive their target height from this measurement, so a
 // line is not assumed to be 38px (that only holds at the default 19px base).
 const deltas=new Map();const sorted=[...new Set(tops)].sort((a,b)=>a-b);
 for(let i=1;i<sorted.length;i++){const delta=Math.round(sorted[i]-sorted[i-1]);if(delta>1)deltas.set(delta,(deltas.get(delta)||0)+1)}
 let lineHeight=0;
 for(const [value,count] of deltas)if(count>deltas.get(lineHeight)||!lineHeight)lineHeight=value;
 return {mounted:true,rootScrollX:w.scrollX,rootScrollY:w.scrollY,width:b.getBoundingClientRect().width,height:b.getBoundingClientRect().height,left,right,gap:parseFloat(s.columnGap),columns,column:step-parseFloat(s.columnGap),padded:b.hasAttribute('data-bb-pad-spread'),scroll:b.scrollLeft,scrollWidth:b.scrollWidth,clientWidth:b.clientWidth,label:label(),visible,lineHeight,innerHeight:w.innerHeight,contentHeight:bottom-top,padY:w.innerHeight-(bottom-top),leaks:leaks.slice(0,4)};
};
window.settled=async()=>{
 const start=Date.now();let stableAt=0,last='';
 while(Date.now()-start<POLL_BUDGET_MS){
  const s=inspect();
  // There is no layout to compare while the reader is between mounts: restart
  // the stability window once the frame is back instead of computing NaN.
  if(!s.mounted){stableAt=0;last='';await wait(POLL_INTERVAL_MS);continue}
  const signature=JSON.stringify(s),step=s.width/s.columns;
  const aligned=Math.abs(s.scroll/step-Math.round(s.scroll/step))<.002;
  // This resize matrix uses one spine entry: the asynchronous book count
  // must catch up with the visible chapter before comparing them.
  const total=Number(s.label.match(/total=([0-9]+)/)?.[1]);
  const counted=total===Math.ceil((s.scrollWidth-1)/step)-(s.padded?1:0);
  if(s.visible>0&&!s.leaks.length&&aligned&&counted){
   if(signature!==last)stableAt=Date.now();
   else if(Date.now()-stableAt>=SETTLE_MS)return s;
  }else stableAt=Date.now();
  last=signature;await wait(POLL_INTERVAL_MS);
 }
 throw Error('Paged layout did not settle: '+JSON.stringify(inspect()));
};
// A read taken right after a remount/reopen must not race the frame swap: wait
// for the reader to be mounted again, then take the same snapshot inspect() gives.
window.mountedInspect=async()=>{await until(()=>inspect().mounted,{message:'the reader is mounted'});return inspect()};
(${installVisibleTextProbe.toString()})();
</script></body></html>`
try {
 const { fixtures, chromePath } = await prepareBrowserEnvironment(temporary)
 server=createServer(async(req,res)=>{try{
  const path=new URL(req.url,'http://test').pathname
  const files={'/react.js':join(fixtures,'node_modules/react/umd/react.development.js'),'/react-dom.js':join(fixtures,'node_modules/react-dom/umd/react-dom.development.js'),'/client.js':join(pluginDir,'client.js')}
  if(path==='/test.html'){res.setHeader('content-type','text/html');res.end(page);return}
  if(files[path]){res.setHeader('content-type','text/javascript');res.end(await readFile(files[path]));return}
  await route.handler(req,res)
 }catch(e){res.writeHead(500);res.end(String(e))}})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const origin=`http://127.0.0.1:${server.address().port}`
 const paragraphs=Array.from({length:160},(_,i)=>`<p id="p${i}">${Array.from({length:35},(_,j)=>`Paragraph${i}word${j} reading pagination keeps every line inside its own page.`).join(' ')}</p>`).join('')
 const archive=zipSync({mimetype:[strToU8('application/epub+zip'),{level:0}],
 'META-INF/container.xml':strToU8('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
 'book.opf':strToU8('<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">geometry</dc:identifier><dc:title>Geometry</dc:title><dc:language>en</dc:language></metadata><manifest><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>'),
 'one.xhtml':strToU8('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Geometry</title></head><body>'+paragraphs+'</body></html>')})
 const imported=await fetch(`${origin}/bookshelf/api/books?name=geometry.epub&title=Geometry&format=epub`,{method:'POST',body:archive});assert.equal(imported.status,201)
 const {book}=await imported.json()
 assert.equal((await fetch(`${origin}/bookshelf/api/books/${book.id}/state`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({settings:{pageMode:'paged',pageMargin:'standard',fontSize:19,pageSpread:'single'}})})).status,200)
 chrome=spawn(chromePath,[...browserLaunchArgs(), '--headless=new','--disable-gpu','--no-first-run','--disable-background-networking',`--user-data-dir=${join(temporary,'chrome')}`,'--remote-debugging-port=0','--window-size=1600,1000', 'about:blank'],{stdio:['ignore','ignore','pipe']})
 const browserUrl=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Chrome startup timeout')),10000);let log='';chrome.once('error',e=>{clearTimeout(timer);reject(e)});chrome.stderr.on('data',c=>{log+=c;const m=log.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(m){clearTimeout(timer);resolve(m[1])}})})
 const targets=await(await fetch('http://'+new URL(browserUrl).host+'/json')).json();const target=targets.find(p=>p.url=== 'about:blank');assert.ok(target)
 socket=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{socket.onopen=r;socket.onerror=j})
 await navigateTestPage(socket, `${origin}/test.html`)
 let sequence=0
 async function command(method,params){const id=++sequence;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{socket.removeEventListener('message',listener);reject(Error('CDP timeout'))},45000);const listener=event=>{const m=JSON.parse(event.data);if(m.id!==id)return;clearTimeout(timer);socket.removeEventListener('message',listener);if(m.error||m.result?.exceptionDetails)reject(Error(JSON.stringify(m.error||m.result.exceptionDetails)));else resolve(m.result)};socket.addEventListener('message',listener);socket.send(JSON.stringify({id,method,params}))})}
 async function evaluate(expression){return (await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true}))?.result?.value}
 await command('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false})
 const start=Date.now();while(true){try{if(await evaluate('Boolean(window.inspect)'))break}catch(e){if(!e.message.includes('Execution context was destroyed'))throw e}assert.ok(Date.now()-start<10000);await new Promise(r=>setTimeout(r,100))}
 // No reader is open yet: inspect() must report the unmounted state rather
 // than throwing from getComputedStyle.
 const unmounted=await evaluate('inspect()')
 assert.equal(unmounted.mounted,false,'inspect() reports an unmounted reader instead of throwing')
 await evaluate(`(async()=>{await until(()=>document.querySelector('.bs-cover'));document.querySelector('.bs-cover').click();await until(()=>document.querySelector('.bs-epub-frame'));await settled()})()`)
 const baseline=await evaluate('mountedInspect()');console.log('Initial geometry',baseline)
 assert.equal(baseline.mounted,true,'the settled geometry belongs to a mounted reader')
 assert.deepEqual(baseline.leaks,[],'adjacent page text must not appear inside the current page margins')
 // Select text with the keyboard inside the chapter, then page normally.
 await evaluate(`(()=>{
  const frame=document.querySelector('.bs-epub-frame')
  frame.contentWindow.focus()
  const sample=frame.contentDocument.querySelector('#p0').firstChild
  frame.contentWindow.getSelection().setBaseAndExtent(sample,0,sample,1)
 })()`)
 async function arrow(key, modifiers = 0) {
  const params={key,code:key,windowsVirtualKeyCode:key==='ArrowRight'?39:37,modifiers}
  await command('Input.dispatchKeyEvent',{...params,type:'keyDown'})
  await command('Input.dispatchKeyEvent',{...params,type:'keyUp'})
 }
 await arrow('ArrowRight',8)
 assert.equal(await evaluate("document.querySelector('.bs-epub-frame').contentWindow.getSelection().toString()"),'Pa','Shift+Right extends the selection by one character')
 assert.equal((await evaluate('mountedInspect()')).scroll,baseline.scroll,'extending a selection stays on the current page')
 await evaluate("document.querySelector('.bs-epub-frame').contentWindow.getSelection().removeAllRanges()")
 await arrow('ArrowRight')
 await evaluate('until(()=>{const s=inspect();return s.mounted&&s.scroll>0},{message:"the page turned forward"})')
 await arrow('ArrowLeft')
 await evaluate('until(()=>{const s=inspect();return s.mounted&&s.scroll===0},{message:"the page turned back"})')
 const pointer=await evaluate(`(()=>{const r=document.querySelector('.bs-epub-frame').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`)
 await command('Input.dispatchMouseEvent',{type:'mouseWheel',...pointer,deltaX:baseline.width*.55,deltaY:0})
 // A wheel input must not move the page at all: hold the invariant over a
 // bounded repaint window instead of sleeping and hoping nothing happened.
 await evaluate(`(async()=>{await hold(250,()=>{const s=inspect();return !s.mounted||s.scroll===${baseline.scroll}},'horizontal trackpad must not leave a fractional page')})()`)
 const afterWheel=await evaluate('mountedInspect()');console.log('After horizontal trackpad input',afterWheel)
 assert.equal(afterWheel.scroll,baseline.scroll,'horizontal trackpad must not leave a fractional page')
 assert.deepEqual(afterWheel.leaks,[],'trackpad must not reveal parts of adjacent pages')
 // A progress hover/focus must never resize the reading viewport or repaginate.
 async function checkProgressGeometry() {
  await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:2,y:2})
  await evaluate('document.activeElement?.blur()')
  await evaluate('settle(120)')
  const before=await evaluate('mountedInspect()')
  const beforeSignature=JSON.stringify(before)
  await evaluate('capture()')
  const originalText = await evaluate('anchorVisible()')
  assert.ok(originalText.visible, 'track a visible glyph before hover')
  const track=await evaluate(`(()=>{const p=document.querySelector('.bs-progress'),r=p.getBoundingClientRect(),shell=p.closest('.bs-reader').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,bottom:r.bottom,shellBottom:shell.bottom}})()`)
  for(let i=0;i<3;i++){
   await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:track.x,y:track.y})
   await evaluate(`until(()=>document.querySelector('.bs-progress').matches(':hover'),{message:'pointer reaches the progress control'})`)
   // A hover repaint has no completion event, so hold the "nothing moved"
   // invariant over a bounded window and catch a late repagination.
   await evaluate(`(async()=>{await hold(180,()=>{const s=inspect();return !s.mounted||(s.height===${before.height}&&s.label===${JSON.stringify(before.label)}&&s.scroll===${before.scroll})},'progress hover must not resize the reading viewport or change the page')})()`)
   const hovered=await evaluate('mountedInspect()')
   assert.equal(hovered.height,before.height,'progress hover must not resize reading viewport')
   assert.equal(hovered.label,before.label,'progress hover must not change page counts or position')
   assert.equal(hovered.scroll,before.scroll,'progress hover must not shift displayed text')
   assert.deepEqual(await evaluate('anchorVisible()'),originalText,'hover keeps the same glyph in the same place')
   await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:2,y:2})
   await evaluate(`(async()=>{await until(()=>!document.querySelector('.bs-progress').matches(':hover'),{message:'pointer leaves the progress control'});await hold(180,()=>{const s=inspect();return !s.mounted||JSON.stringify(s)===${JSON.stringify(beforeSignature)}},'leaving progress must preserve pagination')})()`)
   assert.deepEqual(await evaluate('mountedInspect()'),before,'leaving progress must preserve pagination')
  }
  await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9})
  await command('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9})
  await evaluate(`(async()=>{document.querySelector('.bs-progress').focus();await until(()=>document.activeElement===document.querySelector('.bs-progress'),{message:'progress receives keyboard focus'});await hold(200,()=>{const s=inspect();return !s.mounted||JSON.stringify(s)===${JSON.stringify(beforeSignature)}},'keyboard focus must preserve pagination')})()`)
  assert.deepEqual(await evaluate('mountedInspect()'),before,'keyboard focus must preserve pagination')
  assert.ok(Math.abs(track.bottom-track.shellBottom)<1,'progress lives at the bottom of the reader')
  assert.ok(await evaluate(`[...document.querySelectorAll('.bs-progress,.bs-progress-fill,.bs-progress-thumb')].every(n=>getComputedStyle(n).transitionDuration.split(',').every(v=>parseFloat(v)===0))`),'progress has no transition animations')
  await evaluate('document.activeElement.blur()')
 }
 await checkProgressGeometry()
 const rows=[]
 for(const margin of ['Standard','Compact','Fill']){
  await evaluate(`(async()=>{if(!document.querySelector('.bs-reader-settings'))click('readingSettings');segment('margin${margin}');await settled()})()`)
  for(const [width,height] of [[1200,850],[807,701],[511,600],[1049.5,810.5]]){
   await evaluate(`(async()=>{const root=document.getElementById('root');root.style.width='${width}px';root.style.height='${height}px';await settled()})()`)
   for(let turn=0;turn<3;turn++){
    const state=await evaluate('mountedInspect()');assert.deepEqual(state.leaks,[],`${margin} ${width}x${height} page ${turn}: no adjacent/partial lines`);assert.ok(state.visible>0)
    assert.ok(Math.abs(state.column+state.gap-state.width)<.1,'column + gap must equal actual reading viewport')
    assert.ok(Math.abs(state.scroll/state.width-Math.round(state.scroll/state.width))<.002,'page scroll must align with viewport')
    assert.equal(Number(state.label.match(/total=(\d+)/)?.[1]),Math.ceil((state.scrollWidth-1)/state.width),'hidden probe and visible chapter agree on page count')
    if(turn===0)rows.push({margin,width:state.width,height:state.height,page:state.label})
    await evaluate(`(async()=>{click('nextPage');await settled()})()`)
   }
  }
 }
 await evaluate(`(async()=>{segment('marginStandard');document.getElementById('root').style.width='1200px';await settled();click('nextPage');await settled()})()`)
 const anchor=await evaluate('capture()')
 for(const [width,height] of [[819,650],[1333,940],[611,777]]){
  await evaluate(`(async()=>{document.getElementById('root').style.width='${width}px';document.getElementById('root').style.height='${height}px';await settled()})()`)
  const result=await evaluate('anchorVisible()');assert.ok(result.visible,`same text anchor survives resize to ${width}x${height}: ${JSON.stringify(result)}`)
 }
 for(const action of ['fontLarger','fontLarger','fontLarger','toc','toc','fontSmaller','fontSmaller','fontSmaller']){
  await evaluate(`(async()=>{click('${action}');await settled()})()`)
  assert.ok((await evaluate('anchorVisible()')).visible,`reading anchor survives ${action}`)
  assert.deepEqual((await evaluate('mountedInspect()')).leaks,[],`page boundaries survive ${action}`)
 }
 const last=await evaluate(`(async()=>{document.querySelector('.bs-progress').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));await until(()=>atLastPage(),{message:'End reaches the last page'});return settled()})()`)
 assert.deepEqual(last.leaks,[],'last page remains aligned and clipped')
 assert.ok(/current=(\d+),total=\1/.test(last.label),'last page label reaches total')
 const tail=await evaluate(`(()=>{const f=document.querySelector('.bs-epub-frame'),d=f.contentDocument,w=f.contentWindow,r=d.createRange();r.selectNodeContents(d.querySelector('p:last-child').lastChild);const q=[...r.getClientRects()].at(-1);return q.left>=0&&q.right<=w.innerWidth+1&&q.bottom<=w.innerHeight+1})()`)
 assert.ok(tail,'final line is reachable, without clipping away text')
 // Auto spreads: actual width and font size choose columns; anchors survive both directions.
 await evaluate(`(async()=>{document.getElementById('root').style.width='1500px';document.getElementById('root').style.height='900px';segment('spreadAuto');await until(()=>{const s=inspect();return s.mounted&&s.columns===2},{message:'auto spread uses two columns at 1500px'});await settled();document.querySelector('.bs-progress').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));await until(()=>{const s=inspect();return s.mounted&&s.scroll===0},{message:'Home returns to the first spread'});click('nextPage');await settled()})()`)
 let dual=await evaluate('mountedInspect()');console.log('First dual spread',dual)
 assert.equal(dual.columns,2);assert.match(dual.label,/current=3,end=4/);assert.deepEqual(dual.leaks,[])
 await evaluate("click('dismiss')")
 await checkProgressGeometry()
 const dualAnchor=await evaluate('capture()')
 for(const width of [1000,1500,1100,1500]){
  await evaluate(`(async()=>{document.getElementById('root').style.width='${width}px';await settled()})()`)
  const state=await evaluate('mountedInspect()');assert.equal(state.columns,width===1500?2:1)
  const glyph=await evaluate('anchorVisible()');assert.ok(glyph.visible,`anchor at width ${width} on ${state.label}: ${JSON.stringify(glyph)}`);assert.deepEqual(state.leaks,[])
 }
 // Font 19 fits two 24em columns, font 25 does not at this actual width.
 await evaluate("click('readingSettings')")
 // Each click has an observable: the frame's base size must move by one step
 // before the next click, so no click is lost to a queued render.
 for(let i=0;i<6;i++)await evaluate(`(async()=>{const base=()=>Number(parseInt(document.querySelector('.bs-epub-frame').contentDocument.documentElement.style.getPropertyValue('--bb-font-size')));const before=base();click('fontLarger');await until(()=>base()>before,{message:'fontLarger raises the base size'})})()`)
 await evaluate('settled()');assert.equal((await evaluate('mountedInspect()')).columns,1);assert.ok((await evaluate('anchorVisible()')).visible)
 for(let i=0;i<6;i++)await evaluate(`(async()=>{const base=()=>Number(parseInt(document.querySelector('.bs-epub-frame').contentDocument.documentElement.style.getPropertyValue('--bb-font-size')));const before=base();click('fontSmaller');await until(()=>base()<before,{message:'fontSmaller lowers the base size'})})()`)
 await evaluate('settled()');assert.equal((await evaluate('mountedInspect()')).columns,2);assert.ok((await evaluate('anchorVisible()')).visible)
 for(const choice of ['spreadSingle','spreadAuto']){
  await evaluate(`(async()=>{segment('${choice}');await settled()})()`)
  assert.equal((await evaluate('mountedInspect()')).columns,choice==='spreadSingle'?1:2)
  assert.ok((await evaluate('anchorVisible()')).visible)
 }
 const tailParities=new Set()
 for(let height=810;height<=950 && tailParities.size<2;height+=11){
  const state=await evaluate(`(async()=>{document.getElementById('root').style.height='${height}px';await settled();document.querySelector('.bs-progress').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));await until(()=>atLastPage(),{message:'End reaches the last spread'});return settled()})()`)
  const total=Number(state.label.match(/total=(\d+)/)?.[1]);tailParities.add(total%2)
  assert.equal(state.columns,2);assert.deepEqual(state.leaks,[],'tail is aligned without neighboring fragments')
  assert.ok(Math.abs(state.scroll/state.width-Math.round(state.scroll/state.width))<.002,'odd tail must not clamp between spreads')
  assert.equal(state.padded,total%2===1,'only odd tails have a blank partner')
  assert.equal(Math.ceil((state.scrollWidth-1)/(state.width/2))-(state.padded?1:0),total,'blank tail excluded from total')
  assert.ok(await evaluate(`document.querySelector('button[title="nextPage"]').disabled`),'last spread disables next')
  assert.ok(await evaluate(`(()=>{const f=document.querySelector('.bs-epub-frame'),d=f.contentDocument,r=d.createRange();r.selectNodeContents(d.querySelector('p:last-child').lastChild);const q=[...r.getClientRects()].at(-1);return q.left>=0&&q.right<=f.contentWindow.innerWidth+1})()`),'last line visible')
  const before=state.label
  await evaluate(`(async()=>{remount();await until(()=>document.querySelector('.bs-epub-frame'));await settled()})()`)
  assert.equal((await evaluate('mountedInspect()')).label,before,'last spread restores after panel remount')
  await evaluate(`(async()=>{click('previousPage');await until(()=>label()!==${JSON.stringify(before)});click('nextPage');await settled()})()`)
  assert.equal((await evaluate('mountedInspect()')).label,before,'back/forward returns to same final spread')
 }
 assert.equal(tailParities.size,2,'exercise both odd and even chapter tails')
 const saved=await pollUntil(async()=>{
  const state=(await(await fetch(`${origin}/bookshelf/api/books/${book.id}/state`)).json()).state
  return state.settings.pageSpread==='auto'&&state.progress.scrollRatio===1?state:false
 },{message:'auto spread and last-page progress are persisted'})
 assert.equal(saved.settings.pageSpread,'auto');assert.equal(saved.progress.scrollRatio,1)
 await evaluate(`(async()=>{click('readingSettings');segment('spreadSingle');await until(()=>{const s=inspect();return s.mounted&&s.columns===1},{message:'single spread uses one column'});await settled();remount();await until(()=>document.querySelector('.bs-epub-frame'));await settled()})()`)
 assert.equal((await evaluate('mountedInspect()')).columns,1,'single-page preference persists after remount')
 await pollUntil(async()=>(await(await fetch(`${origin}/bookshelf/api/books/${book.id}/state`)).json()).state.settings.pageSpread==='single',{message:'single-page preference is persisted'})
 assert.equal((await(await fetch(`${origin}/bookshelf/api/books/${book.id}/state`)).json()).state.settings.pageSpread,'single')
 // Three short spine entries: one text page, an empty chapter, and another
 // text page. Each starts a fresh spread, without inventing numbered blanks.
 const shortArchive=zipSync({
  mimetype:[strToU8('application/epub+zip'),{level:0}],
  'META-INF/container.xml':strToU8('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
  'book.opf':strToU8('<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">short</dc:identifier><dc:title>Short</dc:title><dc:language>en</dc:language></metadata><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine></package>'),
  'a.xhtml':strToU8('<html><body><p>First short chapter.</p></body></html>'),
  'b.xhtml':strToU8('<html><body></body></html>'),
  'c.xhtml':strToU8('<html><body><p>Last short chapter.</p><table><tr>'+Array.from({length:20},()=>'<td style="white-space:nowrap">WideTableContent1234567890</td>').join('')+'</tr></table></body></html>')})
 const shortResponse=await fetch(`${origin}/bookshelf/api/books?name=short.epub&title=Short&format=epub`,{method:'POST',body:shortArchive});assert.equal(shortResponse.status,201)
 const shortBook=(await shortResponse.json()).book
 await fetch(`${origin}/bookshelf/api/books/${shortBook.id}/state`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({settings:{pageMode:'paged',pageSpread:'auto'}})})
 // The short book has three spine entries, so settled()'s single-chapter page
 // count check does not apply; its visible label is the observable to wait for.
 await evaluate(`(async()=>{click('back');remount();await until(()=>[...document.querySelectorAll('.bs-book-title')].some(n=>n.textContent==='Short'));const title=[...document.querySelectorAll('.bs-book-title')].find(n=>n.textContent==='Short');title.closest('.bs-card').querySelector('.bs-cover').click();await until(()=>document.querySelector('.bs-epub-frame'));await until(()=>label()==='pageOf(current=1,total=3)',{message:'the first short chapter is laid out'})})()`)
 for(const current of [1,2,3]){
  const state=await evaluate('mountedInspect()');assert.equal(state.columns,2);assert.equal(state.label,`pageOf(current=${current},total=3)`,'short/empty chapters count one real page each');assert.equal(state.scroll,0);assert.deepEqual(state.leaks,[])
  // An empty chapter has no text to settle on, so wait for its page label.
  if(current<3)await evaluate(`(async()=>{click('nextPage');await until(()=>label().includes('current=${current+1}'),{message:'advanced to short chapter ${current+1}'})})()`)
 }
 const shortState = await pollUntil(async()=>{
  const saved = await (await fetch(`${origin}/bookshelf/api/books/${shortBook.id}/state`)).json()
  return saved.state?.progress?.percent === 1 ? saved : false
 },{message:'the last short chapter completes the book'})
 assert.equal(shortState.state.progress.percent, 1, 'the single-page last chapter completes the book')
 assert.equal(shortState.state.progress.scrollRatio, 0, 'its saved location still refers to the start of that page')
 assert.ok(await evaluate(`(()=>{const table=document.querySelector('.bs-epub-frame').contentDocument.querySelector('.bb-table-wrap');return table.scrollWidth>table.clientWidth})()`),'wide table really overflows within its own scroller without adding pages')
 await evaluate(`(async()=>{click('previousPage');await until(()=>label()==='pageOf(current=2,total=3)',{message:'previous chapter restores the final spread'})})()`)
 assert.equal((await evaluate('mountedInspect()')).label,'pageOf(current=2,total=3)','previous chapter restores final spread')

 // The published 0.6.5 client saved a highlight on line 6 and a location at
 // the start of its second page (line 13). Restore the original on-disk entry
 // under the ID assigned to this import. The archive preserves locatorRevision.
 const legacyArchive = await readFile(new URL('./fixtures/epub-0.6.5.epub', import.meta.url))
 const legacyState = JSON.parse(await readFile(new URL('./fixtures/epub-0.6.5-state.json', import.meta.url), 'utf8'))
 const importedLegacy = await fetch(`${origin}/bookshelf/api/books?name=epub-0.6.5.epub&title=Fixed%20Lines&format=epub`, {
  method: 'POST', body: legacyArchive,
 })
 assert.equal(importedLegacy.status, 201)
 const { book: legacyBook } = await importedLegacy.json()
 const legacyBookUrl = `${origin}/bookshelf/api/books/${legacyBook.id}`
 const legacyFile = await fetch(`${legacyBookUrl}/file`)
 assert.equal(legacyFile.headers.get('X-Bookshelf-Source-Revision'), legacyState.progress.locatorRevision)
 await legacyFile.arrayBuffer()

 // The fixture is 30 fixed lines. Both fits below derive their target height
 // from the live frame's measured line box and page padding — the fixture's
 // 32px inline leading only becomes 38px because the reader scales it by its
 // 19px base size, so no px value may be assumed here.
 const LEGACY_LINES = 30
 async function fitLegacyLines(lines) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
   const metrics = await evaluate('mountedInspect()')
   assert.ok(metrics.lineHeight > 0 && metrics.padY > 0, 'legacy fixture line metrics are measurable')
   // A fifth of a line of slack keeps the last line inside the column without
   // pulling the next line across the break.
   const height = Math.round(metrics.padY + lines * metrics.lineHeight + Math.min(5, metrics.lineHeight / 4))
   await evaluate(`(async()=>{
     const root = document.getElementById('root')
     const frameHeight = () => document.querySelector('.bs-epub-frame')?.contentWindow?.innerHeight
     await until(() => Number.isFinite(frameHeight()),{message:'the legacy frame is measurable'})
     root.style.height = (root.getBoundingClientRect().height + ${height} - frameHeight()) + 'px'
     await until(() => Math.abs(frameHeight() - ${height}) <= 2)
   })()`)
   const fitted = await evaluate(`document.querySelector('.bs-epub-frame')?.contentWindow?.innerHeight`)
   if (Number.isFinite(fitted) && Math.abs(fitted - height) <= 2) return { height, lineHeight: metrics.lineHeight, padY: metrics.padY }
   // A setting applied between the measurement and the resize can move the
   // target by a pixel; one retry re-derives it from a fresh measurement.
  }
  throw Error('could not fit the legacy fixture to its measured height in two attempts')
 }
 async function openLegacyBook() {
  await evaluate(`(async()=>{
    remount()
    await until(()=>[...document.querySelectorAll('.bs-book-title')].some(node=>node.textContent==='Fixed Lines'))
    const title = [...document.querySelectorAll('.bs-book-title')].find(node=>node.textContent==='Fixed Lines')
    title.closest('.bs-card').querySelector('.bs-cover').click()
    await until(()=>document.querySelector('.bs-epub-frame')?.contentDocument?.getElementById('line13'))
    await settled()
  })()`)
 }
 async function legacyLinePage(id) {
  return evaluate(`(async()=>{
    await until(()=>document.querySelector('.bs-epub-frame')?.contentDocument?.getElementById(${JSON.stringify(id)}),{message:'the legacy line is mounted'})
    const frame = document.querySelector('.bs-epub-frame')
    const doc = frame.contentDocument
    const range = doc.createRange()
    range.selectNodeContents(doc.getElementById(${JSON.stringify(id)}))
    const rect = range.getBoundingClientRect()
    return Math.floor((rect.left + doc.body.scrollLeft) / frame.contentWindow.innerWidth) + 1
  })()`)
 }
 async function legacyLinePosition() {
  return evaluate(`(async()=>{
    await until(()=>document.querySelector('.bs-epub-frame')?.contentDocument?.getElementById('line13'),{message:'the legacy line is mounted'})
    const frame = document.querySelector('.bs-epub-frame')
    const doc = frame.contentDocument
    const range = doc.createRange()
    range.selectNodeContents(doc.getElementById('line13'))
    const rect = range.getBoundingClientRect()
    const width = frame.contentWindow.innerWidth
    return {
      chapterPage: Math.floor((rect.left + doc.body.scrollLeft) / width) + 1,
      visible: rect.width > 0 && rect.left >= -1 && rect.right <= width + 1 &&
        rect.top >= -1 && rect.bottom <= frame.contentWindow.innerHeight + 1,
    }
  })()`)
 }
 // The fit needs a live iframe, and the assertion open below must start from
 // the fixture's authored 13-line page, so open the book once to measure and
 // fit. That first open's saved progress is then replaced by the legacy state.
 await evaluate(`(async()=>{click('back');await until(()=>document.querySelector('.bs-shelf'))})()`)
 // The reader just unmounted: a snapshot taken across the reopen must report
 // the unmounted state instead of throwing from getComputedStyle.
 const afterBack=await evaluate('inspect()')
 assert.equal(afterBack.mounted,false,'inspect() after closing the reader reports unmounted')
 await openLegacyBook()
 const firstFit = await fitLegacyLines(13)
 await evaluate('settled()')
 await evaluate(`(async()=>{click('back');await until(()=>document.querySelector('.bs-shelf'))})()`)
 const stateFile = join(process.env.DSH_HOME, 'bookshelf', 'state.json')
 const persisted = JSON.parse(await readFile(stateFile, 'utf8'))
 const olderBookmarks = [
  { id: 'bm_old_ratio', label: 'Older ratio bookmark', format: 'epub', chapterIndex: 0, scrollRatio: 1, createdAt: 1 },
  { id: 'bm_old_anchor', label: 'Older anchor bookmark', format: 'epub', chapterIndex: 0, anchor: 'line4', scrollRatio: 1, createdAt: 2 },
 ]
 persisted.books[legacyBook.id] = { ...legacyState, bookmarks: olderBookmarks }
 await writeFile(stateFile, JSON.stringify(persisted))
 await openLegacyBook()
 const beforeReflow = await evaluate('mountedInspect()')
 // Page count derived from the measurement, never from a literal 3: 13 lines
 // per page means ceil(30 / 13) pages for this 30-line fixture.
 const linesPerPage = Math.max(1, Math.floor(beforeReflow.contentHeight / beforeReflow.lineHeight))
 const legacyTotal = Math.ceil(LEGACY_LINES / linesPerPage)
 console.log('Legacy fixture geometry', { lineHeight: beforeReflow.lineHeight, padY: beforeReflow.padY, linesPerPage, total: legacyTotal, firstFit })
 assert.equal(beforeReflow.label, `pageOf(current=1,total=${legacyTotal})`, 'the 0.6.5 locator takes precedence over its old page ratio')
 // "Line 13 straddles the break": when 13 lines fit it is the last line of
 // page 1 and line 14 starts page 2; this is the property, not the page count.
 assert.equal(await legacyLinePage('line13'), 1, 'line 13 is the last line of page 1 when 13 lines fit')
 assert.equal(await legacyLinePage('line14'), 2, 'the page break sits between line 13 and line 14')
 assert.deepEqual(await legacyLinePosition(), { chapterPage: 1, visible: true })
 await fitLegacyLines(12)
 const afterReflow = await evaluate('settled()')
 assert.equal(afterReflow.label.match(/total=(\d+)/)[1], String(legacyTotal), 'reflow must keep the same total page count')
 assert.equal(await legacyLinePage('line12'), 1, 'with 12 lines fitted, line 12 still ends page 1')
 assert.equal(await legacyLinePage('line13'), 2, 'line 13 now starts page 2, so the page break moved under it')
 const shiftedLine = await legacyLinePosition()
 assert.equal(shiftedLine.chapterPage, 2, 'line 13 must move across a page boundary in the fixture')
 assert.equal(shiftedLine.visible, true, 'reflow must follow line 13 onto page 2 despite the unchanged total')
 assert.equal(afterReflow.label, `pageOf(current=2,total=${legacyTotal})`)
 await evaluate(`(async()=>{click('back');await until(()=>document.querySelector('.bs-shelf'))})()`)
 const savedLegacy = (await (await fetch(`${legacyBookUrl}/state`)).json()).state
 assert.equal(savedLegacy.progress.pageLocator, legacyState.progress.pageLocator)
 assert.deepEqual(savedLegacy.annotations, legacyState.annotations)
 await openLegacyBook()
 assert.deepEqual(await legacyLinePosition(), { chapterPage: 2, visible: true }, 'the same line survives reopening')
 const openedMark = await evaluate(`(async()=>{
   if (!document.querySelectorAll('.bs-aside-tab')[1]) click('toc')
   await until(()=>document.querySelectorAll('.bs-aside-tab')[1])
   document.querySelectorAll('.bs-aside-tab')[1].click()
   const mark = () => document.querySelector('.bs-reading-row[data-kind="highlight"] .bs-reading-main')
   await until(mark)
   mark().click()
   await settled()
   const frame = document.querySelector('.bs-epub-frame')
   const ranges = [...frame.contentWindow.CSS.highlights.values()].flatMap(layer => [...layer])
   const range = ranges.find(item => item.startContainer.parentElement.id === 'line6')
   const rect = range?.getBoundingClientRect()
   return {
     label: label(), quote: range?.toString(), visible: Boolean(rect && rect.width > 0 &&
       rect.left >= -1 && rect.right <= frame.contentWindow.innerWidth + 1 &&
       rect.top >= -1 && rect.bottom <= frame.contentWindow.innerHeight + 1),
   }
 })()`)
 assert.deepEqual(openedMark, { label: `pageOf(current=1,total=${legacyTotal})`, quote: legacyState.annotations[0].quote, visible: true })
 console.log('PASS: 0.6.5 locator and highlight, including a measurement-derived reflow that moves line 13 from page 1 to page 2')

 async function openMarks() {
  await evaluate(`(async()=>{
    if (!document.querySelectorAll('.bs-aside-tab')[1]) click('toc')
    await until(()=>document.querySelectorAll('.bs-aside-tab')[1])
    document.querySelectorAll('.bs-aside-tab')[1].click()
    await until(()=>document.querySelectorAll('.bs-reading-row').length===4)
  })()`)
 }
 async function selectMark(title) {
  await evaluate(`(async()=>{
    const rows = [...document.querySelectorAll('.bs-reading-main')]
    const mark = rows.find(row=>row.title===${JSON.stringify(title)})
    if (!mark) throw Error('Missing bookmark '+${JSON.stringify(title)})
    mark.click()
    await settled()
  })()`)
 }
 await evaluate(`(async()=>{click('nextPage');await settled();click('addBookmark')})()`)
 assert.deepEqual(await legacyLinePosition(), { chapterPage: 2, visible: true }, 'bookmark was created on the second page at line 13')
 await openMarks()
 const markLabels = () => evaluate(`[...document.querySelectorAll('.bs-reading-label')].map(node=>node.textContent)`)
 const [oldAnchor, earlyHighlight, newBookmark, oldRatio] = await markLabels()
 const expectedOrder = ['Older anchor bookmark', legacyState.annotations[0].quote, newBookmark, 'Older ratio bookmark']
 assert.deepEqual([oldAnchor, earlyHighlight, newBookmark, oldRatio], expectedOrder)

 await evaluate(`(async()=>{
    click('readingSettings')
    const select = document.querySelector('.bs-reader-settings select[aria-label="fontFamily"]')
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select,'preset:mono')
    select.dispatchEvent(new Event('change',{bubbles:true}))
    click('dismiss')
    await until(()=>{
      const view = document.querySelector('.bs-epub-frame').contentWindow
      return view.getComputedStyle(view.document.getElementById('line13')).fontFamily.includes('monospace')
    })
  })()`)
 await fitLegacyLines(13)
 await selectMark('Older ratio bookmark')
 assert.equal(await evaluate('label()'), `pageOf(current=3,total=${legacyTotal})`, 'old ratio bookmark retains its jump')
 assert.equal((await legacyLinePosition()).visible, false)
 await selectMark(newBookmark)
 assert.deepEqual(await legacyLinePosition(), { chapterPage: 1, visible: true }, 'the new bookmark follows the passage after font change and reflow')
 assert.ok(await evaluate(`Boolean(document.querySelector('button[title="removeBookmark"]'))`), 'the original text shows the bookmarked toolbar state')
 await evaluate(`(async()=>{click('nextPage');await settled()})()`)
 assert.equal(await evaluate('label()'), `pageOf(current=2,total=${legacyTotal})`)
 assert.ok(await evaluate(`Boolean(document.querySelector('button[title="addBookmark"]'))`), 'the old page number is no longer marked')
 await selectMark('Older anchor bookmark')
 assert.equal(await evaluate('label()'), `pageOf(current=1,total=${legacyTotal})`, 'old directory anchor takes precedence over its ratio')
 assert.deepEqual(await markLabels(), expectedOrder)

 async function chooseSpread(preference, columns) {
  await evaluate(`(async()=>{
    click('readingSettings')
    segment(${JSON.stringify(preference)})
    click('dismiss')
    await settled()
  })()`)
  assert.equal((await evaluate('mountedInspect()')).columns, columns)
 }
 await chooseSpread('spreadAuto', 2)
 await selectMark('Older ratio bookmark')
 assert.equal((await legacyLinePosition()).visible, false)
 await selectMark(newBookmark)
 assert.equal((await legacyLinePosition()).visible, true, 'the new bookmark jumps back to the text in a two-page spread')
 assert.deepEqual(await markLabels(), expectedOrder)
 await chooseSpread('spreadSingle', 1)
 await selectMark('Older ratio bookmark')
 await evaluate(`(async()=>{click('back');await until(()=>document.querySelector('.bs-shelf'))})()`)
 const bookAfterReflow = (await (await fetch(`${legacyBookUrl}/state`)).json()).state
 const savedBookmark = bookAfterReflow.bookmarks.find(bookmark => bookmark.label === newBookmark)
 assert.equal(savedBookmark.pageLocator, legacyState.progress.pageLocator)
 assert.equal(savedBookmark.locatorRevision, legacyState.progress.locatorRevision)
 assert.equal(savedBookmark.chapterPath, legacyState.progress.chapterPath)
 assert.ok(Number.isSafeInteger(savedBookmark.textOffset) && savedBookmark.textOffset > legacyState.annotations[0].start)
 assert.deepEqual(bookAfterReflow.bookmarks.filter(bookmark => bookmark.id !== savedBookmark.id), olderBookmarks)
 await openLegacyBook()
 await openMarks()
 assert.deepEqual(await markLabels(), expectedOrder)
 assert.equal((await legacyLinePosition()).visible, false)
 await selectMark(newBookmark)
 assert.deepEqual(await legacyLinePosition(), { chapterPage: 1, visible: true }, 'the new bookmark still jumps to the original text after reopening')
 console.log('PASS: exact bookmark jumping and mixed reading order after changing font, toggling spreads and reopening; legacy ratio and anchor still work')
 assert.deepEqual(await evaluate('errors'),[])
 console.log(JSON.stringify({matrix:rows,anchor,dualAnchor,tailParities:[...tailParities],lastPage:last.label,errors:[]},null,2));console.log('PASS: single/dual geometry, typography, reflow, tail counts and persistence')
} finally {
 socket?.close()
 if(chrome&&chrome.exitCode===null){const exited=once(chrome,'exit');chrome.kill('SIGTERM');await exited}
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}
 assert.equal(await realpath(temporary),ownedPath);await rm(ownedPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

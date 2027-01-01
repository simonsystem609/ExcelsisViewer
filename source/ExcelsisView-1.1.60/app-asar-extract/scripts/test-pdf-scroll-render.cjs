// Hidden real renderer; synthetic PDF only. Sheets scrolled into view must
// render after a zoom, a live wheel zoom or a resize replaced the observers,
// and after fast scrolling passed over pages that were still queued.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const project=path.resolve(__dirname,'..');
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  const child=require('node:child_process').spawn(require('electron'),[__filename,...process.argv.slice(2)],{cwd:project,windowsHide:true,stdio:'inherit',env});
  child.on('exit',code=>process.exitCode=code??1);
}else run().catch(error=>{console.error(error);require('electron').app.exit(1);});
async function run(){
  const {app,BrowserWindow}=require('electron');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'excelsis-pdf-scroll-'));
  app.setPath('appData',path.join(root,'profile'));app.setAppPath(project);
  const Module=require('node:module'),main=new Module(path.join(project,'main.cjs'),module);
  main.filename=path.join(project,'main.cjs');main.paths=Module._nodeModulePaths(project);
  main._compile(fs.readFileSync(main.filename,'utf8').replaceAll('new BrowserWindow({','new BrowserWindow({ show:false,')
    .replaceAll('webPreferences: {','webPreferences: { offscreen: true,')
    .replaceAll('findOpenArgs(process.argv.slice(1))','findOpenArgs([])')
    +'\nmodule.exports.__test={create3dPdfWindow,fileSetForFile,viewerWorkspaces};',main.filename);
  const {PDFDocument}=require('pdf-lib');
  const doc=await PDFDocument.create();
  for(let i=1;i<=40;i++)doc.addPage([500,700]).drawText(`SHEET ${i}`,{x:60,y:600,size:40});
  const file=path.join(root,'Scroll.pdf');fs.writeFileSync(file,await doc.save());
  const api=main.exports.__test,delay=ms=>new Promise(r=>setTimeout(r,ms));
  async function wait(check,label,ms=8000){const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await delay(50);}throw Error('Timeout: '+label);}
  await app.whenReady();await wait(()=>BrowserWindow.getAllWindows().length,'launcher',20000);BrowserWindow.getAllWindows().forEach(w=>w.hide());
  const handle=api.create3dPdfWindow(await api.fileSetForFile(file,'3dpdf'));
  const native=handle.nativeWindow||handle;handle.webContents.setBackgroundThrottling(false);
  const entry=api.viewerWorkspaces.getState(native.webContents).folders.flatMap(f=>f.files).find(f=>f.path===file);
  await api.viewerWorkspaces.action(native.webContents,'select',entry.id);
  const ev=code=>handle.webContents.executeJavaScript(code);
  const drawn=n=>ev(`!!document.querySelector('.pdf-page[data-page="${n}"] .pdf-page-loading')?.hidden`);
  const show=n=>ev(`(()=>{const s=document.getElementById('pdfScroller'),p=document.querySelector('.pdf-page[data-page="${n}"]');s.scrollTop+=p.getBoundingClientRect().top-s.getBoundingClientRect().top;return true})()`);
  await wait(()=>ev("document.querySelectorAll('.pdf-page').length===40"),'all sheets laid out',20000);
  await wait(()=>drawn(1),'first sheet',20000);await wait(()=>drawn(2),'second sheet',20000);

  assert.equal(await drawn(12),false,'Sheet 12 starts undrawn');
  await ev("(()=>{const z=document.getElementById('pdfZoom');z.value='1';z.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
  await delay(250);await show(12);await wait(()=>drawn(12),'sheet 12 stays blank after a zoom change');

  await ev("(()=>{const s=document.getElementById('pdfScroller'),r=s.getBoundingClientRect();s.dispatchEvent(new WheelEvent('wheel',{deltaY:120,ctrlKey:true,bubbles:true,cancelable:true,clientX:r.left+80,clientY:r.top+80}));return true})()");
  await delay(400);assert.equal(await drawn(22),false,'Sheet 22 starts undrawn');
  await show(22);await wait(()=>drawn(22),'sheet 22 stays blank after wheel zoom');

  // Fast scrolling: passed sheets give up their turn but draw when revisited.
  for(let n=24;n<=39;n++){await show(n);await delay(15);}
  await show(40);await wait(()=>drawn(40),'last sheet after fast scrolling');
  for(const n of [26,31,36]){await show(n);await wait(()=>drawn(n),`revisited sheet ${n}`);}
  const visible=await ev(`(()=>{const s=document.getElementById('pdfScroller').getBoundingClientRect();return [...document.querySelectorAll('.pdf-page')].filter(p=>{const r=p.getBoundingClientRect();return r.bottom>s.top&&r.top<s.bottom}).map(p=>p.querySelector('.pdf-page-loading').hidden)})()`);
  assert(visible.length&&visible.every(Boolean),'No visible sheet is left as a page-number placeholder');
  console.log(JSON.stringify({passed:true,zoomThenScroll:true,wheelZoomThenScroll:true,fastScroll:true,revisited:true,evidence:root}));
  app.exit(0);
}

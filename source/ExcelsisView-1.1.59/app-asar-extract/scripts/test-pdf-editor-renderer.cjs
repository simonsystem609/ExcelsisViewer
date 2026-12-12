// Hidden real renderer; synthetic default and optional owner-authorized PDF
// samples passed on the command line. Never saves to a sample's original path.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const project=path.resolve(__dirname,'..');
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  const child=require('node:child_process').spawn(require('electron'),[__filename,...process.argv.slice(2)],{cwd:project,windowsHide:true,stdio:'inherit',env});
  child.on('exit',code=>process.exitCode=code??1);
}else run().catch(error=>{console.error(error);require('electron').app.exit(1);});
async function run(){
  const {app,BrowserWindow}=require('electron');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'excelsis-pdf-editor-'));
  app.setPath('appData',path.join(root,'profile'));app.setAppPath(project);
  const Module=require('node:module'),main=new Module(path.join(project,'main.cjs'),module);
  main.filename=path.join(project,'main.cjs');main.paths=Module._nodeModulePaths(project);
  const editorPath=path.join(project,'modules/3dpdf/pdf-editor.mjs');
  const marker='  return {\n    attachEntry:';
  const instrumented=fs.readFileSync(editorPath,'utf8').replace(marker,
    '  globalThis.__editorTest={entries:()=>getEntries(),selected:()=>selectedObject,objects:()=>[...objects.values()],pending:()=>!!pendingInlineEdit,materializeNative,resolveItem,selectObject,beginRewriteText,editTextRegion,exportBytes,setReadOnly,openProperties,clipboard,cutSelection};\n'+marker);
  assert(instrumented.includes('__editorTest'));
  const mainSource=fs.readFileSync(main.filename,'utf8').replaceAll('new BrowserWindow({','new BrowserWindow({ show:false,')
    .replaceAll('webPreferences: {','webPreferences: { offscreen: true,')
    .replaceAll('findOpenArgs(process.argv.slice(1))', 'findOpenArgs([])')
    .replace('const body = await fs.readFile(requestedPath);',`let body=await fs.readFile(requestedPath);if(requestedPath===${JSON.stringify(editorPath)})body=Buffer.from(${JSON.stringify(instrumented)});`)
    .replace('"Content-Length": String(stat.size)','"Content-Length": String(body.length)')
    .replace('const codexOcr = createPdfCodexOcr({ app });', `const codexOcrRequests=[];
const codexOcr={
  status:()=>({configured:true}),
  recognize:(event,bytes)=>{
    if(bytes[0]!==137||bytes[1]!==80)throw Error("Expected a page PNG");
    codexOcrRequests.push(bytes.byteLength);
    return {words:[
      {text:"REMOTE",left:600,top:650,width:155,height:32,confidence:100},
      {text:"WORDS",left:770,top:650,width:160,height:32,confidence:100}
    ]};
  },
  cancel:()=>({ok:true}),
};`);
  main._compile(mainSource+'\nmodule.exports.__test={create3dPdfWindow,fileSetForFile,viewerWorkspaces,batchPrintJobs,codexOcrRequests};',main.filename);
  const {PDFDocument,rgb,PDFOperator,PDFNumber,PDFName,PDFHexString,degrees}=require('pdf-lib');
  const doc=await PDFDocument.create(),page=doc.addPage([400,500]);
  doc.registerFontkit(require('@pdf-lib/fontkit'));
  const subset=await doc.embedFont(fs.readFileSync(path.join(project,'modules/3dpdf/vendor/pdf-edit/fonts/LiberationSans-Regular.ttf')),{subset:true});
  const fontKey=page.node.newFontDictionary('TestSubset',subset.ref);
  for(let index=0;index<8;index++)page.pushOperators(
    PDFOperator.of('BT'),PDFOperator.of('Tf',[fontKey,PDFNumber.of(8)]),
    PDFOperator.of('Tm',[1,0,0,1,40,370-index*12].map(PDFNumber.of)),
    PDFOperator.of('Tj',[subset.encodeText('OPTIMIZED')]),PDFOperator.of('ET'));
  for(let index=0;index<4;index++)page.pushOperators(PDFOperator.of('q'),
    PDFOperator.of('cm',[1,0,0,1,200+index*20,150].map(PDFNumber.of)),
    PDFOperator.of('re',[0,0,5,5].map(PDFNumber.of)),PDFOperator.of('f'),PDFOperator.of('Q'));
  page.drawText('ALUMINIUM',{x:40,y:420,size:16,font:subset});
  page.drawText('NEIGHBOR',{x:230,y:420,size:16});
  page.drawRectangle({x:40,y:40,width:130,height:40,color:rgb(.2,.4,.8)});
  const file=path.join(root,'Synthetic.pdf');fs.writeFileSync(file,await doc.save());
  const api=main.exports.__test,delay=ms=>new Promise(r=>setTimeout(r,ms));
  async function wait(check,label){const end=Date.now()+30000;while(Date.now()<end){if(await check())return;await delay(70);}throw Error('Timeout: '+label);}
  await app.whenReady();await wait(()=>BrowserWindow.getAllWindows().length,'launcher');BrowserWindow.getAllWindows().forEach(w=>w.hide());
  let nativeWindow;
  async function open(file){
    const handle=api.create3dPdfWindow(await api.fileSetForFile(file,'3dpdf'));
    handle.webContents.on('console-message',details=>{if(details.level==='error'||details.level===3)console.error('PDF renderer:',details.message);});
    nativeWindow ||= handle.nativeWindow||handle;handle.webContents.setBackgroundThrottling(false);
    const snapshot=api.viewerWorkspaces.getState(nativeWindow.webContents);
    const entry=snapshot.folders.flatMap(f=>f.files).find(f=>f.path===file);
    await api.viewerWorkspaces.action(nativeWindow.webContents,'select',entry.id);
    try { await wait(()=>handle.webContents.executeJavaScript('!!globalThis.__editorTest?.entries().some(e=>e.nativeObjects?.length)&&!globalThis.excelsisDocumentSession.status().busy'), 'native objects'); }
    catch(error){console.error(await handle.webContents.executeJavaScript("({status:document.getElementById('stats')?.textContent,debug:!!globalThis.__editorTest,session:globalThis.excelsisDocumentSession?.status()})"));throw error;}
    return handle;
  }
  const win=await open(file),evaluate=code=>win.webContents.executeJavaScript(code);
  const click=id=>evaluate(`document.getElementById(${JSON.stringify(id)}).click();true`);
  async function rewrite(handle,needle,text,{earlyFirst=false}={}){
    const wc=handle.webContents,ev=code=>wc.executeJavaScript(code);
    const point=await ev(`(()=>{const n=__editorTest.entries()[0].nativeObjects.find(n=>n.kind==='text'&&n.text.includes(${JSON.stringify(needle)}));if(!n)throw Error('Native label not found');const s=document.getElementById('pdfScroller'),f=s.getBoundingClientRect(),b=n.bounds,[x,y]=n.entry.displayViewport.convertToViewportPoint(b.x+b.width/2,b.y+b.height/2);let r=n.entry.pageSurface.getBoundingClientRect();s.scrollTop+=r.top+y-(f.top+f.height/2);s.scrollLeft+=r.left+x-(f.left+f.width/2);r=n.entry.pageSurface.getBoundingClientRect();return{x:Math.round(r.left+x),y:Math.round(r.top+y)}})()`);
    wc.focus();for(const clickCount of [1,2]){wc.sendInputEvent({type:'mouseDown',button:'left',clickCount,...point});wc.sendInputEvent({type:'mouseUp',button:'left',clickCount,...point});}
    if(earlyFirst){await wait(()=>ev('__editorTest.pending()||!!document.querySelector(".pdf-inline-text-editor")'),'double click accepted');wc.sendInputEvent({type:'keyDown',keyCode:text[0],modifiers:['shift']});wc.sendInputEvent({type:'keyUp',keyCode:text[0],modifiers:['shift']});}
    await wait(()=>ev('!!document.querySelector(".pdf-inline-text-editor")'),'in-place editor');
    const already=await ev('document.querySelector(".pdf-inline-text-editor").value');
    for(const key of text.slice(earlyFirst&&already===text[0]?1:0))wc.sendInputEvent({type:'char',keyCode:key});
    wc.sendInputEvent({type:'keyDown',keyCode:'ENTER'});wc.sendInputEvent({type:'keyUp',keyCode:'ENTER'});
    await wait(()=>ev('!document.querySelector(".pdf-inline-text-editor")'),'committed inline edit');
    assert.equal(await ev('__editorTest.selected().text'),text);
    assert.equal(await ev('__editorTest.selected().useNativeFont'),false,'Edited Unicode must not use a PDF.js remapped subset font');
    const patchInk=await ev(`(async()=>{const o=__editorTest.selected();if(!o.patchDataUrl){if(!o.native.paintRecords?.length)throw Error("Text has no safe paint occurrence");return 0;}const im=new Image();im.src=o.patchDataUrl;await im.decode();const c=document.createElement('canvas');c.width=im.width;c.height=im.height;const ctx=c.getContext('2d');ctx.drawImage(im,0,0);const d=ctx.getImageData(0,0,c.width,c.height).data;let ink=0;for(let i=0;i<d.length;i+=4)if(d[i]<220||d[i+1]<220||d[i+2]<220)ink++;return ink})()`);
    if(!process.argv.slice(2).some(s=>/\.pdf$/i.test(s)))assert(patchInk<5,`Original glyph pixels remain in the replacement background: ${patchInk}`);
  }
  await rewrite(win,'ALUMINIUM','S235',{earlyFirst:true});
  assert.equal(await evaluate('__editorTest.entries()[0].nativeObjects.filter(n=>n.kind==="text"&&n.text.includes("NEIGHBOR")).length'),1,'A separate nearby label stays separate');
  assert(await evaluate('document.getElementById("pdfSelectionProperties").hidden && !document.getElementById("pdfTextMode").hidden && !document.getElementById("pdfObjectsMode").hidden'),'The properties panel stays closed and both modes remain visible');
  await evaluate('__editorTest.openProperties();true');
  await evaluate(`(()=>{const input=document.getElementById('pdfObjectText');input.focus();input.value='CHANGED TEXT';input.setSelectionRange(3,3);input.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  assert.equal(await evaluate("document.getElementById('pdfObjectText').selectionStart"),3,'Typing does not reset the caret');
  const anchor=await evaluate('(()=>{const o=__editorTest.selected();return [o.bounds.x+o.textInsetX,o.bounds.y+o.bounds.height-o.baselineOffset]})()');
  await evaluate(`(()=>{const input=document.getElementById('pdfFontSize');input.focus();input.value='18.25';input.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  assert.equal(await evaluate("document.getElementById('pdfFontSize').value"),'18.25');
  assert.deepEqual(await evaluate('(()=>{const o=__editorTest.selected();return [o.bounds.x+o.textInsetX,o.bounds.y+o.bounds.height-o.baselineOffset]})()'),anchor,'Size changes preserve the baseline');
  await evaluate(`(()=>{const input=document.getElementById('pdfFontSize');input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  assert.equal(await evaluate('__editorTest.selected().fontSize'),18.25,'An incomplete number does not change the font size');
  await evaluate(`(()=>{const input=document.getElementById('pdfFontSize');input.value='18.25';input.blur();const c=document.getElementById('pdfObjectColor');c.focus();c.value='#2255cc';c.dispatchEvent(new Event('input',{bubbles:true}));c.blur();return true})()`);
  assert.equal(await evaluate('__editorTest.selected().color'),'#2255cc');
  assert.equal(await evaluate("document.getElementById('pdfSelectionProperties').hidden"),false);
  await click('pdfCloseProperties');
  async function draw(tool,x,y,w,h){
    await click("pdfObjectsMode");
    await click(tool);
    await evaluate(`(()=>{const e=__editorTest.entries()[0],layer=e.editorLayer,v=e.displayViewport,r=layer.getBoundingClientRect();layer.setPointerCapture=()=>{};layer.hasPointerCapture=()=>false;const a=v.convertToViewportPoint(${x},${y}),b=v.convertToViewportPoint(${x+w},${y+h});for(const [type,p]of [['pointerdown',a],['pointermove',b],['pointerup',b]])layer.dispatchEvent(new PointerEvent(type,{bubbles:true,button:0,pointerId:9,clientX:r.left+p[0],clientY:r.top+p[1]}));return true})()`);
  }
  await draw('pdfAddRectangle',220,300,80,40);
  assert.equal(await evaluate('__editorTest.selected().shape'),'rectangle');
  await evaluate(`(()=>{const f=document.getElementById('pdfShapeFill');f.checked=true;f.dispatchEvent(new Event('change',{bubbles:true}));const c=document.getElementById('pdfObjectColor');c.value='#20aa55';c.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  assert.equal(await evaluate('__editorTest.selected().filled'),true);
  assert.equal(await evaluate('__editorTest.selected().color'),'#20aa55');
  await draw('pdfAddEllipse',220,220,80,50);assert.equal(await evaluate('__editorTest.selected().shape'),'ellipse');
  await draw('pdfWhiteout',38,38,135,45);assert.equal(await evaluate('__editorTest.selected().kind'),'whiteout');
  assert.equal(await evaluate("document.getElementById('pdfObjectOpacity').disabled"),true);
  const count=await evaluate('__editorTest.objects().filter(o=>!o.removed).length');
  await click('pdfUndo');assert.equal(await evaluate('__editorTest.objects().filter(o=>!o.removed).length'),count-1);
  await click('pdfRedo');assert.equal(await evaluate('__editorTest.objects().filter(o=>!o.removed).length'),count);
  await evaluate('__editorTest.setReadOnly(true);true');
  assert(await evaluate("['pdfAddText','pdfAddRectangle','pdfAddEllipse','pdfWhiteout'].every(id=>document.getElementById(id).disabled)"));
  await evaluate('__editorTest.setReadOnly(false);true');
  async function exportCopy(handle,name){
    const encoded=await handle.webContents.executeJavaScript(`(async()=>{const bytes=await __editorTest.exportBytes();let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(text)})()`);
    const output=path.join(root,name);fs.writeFileSync(output,Buffer.from(encoded,'base64'));return output;
  }
  const output=await exportCopy(win,'Edited.pdf');
  await click('pdfRotate');await click('pdfPrint');
  await wait(()=>api.batchPrintJobs.size===1,'in-app edited print preview');
  const printJob=[...api.batchPrintJobs.values()][0],printed=await PDFDocument.load(printJob.files[0].bytes);
  assert.equal(printed.getPage(0).getRotation().angle,90,'In-app Print includes view rotation');
  const printBytes=[...printJob.files[0].bytes];
  const printText=await evaluate(`(async()=>{const p=await import('./vendor/pdfjs/pdf.min.mjs');const t=p.getDocument({data:new Uint8Array(${JSON.stringify(printBytes)}),isEvalSupported:false});const d=await t.promise;try{return(await(await d.getPage(1)).getTextContent()).items.map(i=>i.str).join(' ')}finally{await t.destroy()}})()`);
  assert.match(printText,/CHANGED TEXT/);assert.doesNotMatch(printText,/ALUMINIUM/);
  BrowserWindow.getAllWindows().filter(w=>w.excelsisModuleName==='batch-print').forEach(w=>w.destroy());
  for(let i=0;i<3;i++)await click('pdfRotate');
  const extracted=await evaluate(`(async()=>{const p=await import('./vendor/pdfjs/pdf.min.mjs');const t=p.getDocument({data:new Uint8Array(${JSON.stringify([...fs.readFileSync(output)])}),isEvalSupported:false});const d=await t.promise;try{return(await(await d.getPage(1)).getTextContent()).items.map(i=>i.str).join(' ')}finally{await t.destroy()}})()`);
  assert.match(extracted,/CHANGED TEXT/);assert.doesNotMatch(extracted,/ALUMINIUM/);assert.match(extracted,/NEIGHBOR/);
  await click('pdfTextMode');
  await evaluate('__editorTest.selectObject(__editorTest.objects().find(o=>o.kind==="text"));true');
  await wait(()=>evaluate('!globalThis.excelsisDocumentSession.status().busy'), 'idle editor before screenshot');
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await delay(180);
  const frame=await win.webContents.capturePage(undefined,{stayHidden:true});fs.writeFileSync(path.join(root,'editor-ui.png'),frame.toPNG());
  const reopened=await open(output);
  assert(await reopened.webContents.executeJavaScript(`["CHANGED","TEXT"].every(word=>__editorTest.entries()[0].nativeObjects.some(item=>item.text===word))`),
    "Words in a text run have independent targets after reopening");
  await rewrite(reopened,'CHANGED','CHANGED');
  assert.equal(await reopened.webContents.executeJavaScript('globalThis.excelsisDocumentSession.status().dirty'),false,
    "Re-entering the same word does not change font pixels or mark the PDF dirty");
  const unchanged=await exportCopy(reopened,'Same text.pdf');
  assert(fs.readFileSync(unchanged).equals(fs.readFileSync(output)));
  const grouped=await reopened.webContents.executeJavaScript(`(async()=>{
    const e=__editorTest.entries()[0];
    const [a,b]=["CHANGED","TEXT"].map(text=>e.nativeObjects.find(item=>item.text===text).bounds);
    const x=Math.min(a.x,b.x),y=Math.min(a.y,b.y),right=Math.max(a.x+a.width,b.x+b.width),top=Math.max(a.y+a.height,b.y+b.height);
    await __editorTest.editTextRegion(e,{x:x-.5,y:y-.5,width:right-x+1,height:top-y+1});
    return document.querySelector(".pdf-inline-text-editor")?.value;
  })()`);
  assert.equal(grouped,"CHANGED TEXT","A rectangular text selection presents a single field");
  await reopened.webContents.executeJavaScript(`document.querySelector(".pdf-inline-text-editor").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));true`);
  const rect=await reopened.webContents.executeJavaScript(`(()=>{
    const e=__editorTest.entries()[0],r=e.pageSurface.getBoundingClientRect();
    const [a,b]=["CHANGED","TEXT"].map(text=>e.nativeObjects.find(n=>n.text===text).bounds);
    const point=(x,y)=>{const [u,v]=e.displayViewport.convertToViewportPoint(x,y);return {x:Math.round(r.left+u),y:Math.round(r.top+v)}};
    return [point(a.x-4,a.y+a.height+4),point(b.x+b.width+4,b.y-4)];
  })()`);
  const pointer=(type,p)=>reopened.webContents.sendInputEvent({type,...p,button:"left",clickCount:1});
  pointer("mouseMove",rect[0]);pointer("mouseDown",rect[0]);pointer("mouseMove",rect[1]);pointer("mouseUp",rect[1]);
  await wait(()=>reopened.webContents.executeJavaScript('document.querySelector(".pdf-inline-text-editor")?.value==="CHANGED TEXT"'),
    "dragging in Text mode groups previously selected words");
  assert(await reopened.webContents.executeJavaScript('!document.querySelector(".pdf-layer-badge,.pdf-target-outline")'),"Area editor suppresses nearby boxes and numbers");
  await reopened.webContents.executeJavaScript(`document.querySelector(".pdf-inline-text-editor").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));true`);
  assert.equal(await reopened.webContents.executeJavaScript("globalThis.excelsisDocumentSession.status().dirty"),false);
  const regionEval=code=>reopened.webContents.executeJavaScript(code);
  const rightBox=async(reverse=false)=>{
    const [start,end]=reverse?[rect[1],rect[0]]:rect;
    const right=(type,point)=>reopened.webContents.sendInputEvent({type,...point,button:"right",clickCount:1,
      modifiers:type==="mouseMove"?["rightButtonDown"]:[]});
    right("mouseDown",start);right("mouseMove",end);
    await wait(()=>regionEval('!!document.querySelector(".pdf-region-selection") && !document.querySelector(".pdf-target-outline,.pdf-layer-badge")'),"right-drag suppresses hover");
    right("mouseUp",end);
    await wait(()=>regionEval('!pdfObjectMenu.hidden && pdfObjectMenu.innerText.includes("Recognize together")'),"area menu on release");
    assert.deepEqual(await regionEval('[...pdfObjectMenu.querySelectorAll("button:enabled")].map(b=>b.textContent)'),["Recognize together","Move","Delete"]);
    assert(!await regionEval('!!document.querySelector(".pdf-inline-text-editor")'),"no premature rewrite");
  };
  const chooseArea=action=>regionEval(`[...pdfObjectMenu.querySelectorAll("button")].find(b=>b.textContent===${JSON.stringify(action)}).click();true`);
  await rightBox(true);await chooseArea("Recognize together");
  await wait(()=>regionEval('document.querySelector(".pdf-inline-text-editor")?.value==="CHANGED TEXT"'),"right area single text field");
  await regionEval('document.querySelector(".pdf-inline-text-editor").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));true');
  await rightBox();await chooseArea("Move");
  await wait(()=>regionEval('pdfToolHint.textContent.includes("Drag the selection")'),"move armed");
  const grab={x:Math.round((rect[0].x+rect[1].x)/2),y:Math.round((rect[0].y+rect[1].y)/2)};
  const drop={x:grab.x+8,y:grab.y+34};
  pointer("mouseDown",grab);pointer("mouseMove",drop);pointer("mouseUp",drop);
  await wait(()=>regionEval('__editorTest.objects().filter(o=>o.activated&&!o.removed&&!o.deleted&&Math.abs(o.bounds.y-o.originBounds.y)>1).length===2'),"move both words");
  await regionEval('pdfUndo.click();true');
  assert(await regionEval('__editorTest.objects().every(o=>!o.activated||o.removed)'));
  await rightBox();await chooseArea("Delete");
  await wait(()=>regionEval('__editorTest.objects().filter(o=>o.deleted).length===2'),"delete both words");
  await regionEval('pdfUndo.click();true');
  assert(await regionEval('__editorTest.objects().every(o=>!o.deleted)'),"one undo recovers the words");
  await rewrite(reopened,'CHANGED','S355');
  const operatorCounts=await reopened.webContents.executeJavaScript('(async()=>{const e=__editorTest.entries()[0];return{rendered:e.displayOperationList.fnArray.length,unoptimized:(await e.page.getOperatorList()).fnArray.length}})()');
  assert.notEqual(operatorCounts.rendered,operatorCounts.unoptimized,'Regression fixture exercises optimizer index changes');
  const secondCopy=await exportCopy(reopened,'Edited-twice.pdf');const twice=await open(secondCopy);
  assert(await twice.webContents.executeJavaScript('__editorTest.entries()[0].nativeObjects.some(n=>n.text==="S355")'),'Saved replacement remains editable as a whole label');
  assert(await twice.webContents.executeJavaScript('__editorTest.entries()[0].nativeObjects.some(n=>n.text==="TEXT")'),
    "Editing only one word preserves the other word in the originally shared paint run");
  const report={passed:true,actualDoubleClick:true,subsetFontReplacement:true,earlyFirstCharacter:true,reopenSecondEdit:true,originalPixelsRemoved:true,operatorCounts,toolbarNoOcclusion:true,caretStable:true,decimalDrafts:true,baselineStable:true,textColour:true,rectangle:true,ellipse:true,whiteout:true,undoRedo:true,readOnly:true,nativeOriginalRemoved:true,samples:[],evidence:root};
  report.rightDragTextMenu=true;
  const layered=await PDFDocument.create();
  const stack=layered.addPage([390,490]);
  stack.drawText("REAR",{x:65,y:320,size:18});
  stack.drawRectangle({x:63,y:315,width:110,height:25,color:rgb(.1,.45,.8)});
  stack.drawText("FRONT",{x:65,y:320,size:18});
  const clearImage=require("@napi-rs/canvas").createCanvas(120,50);
  const alpha=clearImage.getContext("2d");
  alpha.fillRect(0,0,120,50);alpha.clearRect(10,6,100,38);
  stack.drawText("CLEAR",{x:45,y:431,size:16});
  stack.drawImage(await layered.embedPng(clearImage.toBuffer("image/png")),{x:20,y:415,width:120,height:50});
  stack.drawText("GAP",{x:183,y:431,size:16});
  stack.drawText("HIDDEN",{x:264,y:431,size:16});
  const clipRect=(...coords)=>PDFOperator.of("re",coords.map(PDFNumber.of));
  stack.pushOperators(PDFOperator.of("q"),clipRect(165,420,189,42),clipRect(177,425,65,29),
    PDFOperator.of("W*"),PDFOperator.of("n"),clipRect(158,415,200,55),PDFOperator.of("f"),PDFOperator.of("Q"));
  layered.addPage([390,490]).drawText("Page two");
  layered.addPage([390,490]).drawText("Page three");
  const layerFile=path.join(root,"Layered.pdf");
  fs.writeFileSync(layerFile,await layered.save());
  const layerWin=await open(layerFile), layerEval=code=>layerWin.webContents.executeJavaScript(code);
  await wait(()=>layerEval('!__editorTest.entries()[0].pendingPageText'),"Initial layer recognition");
  const position=await layerEval(`(()=>{const e=__editorTest.entries()[0],r=e.pageSurface.getBoundingClientRect();
    const [x,y]=e.displayViewport.convertToViewportPoint(93,326);return{x:Math.round(r.left+x),y:Math.round(r.top+y)};})()`);
  const send=(type,more={})=>layerWin.webContents.sendInputEvent({type,...position,...more});
  const clipPoint=async x=>layerEval(`(()=>{const e=__editorTest.entries()[0],r=e.pageSurface.getBoundingClientRect();
    const [x,y]=e.displayViewport.convertToViewportPoint(${x},437);return{x:Math.round(r.left+x),y:Math.round(r.top+y)};})()`);
  const clipClickAt=async(x,button="left")=>{
    const p=await clipPoint(x);send("mouseMove",p);await delay(100);
    for (const type of ["mouseDown","mouseUp"]) send(type,{button,clickCount:1,...p});
  };
  await clipClickAt(70);
  await wait(()=>layerEval('__editorTest.selected()?.text==="CLEAR"'),"Click through the transparent center of a PNG");
  await clipClickAt(196);
  await wait(()=>layerEval('__editorTest.selected()?.text==="GAP"'),"Click through the hole in an even-odd clip");
  await clipClickAt(278,"right");
  const clipChoose=word=>layerEval(`(()=>{const b=[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes("${word}"));b?.click();return !!b})()`);
  await wait(()=>clipChoose("Select underneath"),"Open layer chooser on a covered word");
  await wait(()=>clipChoose("HIDDEN"),"Choose the covered word without a numbered handle");
  await wait(()=>layerEval('__editorTest.selected()?.text==="HIDDEN"'),"Selected covered word");
  Object.assign(report,{clickThroughImage:true,clickThroughClip:true,coveredContextMenu:true});
  send("mouseMove");
  await wait(()=>layerEval('document.querySelectorAll(".pdf-layer-badge").length>=2'),'overlapping text badges');
  const textRanks=await layerEval('[...document.querySelectorAll(".pdf-layer-badge")].map(b=>Number(b.textContent))');
  assert(await layerEval('[...document.querySelectorAll(".pdf-layer-badge")].every(b=>b.parentElement.classList.contains("pdf-hover-layer"))'),"Each handle lives by its own outline");
  assert.deepEqual(textRanks,[1,3]);
  const badge=await layerEval(`(()=>{const b=[...document.querySelectorAll(".pdf-layer-badge")].find(node=>node.textContent==="3");const r=b.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
  send("mouseMove",badge);
  send("mouseDown",{button:"left",clickCount:1,...badge,modifiers:["alt"]});
  send("mouseMove",{x:badge.x+165,y:badge.y,modifiers:["alt"]});
  send("mouseUp",{button:"left",clickCount:1,x:badge.x+165,y:badge.y,modifiers:["alt"]});
  await wait(()=>layerEval('__editorTest.selected()?.text==="REAR"&&__editorTest.selected().activated'),'covered label moved by its number');
  const relocated=await exportCopy(layerWin,"Layer moved.pdf");
  const relocatedText=await layerEval(`(async()=>{const p=await import('./vendor/pdfjs/pdf.min.mjs');const t=p.getDocument({data:new Uint8Array(${JSON.stringify([...fs.readFileSync(relocated)])}),isEvalSupported:false});const d=await t.promise;try{return(await(await d.getPage(1)).getTextContent()).items.map(i=>i.str).join(' ')}finally{await t.destroy()}})()`);
  assert.equal((relocatedText.match(/REAR/g)||[]).length,1);
  assert.match(relocatedText,/FRONT/);
  const movedWords=await layerEval(`(async()=>{
    const p=await import('./vendor/pdfjs/pdf.min.mjs');
    const t=p.getDocument({data:new Uint8Array(${JSON.stringify([...fs.readFileSync(relocated)])}),isEvalSupported:false});
    const d=await t.promise;
    try {return (await(await d.getPage(1)).getTextContent()).items.filter(item=>item.str.trim()).map(item=>[item.str,item.fontName,item.transform[4],item.transform[5]]);}
    finally {await t.destroy();}
  })()`);
  const rear=movedWords.find(item=>item[0]==="REAR"),front=movedWords.find(item=>item[0]==="FRONT");
  assert(rear && front && rear[2]>front[2]+10 && Math.abs(rear[3]-front[3])<.2,"Moving one word preserves the shared baseline");
  assert.equal(rear[1],front[1],"An unchanged word moves with its original font program");
  assert(await layerEval(`(async()=>{
    const front=__editorTest.entries()[0].nativeObjects.find(item=>item.kind==="text"&&item.text==="FRONT");
    if (!front) throw new Error("Missing native front label");
    const pending=__editorTest.resolveItem(front);
    document.getElementById("pdfObjectsMode").click();
    return await pending===null && __editorTest.selected()===null;
  })()`), "A text selection in flight cannot return into Objects mode");
  send("mouseMove");
  await wait(()=>layerEval('document.querySelectorAll(".pdf-layer-badge").length===1 && document.querySelector(".pdf-layer-badge").textContent==="2"'),'objects exposes only its own layer handle');
  const objectRank=await layerEval('Number(document.querySelector(".pdf-layer-badge").textContent)');
  assert.equal(objectRank,2);
  send("mouseMove",{x:130,y:120});
  await wait(()=>layerEval('document.querySelectorAll(".pdf-layer-badge").length===0'),'clean page when pointer leaves the sheet');
  // Return the mouse to the scroller after checking the toolbar. Wheel down
  // into the document, so the test also verifies that the page really moved.
  layerWin.webContents.focus();
  const wheelStart=await layerEval(`(()=>{const s=document.getElementById("pdfScroller"),r=s.getBoundingClientRect();
    return {x:Math.round(r.left+r.width*.5),y:Math.round(r.top+r.height*.7),top:s.scrollTop}})()`);
  const wheelAt={x:wheelStart.x,y:wheelStart.y};
  send("mouseMove",wheelAt);
  await wait(()=>layerEval('document.getElementById("pdfScroller").matches(":hover")'),'pointer back over the PDF');
  send("mouseWheel",{...wheelAt,deltaY:-124,deltaX:0,canScroll:true});
  await wait(()=>layerEval(`!document.getElementById("pdfScrollControl").hidden && document.getElementById("pdfScroller").scrollTop>${wheelStart.top}`),'mouse scroll shows the page slider');
  await layerEval(`(()=>{const slider=document.getElementById("pdfScrollPage");slider.value="3";slider.dispatchEvent(new Event("input",{bubbles:true}));return true;})()`);
  await wait(()=>layerEval('!document.getElementById("pdfScrollPreview").hidden&&/Page 3/.test(document.getElementById("pdfScrollLabel").textContent)'),'slider shows destination preview');
  await layerEval('document.getElementById("pdfScrollPage").dispatchEvent(new Event("change",{bubbles:true}));true');
  await wait(()=>layerEval('document.getElementById("pdfPageNumber").value==="3"'),'slider navigates to its chosen sheet');
  await wait(()=>layerEval('document.getElementById("pdfScrollControl").hidden'),'slider auto-hides after idle');
  Object.assign(report,{textRanks,objectRank,coveredOccurrenceMoved:true,cleanPointerExit:true,scrollPreview:true});
  // Timed real-renderer edits. Keep the system clipboard untouched.
  async function checkFormatting(){
    document.getElementById("pdfScroller").scrollTop=0;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const t=globalThis.__editorTest, e=t.entries()[0], v=e.displayViewport;
    const id=name=>document.getElementById("pdf"+name);
    const input=(name,value)=>{
      const field=id(name);field.focus();field.value=value;
      field.dispatchEvent(new Event("input",{bubbles:true}));field.blur();
    };
    const draw=(x,y,w,h)=>{
      const r=e.pageSurface.getBoundingClientRect();
      const a=v.convertToViewportPoint(x,y),b=v.convertToViewportPoint(x+w,y-h);
      for(const [type,p]of [["pointerdown",a],["pointermove",b],["pointerup",b]]) {
        e.editorLayer.dispatchEvent(new PointerEvent(type,{bubbles:true,button:0,pointerId:51,clientX:r.left+p[0],clientY:r.top+p[1]}));
      }
    };
    id("TextMode").click();id("AddText").click();draw(42,262,175,63);
    const draft=document.querySelector("textarea.pdf-inline-text-editor");
    if(!draft || id("TextFormat").hidden)throw Error("Text box not open");
    draft.value="FIRST LINE\nSECOND LINE";draft.dispatchEvent(new Event("input",{bubbles:true}));
    for(const style of ["bold","italic","strike"])id("TextFormat").querySelector('[data-style="'+style+'"]').click();
    draft.dispatchEvent(new KeyboardEvent("keydown",{key:"u",ctrlKey:true,bubbles:true}));
    draft.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}));
    input("QuickSize","16");input("QuickColor","#1133cc");input("QuickFont","serif");
    const box=t.selected();
    if(box.root.classList.contains("can-resize"))throw Error("Text resize requires explicit context action");
    const text=[box.textBox,Math.round(box.bounds.width),box.fontFamily,box.fontSize,box.color,box.fontWeight,box.fontStyle,box.underline,box.strike];
    id("AddText").click();draw(60,150,0,0);
    const canceled=t.selected();
    document.querySelector(".pdf-inline-text-editor").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
    id("ObjectsMode").click();id("ShapeMenu").click();
    const options=[...id("ObjectMenu").querySelectorAll("button")];
    const variants=options.filter(b=>b.textContent.startsWith("Filled ")).length;
    options.find(b=>b.textContent==="Filled circle").click();await Promise.resolve();
    if(id("ShapeFormat").hidden)throw Error("Missing drawing controls");
    input("QuickFillColor","#22aa44");draw(258,245,65,65);
    const circle=t.selected();
    if(!circle)throw Error("Circle creation failed "+id("ToolHint").textContent);
    if(!circle.root.classList.contains("can-resize"))throw Error("Shape missing direct resize grips");
    const shape=[circle.shape,circle.filled,circle.strokeEnabled,circle.fillColor];
    id("QuickOutline").click();input("QuickStrokeColor","#1133cc");input("QuickStroke","3.5");
    const stroke=[circle.strokeEnabled,circle.color,circle.strokeWidth];
    t.clipboard.write=async()=>({ok:false});
    let rejected=false;
    try{await t.cutSelection()}catch{rejected=!circle.deleted}
    t.clipboard.write=async(bytes,objects)=>({ok:bytes.byteLength>0&&objects[0].shape==="circle"});
    await t.cutSelection();
    const cut=circle.deleted;
    id("Undo").click();
    const bytes=await t.exportBytes({quiet:true}), pdfjs=await import("./vendor/pdfjs/pdf.min.mjs");
    const task=pdfjs.getDocument({data:bytes,isEvalSupported:false,useWorkerFetch:false});
    try{
      const page=await (await task.promise).getPage(1), content=await page.getTextContent();
      const vp=page.getViewport({scale:2}), canvas=document.createElement("canvas");
      canvas.width=vp.width;canvas.height=vp.height;
      const ctx=canvas.getContext("2d");await page.render({canvasContext:ctx,viewport:vp}).promise;
      const center=Array.from(ctx.getImageData(580,550,1,1).data);
      let rules=0,previous=false;
      for(let y=454;y<543;y++){
        const data=ctx.getImageData(80,y,240,1).data;
        let blue=0,run=0;
        for(let x=0;x<data.length;x+=4){
          run=data[x+2]>140&&data[x+2]-data[x]>65?run+1:0;
          blue=Math.max(run,blue);
        }
        if(blue>120&&!previous)rules++;
        previous=blue>120;
      }
      return {text,shape,stroke,variants,canceled:canceled.removed,rejected,cut,restored:!circle.deleted,
        center,rules,lines:content.items.filter(i=>i.str?.endsWith("LINE")).map(i=>i.str)};
    }finally{await task.destroy()}
  }
  const format=await layerEval("("+checkFormatting.toString()+")()");
  assert.deepEqual(format.text,[true,175,"serif",16,"#1133cc","700","italic",true,true]);
  assert.deepEqual(format.shape,["circle",true,false,"#22aa44"]);
  assert.deepEqual(format.stroke,[true,"#1133cc",3.5]);
  assert.equal(format.variants,4);
  assert(format.canceled&&format.rejected&&format.cut&&format.restored);
  assert.deepEqual(format.lines,["FIRST LINE","SECOND LINE"]);
  assert.equal(format.rules,4,"Two blue rules on each reopened line");
  assert.deepEqual(format.center,[34,170,68,255]);
  report.format=format;

  const {createCanvas}=require("@napi-rs/canvas");
  const bitmap=createCanvas(1300,250),ink=bitmap.getContext("2d");
  ink.fillStyle="#fff";ink.fillRect(0,0,bitmap.width,bitmap.height);
  ink.fillStyle="#111";ink.font="bold 132px Arial";ink.fillText("RASTER LABEL",80,165);
  const scan=await PDFDocument.create();
  const rasterPage=scan.addPage([600,450]);
  const image=await scan.embedPng(bitmap.toBuffer("image/png"));
  rasterPage.drawImage(image,{x:40,y:305,width:520,height:100});
  rasterPage.drawRectangle({x:440,y:78,width:110,height:112,color:rgb(.1,.45,.8)});
  scan.addPage([600,450]).drawImage(image,{x:330,y:30,width:380,height:74,rotate:degrees(90)});
  const scanFile=path.join(root,"Scan.pdf");fs.writeFileSync(scanFile,await scan.save());
  const scanWin=await open(scanFile), scanEval=code=>scanWin.webContents.executeJavaScript(code);
  assert(await scanEval(`(() => {
    const e=__editorTest.entries()[0], ui=globalThis.excelsisDocumentSession.status();
    return e.hasBitmap && !ui.busy && !ui.dirty && e.nativeObjects.some(item=>item.kind==="image");
  })()`),"First paint and normal file use are available during background recognition");
  try {
    await wait(()=>scanEval(`["RASTER","LABEL"].every(text=>__editorTest.entries()[0].nativeObjects.some(item=>item.kind==="text"&&item.ocrWord&&item.text===text))`),
      "Raster words are discovered as individual text targets in the background");
  } catch (error) {
    console.error(await scanEval(`(() => {
      const e=__editorTest.entries()[0];
      return {pending:!!e.pendingPageText,candidates:e.nativeObjects.map(item=>[item.kind,item.text,item.ocrWord?.confidence])};
    })()`));
    throw error;
  }
  assert(await scanEval(`!globalThis.excelsisDocumentSession.status().dirty &&
    __editorTest.entries()[0].nativeObjects.some(item=>item.kind==="graphic")`));
  await rewrite(scanWin,"RASTER","SCAN");
  await scanEval(`(()=>{const n=document.getElementById("pdfPageNumber");n.value="2";n.dispatchEvent(new Event("change",{bubbles:true}));return true;})()`);
  await wait(()=>scanEval(`__editorTest.entries()[1].nativeObjects.some(item=>item.text==="RASTER"&&item.ocrWord?.turn)`),
    "Local OCR maps the rotated scan back to selectable words");
  const rotated=await scanEval(`(async()=>{
    const word=__editorTest.entries()[1].nativeObjects.find(n=>n.text==="RASTER"&&n.ocrWord);
    const o=await __editorTest.resolveItem(word);
    return {angle:o.rotation,advance:o.sourceTextWidth,ink:word.bounds.height,size:o.fontSize,
      width:word.bounds.width,baseline:o.baselineOffset,extent:o.bounds.height};
  })()`);
  assert(Math.abs(rotated.angle-Math.PI/2)<.01 && rotated.advance>rotated.ink*.85 &&
    rotated.size<rotated.width*2 && rotated.baseline>rotated.extent*.85,
    "Sideways scan uses the long axis for spacing and the short axis for font size");
  await scanEval('document.getElementById("pdfAiOcr").click();true');
  await wait(()=>scanEval('document.getElementById("pdfAiOcrDialog").open&&!document.getElementById("pdfAiOcrStart").disabled'),'AI OCR page dialogue');
  assert.equal(await scanEval('document.getElementById("pdfAiOcrRange").value'),"");
  await scanEval('document.getElementById("pdfAiOcrTiles").click();true');
  await wait(()=>scanEval('document.getElementById("aiOcrSheetsDialog").open'),'shared OCR tiles opened');
  await scanEval(`document.querySelector("#aiOcrSheetTiles [data-page='2'] input").click();document.getElementById("aiOcrSheetsApply").click();true`);
  assert.equal(await scanEval('document.getElementById("pdfAiOcrRange").value'),"2");
  await scanEval('document.getElementById("pdfAiOcrStart").click();true');
  await wait(()=>scanEval('__editorTest.entries()[1].nativeObjects.some(item=>item.text==="REMOTE"&&item.ocrWord?.provider==="codex")'),'selected page applies Codex word boxes');
  assert.equal(api.codexOcrRequests.length,1,"Only the selected sheet was sent to the test transport");
  await scanEval('document.getElementById("pdfAiOcr").click();true');
  await wait(()=>scanEval('document.getElementById("pdfAiOcrDialog").open&&!document.getElementById("pdfAiOcrStart").disabled'),'AI OCR reopens');
  await scanEval('document.getElementById("pdfAiOcrStart").click();true');
  await wait(()=>api.codexOcrRequests.length===3,'empty AI OCR range sends all sheets');
  Object.assign(report,{sameWordByteIdentical:true,wordReplacementPreservesNeighbor:true,rectangleGroupsWords:true,
    rasterWordsRecognized:true,ocrDoesNotBlockOrDirty:true,ocrImageAndGraphicSeparate:true,
    localRotatedScan:true,rotatedWordTypography:true,dragToGroup:true,codexSharedTiles:true,codexBlankSelectsAll:true});
  // A table row printed with a separate text operation per glyph must
  // still expose one word at a time, even on a shaded cell background.
  const letterDoc=await PDFDocument.create(),letterPage=letterDoc.addPage([480,280]);
  const face=await letterDoc.embedFont("Helvetica"),faceKey=letterPage.node.newFontDictionary("Letters",face.ref);
  const sentence="Table header with repeated letters, regular numbers and more content";
  letterPage.drawRectangle({x:10,y:215,width:450,height:23,color:rgb(.9,.91,.94)});
  letterPage.pushOperators(PDFOperator.of("BT"),PDFOperator.of("Tf",[faceKey,PDFNumber.of(11)]),
    PDFOperator.of("Tm",[1,0,0,1,16,222].map(PDFNumber.of)));
  for(const ch of sentence) letterPage.pushOperators(PDFOperator.of("Tj",[face.encodeText(ch)]),
    PDFOperator.of("Td",[face.widthOfTextAtSize(ch,11),0].map(PDFNumber.of)));
  letterPage.pushOperators(PDFOperator.of("ET"));
  const lettersFile=path.join(root,"Letters.pdf");
  fs.writeFileSync(lettersFile,await letterDoc.save());
  const letters=await open(lettersFile),letterEval=code=>letters.webContents.executeJavaScript(code);
  const words=await letterEval('__editorTest.entries()[0].nativeObjects.filter(n=>n.kind==="text").map(n=>n.text)');
  assert.deepEqual(words,sentence.split(" "));
  // This is a new offscreen tab. Wait for its surface to be active and
  // laid out before sending an actual pointer transition into the row.
  letters.webContents.focus();
  await letterEval('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  letters.webContents.sendInputEvent({type:"mouseMove",x:4,y:4});
  await delay(100);
  const hover=await letterEval('(()=>{const e=__editorTest.entries()[0],b=e.nativeObjects.find(n=>n.text==="letters,").bounds,r=e.pageSurface.getBoundingClientRect(),[x,y]=e.displayViewport.convertToViewportPoint(b.x+b.width/2,b.y+b.height/2);return {x:Math.round(r.left+x),y:Math.round(r.top+y)}})()');
  await wait(()=>letterEval(`!!document.elementFromPoint(${hover.x},${hover.y})?.closest(".pdf-editor-layer")`),"shaded cell visible");
  letters.webContents.sendInputEvent({type:"mouseMove",...hover});
  try {
    await wait(()=>letterEval('document.querySelectorAll(".pdf-target-outline").length===1 && !document.querySelector(".pdf-layer-badge")'),"single word on a shaded row");
  } catch (error) {
    console.error(await letterEval(`({point:${JSON.stringify(hover)},focused:document.hasFocus(),layer:__editorTest.entries()[0].editorLayer.className,boxes:document.querySelectorAll(".pdf-target-outline").length,badges:document.querySelectorAll(".pdf-layer-badge").length})`));
    throw error;
  }
  await rewrite(letters,"letters,","WORDS");
  const changed=await letterEval(`(async()=>{const p=await import('./vendor/pdfjs/pdf.min.mjs'),t=p.getDocument({data:await __editorTest.exportBytes(),isEvalSupported:false});
    const d=await t.promise;try{return(await(await d.getPage(1)).getTextContent()).items.map(i=>i.str).join("")}finally{await t.destroy()}})()`);
  assert.equal(changed.replace(/\s/g,""),sentence.replace("letters,","WORDS").replace(/\s/g,""));
  report.separateGlyphsOneWord=true;
  for(const [index,sample]of process.argv.slice(2).filter(s=>/\.pdf$/i.test(s)).entries()){
    const before=crypto.createHash('sha256').update(fs.readFileSync(sample)).digest('hex'),handle=await open(path.resolve(sample));
    const start=Date.now();
    const needle=await handle.webContents.executeJavaScript(`__editorTest.entries()[0].nativeObjects.find(n=>n.kind==='text'&&n.text.trim().length>2&&n.bounds.width>5)?.text`);
    await rewrite(handle,needle,'TEST1');
    const copy=await exportCopy(handle,`Sample-${index+1}-edited.pdf`);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(sample)).digest('hex'),before);
    report.samples.push({index:index+1,edited:true,originalUnchanged:true,editAndExportMs:Date.now()-start,copy});
  }
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  app.exit(0);
}

import assert from "node:assert/strict";
import * as runtime from "../modules/3dpdf/vendor/pdf-edit/pdf-export-runtime.mjs";
import { editPagePaint } from "../modules/3dpdf/pdf-paint-edit.mjs";
import { extractPdfPages, pageOperation, straightenPdfPage } from "../modules/3dpdf/pdf-document-tools.mjs";
import { alignedTransform, measurement, paintRevisionDifference } from "../modules/3dpdf/pdf-analysis.mjs";
import { layoutForPage, formatPageRanges, selectedPages } from "../modules/3dpdf/print-layout.mjs";
import { hoveredItems, hitAt, placeLayerBadges, overlapsBox, wordAtPointer } from "../modules/3dpdf/pdf-selection.mjs";
import { graphicExtents, graphicPlacement } from "../modules/3dpdf/pdf-shapes.mjs";
import { classifyRecognizedWords, discoverNativeText, refinePaintTargets, reliableOcrWords, splitNativeWords, trackWordLayout, undoOcrRotation } from "../modules/3dpdf/pdf-text-discovery.mjs";
import { pdfTextMetricFromItem } from "../modules/3dpdf/pdf-text-metrics.mjs";
const {PDFDocument,PDFName,PDFArray,PDFDict,PDFRawStream,decodePDFRawStream}=runtime;
const name=PDFName.of;

const units=72/25.4, page={width:210*units,height:297*units};
const landscape=layoutForPage(page,{single:true,paperSize:"A4",orientation:"landscape",scaleMode:"actual",margins:"normal"});
assert(Math.abs(43.5-landscape.clippedYMm)<1e-8);
assert.equal(landscape.marginMm,0);
assert.equal(layoutForPage({width:100,height:100},{single:true,scaleMode:"shrink"}).printScale,1);
for (const invalid of ["2.5","3-2","0","2,9","2,,3","1-3-4","a"]) assert.deepEqual(selectedPages(invalid,5,{strict:true}),[]);
assert.deepEqual(selectedPages("2,2-3,5",5,{strict:true}),[2,3,5]);
assert.equal(formatPageRanges([7,3,2,1,7,9]),"1-3,7,9");

const labelBounds = {x:15,y:60,width:50,height:12};
// A single extracted line, one Tj per letter, subset widths in 2048/em.
// The line is longer than the old mixed-run lookahead. Include repeated
// letters so losing per-glyph identity fails the source mapping test.
{
  const text="Repeat letters, narrow columns and accurately spaced words";
  const ops={setFont:1,showText:2,moveText:3};
  const layout=trackWordLayout(ops,new Map([["Test",1/2048]]));
  layout.record(1,["Test",10],0);
  const paints=[];let x=0;
  for(const [i,ch] of Array.from(text).entries()){
    const width=ch===" " ? 512 : ch==="l" ? 512 : 1024;
    const w=width*10/2048;
    layout.record(2,[[{unicode:ch,width}]],i+1);
    if(ch.trim())paints.push({text:ch,index:i+1,bounds:{x,y:0,width:w,height:10}});
    layout.record(3,[w,0],0);
    x+=w;
  }
  const metric={text,fontSize:10,angle:0,width:x,baselineStart:[0,2],baselineEnd:[x,2],bounds:{x:0,y:0,width:x,height:10}};
  const lines=discoverNativeText([metric],paints);
  assert.equal(lines.length,1,"Do not keep a second copy of each painted character");
  const words=splitNativeWords(lines[0],layout);
  assert.deepEqual(words.map(o=>o.text),text.split(" "));
  assert.deepEqual(words.flatMap(o=>o.textParts),paints);
  assert(Math.abs(words[1].bounds.x-32.5)<.001);
  assert(Math.abs(words[1].bounds.width-37.5)<.001);
}
// A justified run with a TJ gap, followed by a relative Td and a new Tj.
// The display widths are different although the words all have one glyph.
{
  const ops={setFont:1,setWordSpacing:2,showText:3,moveText:4};
  const tracker=trackWordLayout(ops);
  const glyph=(unicode,width)=>({unicode,width,isSpace:unicode===" "});
  tracker.record(1,["Test",10],0);
  tracker.record(2,[2],1);
  tracker.record(3,[[glyph("A",500),glyph(" ",200),glyph("B",300),-400,glyph("C",500)]],2);
  tracker.record(4,[28,0],3);
  tracker.record(3,[[glyph("D",600)]],4);
  const text="A B C D",bounds={x:0,y:0,width:34,height:10};
  const [joined]=discoverNativeText([{text,bounds,fontSize:10,angle:0,width:34,baselineStart:[0,2],baselineEnd:[34,2]}],
    [{index:2,text:"A BC",bounds},{index:4,text:"D",bounds}]);
  assert.deepEqual(splitNativeWords(joined,tracker).map(n=>[n.text,Math.round(n.bounds.x),Math.round(n.bounds.width)]),
    [["A",0,5],["B",9,3],["C",16,5],["D",28,6]]);
}
// A dependency box can cover the remainder of an entire printed line.
// The actual glyph position follows the text matrix, Td and the font.
{
  const ops={setFont:1,showText:2,moveText:3,transform:4,setTextMatrix:5};
  const layout=trackWordLayout(ops);
  layout.record(1,["Test",10],0);
  layout.record(4,[2,0,0,2,3,7],1);
  layout.record(5,[new Float32Array([1,0,0,1,5,20])],2);
  const data=[];
  for (const [i,ch] of [..."ABCD"].entries()) {
    if (i) layout.record(3,[5,0],4+i*2);
    layout.record(2,[[{unicode:ch,width:500}]],5+i*2);
    data.push({index:5+i*2,text:ch,bounds:{x:13+i*10,y:40,width:220-i*10,height:27}});
  }
  data.push({index:30,text:". . . . .",bounds:{x:100,y:120,width:80,height:9}});
  const items=refinePaintTargets(discoverNativeText([],data),layout,pdfTextMetricFromItem,{x:0,y:0,width:300,height:500});
  assert.deepEqual(items.map(o=>[o.text,o.bounds.x,o.bounds.width]),[["A",13,10],["B",23,10],["C",33,10],["D",43,10]]);
  const clipped=data.slice(0,4).map(o=>({...o,bounds:{x:120,y:40,width:3,height:18}}));
  assert.equal(refinePaintTargets(discoverNativeText([],clipped),layout,pdfTextMetricFromItem,
    {x:0,y:0,width:300,height:500}).length,0,"Repeated slivers of off-clip glyphs do not form a layer stack");
  const distinct={index:35,text:"Layer",bounds:{x:10,y:40,width:42,height:16}};
  const metric={text:"Other",bounds:{...distinct.bounds}};
  const stack=refinePaintTargets(discoverNativeText([metric],[distinct]),layout,pdfTextMetricFromItem,{x:0,y:0,width:300,height:500});
  assert.equal(stack.length,2,"A real overlaid word must remain available");
}
const unresolved = {id:0,text:"Metric label",bounds:labelBounds};
assert.equal(discoverNativeText([unresolved],[])[0].text,"Metric label",
  "A missing paint recording cannot discard usable embedded text");
const outline = {kind:"graphic",bounds:{x:16,y:61,width:7,height:9},paintIndex:22,operationIndices:[22]};
const diagram = {kind:"graphic",bounds:{x:80,y:40,width:42,height:34},paintIndex:23,operationIndices:[23]};
const foundWord = {text:"Alpha",bounds:labelBounds,confidence:95};
const columns=discoverNativeText(
  [{id:1,text:"One",bounds:labelBounds},{id:2,text:"Two",bounds:{...labelBounds,x:120}}],
  [{text:"One Two",index:3,bounds:{...labelBounds,width:165}}]);
assert.deepEqual(columns.map(c=>[c.text,c.bounds.x]),[["One",15],["Two",120]],
  "Columns sharing a paint must not duplicate native targets");
assert.equal(classifyRecognizedWords([foundWord],columns,[]).recognized.length,0,
  "Local OCR does not supersede aligned embedded text");
const plotted=discoverNativeText(["B","A"].map((text,id)=>({id,text,angle:0,
  bounds:{x:10-id*5,y:1,width:5,height:6},baselineStart:[10-id*5,1]})),
  [{index:4,text:"BA",bounds:{x:5,y:1,width:10,height:6}}]);
assert.deepEqual(plotted.map(n=>[n.text,n.textParts[0].text]),[["AB","BA"]],
  "Negative glyph advances preserve the stream order and show the visual word");
const classified = classifyRecognizedWords([foundWord],[],[outline,diagram]);
assert.deepEqual(classified.recognized[0].claimedGraphics,[outline]);
assert.deepEqual(classified.remaining,[diagram]);
assert.deepEqual(reliableOcrWords([{text:"A",confidence:89},{text:"I",confidence:95}]),[]);
assert.deepEqual(undoOcrRotation({left:35,top:21,width:42,height:17},90,120,240),
  {left:21,top:163,width:17,height:42,turn:90});

const box={x:22,y:22,width:70,height:30};
const hits=hoveredItems([
  {target:{kind:"text"},rank:9,box},
  {target:{kind:"image"},rank:8,box},
  {target:{kind:"text"},rank:7,box},
  {target:{kind:"graphic",filled:true},rank:6,box},
],40,40,"text");
assert.deepEqual(hits.map(item=>[item.rank,item.covered]),[[1,false],[3,true]]);
assert.equal(hitAt(hits,40,40).rank,1);
const lines=hoveredItems([{target:{kind:"text"},rank:2,box},
  {target:{kind:"text"},rank:1,box:{...box,y:51}}],30,54,"text");
assert.deepEqual(lines.map(item=>item.rank),[0,0],"A one-pixel metric overlap is not a stack");
assert.equal(hitAt(lines,30,54).box.y,51,"Direct ink hits outrank padded ones");
const table=[
  {target:{kind:"graphic",filled:true},box:{x:0,y:0,width:150,height:45},rank:0},
  {target:{kind:"text",text:"A"},box:{x:5,y:5,width:20,height:12},rank:1},
  {target:{kind:"text",text:"B"},box:{x:26,y:5,width:20,height:12},rank:2},
  {target:{kind:"text",text:"C"},box:{x:5,y:18,width:20,height:12},rank:3},
];
assert.deepEqual(wordAtPointer(table,24,16).map(o=>[o.target.text,o.rank]),[["A",0]]);
assert.deepEqual(wordAtPointer(table,58,14),[]);
const overlap=wordAtPointer([...table,{...table[1],rank:4}],12,12);
assert.deepEqual(overlap.map(o=>o.rank),[1,2],"Genuinely overprinted words remain individually selectable");
const oneRun=table[1];
const sharedPaint=[oneRun,{...oneRun,rank:5}].map(o=>({...o,target:{...o.target,operationIndices:[42]}}));
assert.deepEqual(wordAtPointer(sharedPaint,12,12).map(o=>o.rank),[0],"Neighboring words of one paint are not separate layers");
const many=Array.from({length:20},(_,i)=>({rank:i+1,box}));
const badges=placeLayerBadges(many,220,220);
assert.equal(badges.length,20);
assert(badges.every(badge=>badge.bounds && badge.anchor));
const words=Array.from({length:9},(_,i)=>({rank:i+1,box:{x:80+i%3*40,y:80+Math.floor(i/3)*22,width:36,height:15}}));
const tabs=placeLayerBadges(words,300,230,{pointer:{x:125,y:105}});
for(const {item,bounds,anchor} of tabs){
  assert(bounds && anchor && bounds.width===17);
  const b=item.box;
  assert(anchor.x>=b.x && anchor.x<=b.x+b.width && anchor.y>=b.y && anchor.y<=b.y+b.height);
  assert([b.x,b.x+b.width].includes(anchor.x)||[b.y,b.y+b.height].includes(anchor.y));
  assert(!tabs.some(t=>t.item!==item && overlapsBox(t.bounds,bounds,2)));
}
for (const [i,{bounds}] of badges.entries()) {
  if (bounds) assert(!badges.some((other,j)=>i!==j && other.bounds && overlapsBox(bounds,other.bounds)));
}

const visible={left:35,top:25,right:145,bottom:86};
const clippedBadges=placeLayerBadges([{rank:1,box:{x:50,y:0,width:20,height:115}}],300,300,visible);
const badge=clippedBadges[0].bounds;
assert(badge && badge.x>=35 && badge.y>=25 && badge.x+21<=145 && badge.y+21<=86);
const pasteSheet={x:17,y:20,width:600,height:450};
const image=[{x:10,y:15,width:520,height:100}];
assert.deepEqual(graphicPlacement(image,pasteSheet,1,[510,67]),{minX:10,minY:15,scale:1,x:97,y:20},
  "Clicking near a page edge keeps the entire image on the sheet");
const rotatedGroup=[{...image[0],graphicAngle:Math.PI/2},{x:440,y:0,width:32,height:90}];
const extents=graphicExtents(rotatedGroup);
assert(Math.abs(extents.width-252)<.01 && Math.abs(extents.height-520)<.01);
const pasted=graphicPlacement(rotatedGroup,pasteSheet,1,[615,470]);
assert(pasted.x+extents.width*pasted.scale<=617.001 && pasted.y+extents.height*pasted.scale<=470.001);
assert.equal(graphicPlacement(image,pasteSheet,1,[0,0],{x:44,y:53,width:260,height:220}).scale,.5);

const doc=await PDFDocument.create();
const dense=await PDFDocument.create(),densePage=dense.addPage([200,200]);
densePage.node.set(name("Contents"),dense.context.register(dense.context.flateStream(
  "1 1 4 4 re f\n".repeat(12001)+"150 151 12 13 re f\n")));
const requested={kind:"graphic",bounds:{x:152,y:152,width:3,height:3}};
const selected=editPagePaint(densePage,new Map(),runtime,null,requested);
assert.equal(selected.length,1,"Find a late path on a dense sheet with a bounded catalogue");
editPagePaint(densePage,new Map(),runtime,new Map([[selected[0].id,{deleted:true}]]));
assert.equal(editPagePaint(densePage,new Map(),runtime,null,requested).length,0);
const clips=await PDFDocument.create(),clipPage=clips.addPage([200,200]);
clipPage.node.set(name("Contents"),clips.context.register(clips.context.flateStream(
  "q 0 0 200 200 re W n 10 5 7 12 re f Q q 0 0 15 15 re W n 10 5 7 12 re f Q")));
const paints=editPagePaint(clipPage,new Map(),runtime);
assert.deepEqual(paints.map(it=>[it.safe,it.clipped]),[[true,false],[true,true]]);
assert.deepEqual(paints[1].visibleBounds,{x:10,y:5,width:5,height:10});
const change={originBounds:paints[1].visibleBounds,bounds:{x:50,y:25,width:10,height:20}};
editPagePaint(clipPage,new Map(),runtime,new Map([[paints[1].id,{object:change}]]));
const changed=editPagePaint(clipPage,new Map(),runtime);
assert.deepEqual(changed.map(it=>it.visibleBounds),[paints[0].bounds,change.bounds],"Resizing a partial path moves its clip");
assert(!changed[1].vector,"A clipped path must never be replaced by its unclipped outline");
const complex=clips.addPage([200,200]);
complex.node.set(name("Contents"),clips.context.register(clips.context.flateStream([
  "10 10 40 40 re 20 20 20 20 re W* n",
  "q 1 0 0 1 5 5 cm 0 0 m 45 0 l 45 45 l h W n 0 0 55 55 re f Q",
  "0 0 100 100 re f",
  "q 10 10 30 30 re W S 12 12 20 20 re f Q",
  "/OC /Hidden BDC /Other BMC EMC 10 10 20 20 re f EMC",
  "q BT 7 Tr ET 20 20 1 1 re f Q",
].join("\n"))));
const scopes=editPagePaint(complex,new Map(),runtime);
assert.deepEqual(scopes.map(it=>it.safe),[true,true,false,false,false,false]);
assert.throws(()=>editPagePaint(complex,new Map(),runtime,new Map([[scopes[3].id,{deleted:true}]])),/unsupported/);
const target={x:85,y:85,width:40,height:40};
editPagePaint(complex,new Map(),runtime,new Map([[scopes[0].id,{object:{originBounds:scopes[0].visibleBounds,bounds:target}}]]));
const afterClip=editPagePaint(complex,new Map(),runtime);
assert.deepEqual(afterClip[0].visibleBounds,target);
assert.deepEqual(afterClip[1].visibleBounds,scopes[1].visibleBounds,"The next paint keeps the original clip");
assert.equal(afterClip.length,scopes.length);
editPagePaint(complex,new Map(),runtime,new Map([[afterClip[0].id,{deleted:true}]]));
assert.deepEqual(editPagePaint(complex,new Map(),runtime)[0].visibleBounds,scopes[1].visibleBounds);
const offset=clips.addPage([760,620]);
offset.node.set(name("Contents"),clips.context.register(clips.context.flateStream(
  "q 0.00001 0.00018 720 540 re W n q 720 0 0 540 0 0.000061035 cm 0 0 1 1 re f Q Q")));
const fractional=editPagePaint(offset,new Map(),runtime)[0],box0=fractional.visibleBounds;
const shifted={...box0,x:box0.x+2,y:box0.y+1};
editPagePaint(offset,new Map(),runtime,new Map([[fractional.id,{object:{originBounds:box0,bounds:shifted}}]]));
const position=editPagePaint(offset,new Map(),runtime)[0].visibleBounds;
for(const key of Object.keys(shifted)) assert(Math.abs(position[key]-shifted[key])<.00001,"Preserve tiny inverse translations without exponential notation");
const sheet=doc.addPage([300,400]);
const ctx=doc.context;
const forms=ctx.obj({});
const original=ctx.register(ctx.flateStream("1 0 0 rg 0 0 1 1 re f",{Type:"XObject",Subtype:"Form",BBox:[0,0,1,1],Resources:{}}));
forms.set(name("Logo"),original);
sheet.node.set(name("Resources"),ctx.obj({XObject:forms}));
sheet.node.set(name("Contents"),ctx.register(ctx.flateStream([
  "q 30 0 0 30 20 20 cm /Logo Do Q",
  "q 30 0 0 30 100 20 cm /Logo Do Q",
  "0 0 1 rg 20 20 30 30 re f",
].join("\n"))));
const stack=editPagePaint(sheet,new Map(),runtime);
assert.equal(stack.length,3);
assert.deepEqual(stack[0].bounds,stack[2].bounds);
assert.notEqual(stack[0].id,stack[1].id);
editPagePaint(sheet,new Map(),runtime,new Map([[stack[0].id,{deleted:true}]]));
const edited=ctx.lookup(sheet.node.Contents().get(0),PDFRawStream);
const program=new TextDecoder().decode(decodePDFRawStream(edited).decode());
assert.match(program,/ExcelsisPaint/);assert.match(program,/100 20 cm \/Logo Do/);assert.match(program,/0 0 1 rg 20 20 30 30 re f/);
assert.match(new TextDecoder().decode(decodePDFRawStream(ctx.lookup(original)).decode()),/re f/);

const sheets=await PDFDocument.create();
const first=sheets.addPage([230,360]),second=sheets.addPage([300,400]),third=sheets.addPage([400,500]);
const link=sheets.context.register(sheets.context.obj({
  Type:name("Annot"),Subtype:name("Link"),Rect:[5,5,50,20],Dest:[second.ref,name("Fit")],P:first.ref,
}));
first.node.addAnnot(link);
const input=await sheets.save();
const moved=await pageOperation(input,{action:"move",indices:[2],target:0});
const movedPdf=await PDFDocument.load(moved.bytes);
assert.deepEqual(movedPdf.getPages().map(p=>p.getWidth()),[400,230,300]);
const movedLink=movedPdf.getPage(1).node.Annots().lookup(0,PDFDict).lookup(name("Dest"),PDFArray);
assert.equal(movedLink.get(0).toString(),movedPdf.getPage(2).ref.toString());
const warning=await pageOperation(input,{action:"delete",indices:[1]});
assert.equal(warning.affected,1);
const duplicate=await pageOperation(input,{action:"duplicate",indices:[0]});
const duplicatePdf=await PDFDocument.load(duplicate.bytes);
assert.deepEqual(duplicatePdf.getPages().map(p=>p.getWidth()),[230,230,300,400]);
assert.notEqual(duplicatePdf.getPage(0).ref.toString(),duplicatePdf.getPage(1).ref.toString());
const extracted=await extractPdfPages(input,[0,2]);
const extractedPdf=await PDFDocument.load(extracted.bytes);
assert.equal(extracted.omitted,1);
assert.deepEqual(extractedPdf.getPages().map(p=>p.getWidth()),[230,400]);
assert.equal(extractedPdf.getPage(0).node.Annots().lookup(0,PDFDict).has(name("Dest")),false);
const corrected=await straightenPdfPage(input,0,4,true);
assert((await PDFDocument.load(corrected)).getPage(0).getWidth()>230);
assert.equal(measurement([[0,0],[20,0]],"distance",5),100);
assert.equal(measurement([[0,0],[20,0],[20,10],[0,10]],"area",5),5000);
assert.deepEqual(alignedTransform([[0,0],[10,0]],[[1,2],[6,2]]),[2,0,-0,2,-2,-4]);
const black = [0, 0, 0, 255], white = [255, 255, 255, 255];
const pixels = new Uint8ClampedArray(12);
paintRevisionDifference([...black, ...white, ...black], [...white, ...black, ...black], pixels);
assert.deepEqual([...pixels], [245, 50, 240, 255, 20, 175, 225, 255, 55, 55, 55, 255]);
console.log("Regular PDF core: strict print ranges, clipped edges, layer handles, isolated shared paint, page references, extraction, calibration, alignment and comparison colors passed.");

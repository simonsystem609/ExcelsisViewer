import {
  PDFArray,PDFDict,PDFDocument,PDFHexString,PDFName,PDFNumber,PDFRawStream,PDFString,degrees,
} from "./vendor/pdf-edit/pdf-export-runtime.mjs";

const name=PDFName.of;
const options={ignoreEncryption:false,updateMetadata:false};
const entry=(object,key)=>object?.lookup?.(name(key));
const refId=ref=>ref?.objectNumber == null ? "" : `${ref.objectNumber}:${ref.generationNumber}`;
const text=value=>value?.decodeText?.() || "";
const nums=array=>array.asArray().map(value=>array.context.lookup(value,PDFNumber).asNumber());

function editablePages(doc) {
  const form=entry(doc.catalog,"AcroForm");
  if (doc.catalog.has(name("Perms")) || form instanceof PDFDict && (form.has(name("XFA")) || form.lookup(name("Fields"))?.size())) {
    throw new Error("Page operations on signed PDFs and interactive forms require a separate flattened copy.");
  }
  return doc.getPages().slice();
}

function selected(pages,indices) {
  if (!Array.isArray(indices) || !indices.length || indices.some(index=>!Number.isInteger(index)||!pages[index])) {
    throw new Error("Select at least one valid PDF page.");
  }
  return [...new Set(indices)].sort((a,b)=>a-b);
}

function annotations(page) {
  const list=page.node.Annots();
  return list ? list.asArray().map(ref=>list.context.lookup(ref)).filter(value=>value instanceof PDFDict) : [];
}

function destinationResolver(doc,pages) {
  const context=doc.context, named=new Map(), visited=new Set();
  const old=entry(doc.catalog,"Dests");
  for (const [key,value] of old?.entries?.() || []) named.set(key.decodeText(),context.lookup(value));
  function walk(value) {
    if (!(value instanceof PDFDict) || visited.has(value) || visited.size>4096) return;
    visited.add(value);
    const names=entry(value,"Names"),kids=entry(value,"Kids");
    for (let i=0;names instanceof PDFArray && i+1<names.size();i+=2) named.set(text(names.lookup(i)),names.lookup(i+1));
    for (const ref of kids?.asArray?.() || []) walk(context.lookup(ref));
  }
  walk(entry(entry(doc.catalog,"Names"),"Dests"));
  const byId=new Map(pages.map(page=>[refId(page.ref),page]));
  return value=>{
    let target=context.lookup(value);
    if (target instanceof PDFName || target instanceof PDFString || target instanceof PDFHexString) target=named.get(text(target));
    if (target instanceof PDFDict) target=entry(target,"D");
    if (!(target instanceof PDFArray) || target.size()<2) return null;
    const first=target.get(0);
    const page=first instanceof PDFNumber ? pages[first.asNumber()] : byId.get(refId(first));
    const args=target.asArray().slice(1).map(item=>context.lookup(item));
    if (!page || !(args[0] instanceof PDFName) || args.slice(1).some(value=>value && !Number.isFinite(value?.asNumber?.()) && value.toString()!=="null")) return null;
    return {page,args};
  };
}

function targetOf(obj,resolve) {
  const direct=obj.get(name("Dest")),action=entry(obj,"A");
  if (direct) return resolve(direct);
  return text(entry(action,"S"))==="GoTo" ? resolve(action.get(name("D"))) : null;
}

function applyDestination(obj,dest,page,context) {
  obj.delete(name("A"));
  if (dest && page) obj.set(name("Dest"),context.obj([page.ref,...dest.args]));
  else obj.delete(name("Dest"));
}

function walkOutline(doc,visit) {
  const seen=new Set(),context=doc.context;
  function walk(ref,depth) {
    while (ref && depth<50 && seen.size<6000) {
      const item=context.lookup(ref);
      if (!(item instanceof PDFDict) || seen.has(item)) return;
      seen.add(item);
      visit(item);
      walk(item.get(name("First")),depth+1);
      ref=item.get(name("Next"));
    }
  }
  walk(entry(doc.catalog,"Outlines")?.get(name("First")),0);
}

function hasExternalLinks(annot) {
  const action=entry(annot,"A");
  return !!action && text(entry(action,"S"))!=="GoTo";
}

async function copyPages(target,source,sourcePages,indices,{keepOriginalTargets=false}={}) {
  const resolve=destinationResolver(source,sourcePages);
  const links=indices.map(index=>annotations(sourcePages[index]).map(annot=>{
    if (text(entry(annot,"Subtype"))!=="Link") return undefined;
    const value=targetOf(annot,resolve);
    if (value) applyDestination(annot,null,null,source.context);
    return value;
  }));
  let copies;
  try { copies=await target.copyPages(source,indices); }
  finally {
    for (const [index,list] of links.entries()) {
      annotations(sourcePages[indices[index]]).forEach((annot,i)=>{
        if (list[i]) applyDestination(annot,list[i],list[i].page,source.context);
      });
    }
  }
  const bySource=new Map(indices.map((index,i)=>[sourcePages[index],copies[i]]));
  let omitted=0;
  copies.forEach((page,i)=>{
    annotations(page).forEach((annot,index)=>{
      annot.set(name("P"),page.ref);
      const link=links[i][index];
      if (!link) return;
      const dest=bySource.get(link.page) || (keepOriginalTargets ? link.page : null);
      if (!dest) omitted++;
      applyDestination(annot,link,dest,target.context);
    });
  });
  return {copies,omitted};
}

export async function pageOperation(bytes,{action,indices,target=0,insertBytes=null,confirmRemoval=false}) {
  const doc=await PDFDocument.load(bytes,options);
  const pages=editablePages(doc);
  const list=selected(pages,indices);
  const chosen=new Set(list.map(index=>pages[index]));
  let order=pages.slice(),affected=0,active=list[0];
  const checkTarget=index=>Math.max(0,Math.min(pages.length,Number(index)||0));
  if (action==="rotate-left" || action==="rotate-right") {
    const delta=action==="rotate-right" ? 90 : -90;
    for (const page of chosen) page.setRotation(degrees((page.getRotation().angle+delta+360)%360));
  } else if (action==="move") {
    const before=checkTarget(target);
    order=pages.filter(page=>!chosen.has(page));
    active=pages.slice(0,before).filter(page=>!chosen.has(page)).length;
    order.splice(active,0,...chosen);
  } else if (action==="delete") {
    order=pages.filter(page=>!chosen.has(page));
    if (!order.length) throw new Error("Keep at least one page in the PDF.");
    const resolve=destinationResolver(doc,pages);
    const check=object=>{
      const dest=targetOf(object,resolve);
      if (dest && chosen.has(dest.page)) {
        affected++;
        if (confirmRemoval) applyDestination(object,null,null,doc.context);
      }
    };
    for (const page of order) for (const annot of annotations(page)) check(annot);
    walkOutline(doc,check);
    for (const [key,value] of entry(doc.catalog,"Dests")?.entries?.() || []) {
      const dest=resolve(value);
      if (dest && chosen.has(dest.page) && confirmRemoval) entry(doc.catalog,"Dests").delete(key);
    }
    if (!confirmRemoval) return {affected,pages:list.map(index=>index+1)};
    active=Math.min(active,order.length-1);
  } else if (action==="duplicate") {
    const {copies}=await copyPages(doc,doc,pages,list,{keepOriginalTargets:true});
    active=list.at(-1)+1;
    order.splice(active,0,...copies);
  } else if (action==="insert") {
    active=checkTarget(target);
    if (insertBytes) {
      const source=await PDFDocument.load(insertBytes,options),sourcePages=editablePages(source);
      if (sourcePages.length>200) throw new Error("Insert up to 200 pages at a time.");
      const {copies}=await copyPages(doc,source,sourcePages,sourcePages.map((_,index)=>index));
      order.splice(active,0,...copies);
    } else {
      const reference=pages[Math.min(active,pages.length-1)];
      const {width,height}=reference.getMediaBox();
      const page=doc.addPage([width,height]);
      order.splice(active,0,page);
    }
  } else throw new Error("Choose a supported page operation.");
  if (!action.startsWith("rotate")) {
    for (let i=doc.getPageCount()-1;i>=0;i--) doc.removePage(i);
    for (const page of order) doc.addPage(page);
  }
  return {bytes:await doc.save({useObjectStreams:true}),page:active+1,affected};
}

export async function extractPdfPages(bytes,indices) {
  const source=await PDFDocument.load(bytes,options),pages=editablePages(source);
  const range=selected(pages,indices);
  const target=await PDFDocument.create();
  const {copies,omitted}=await copyPages(target,source,pages,range);
  for (const page of copies) target.addPage(page);
  return {bytes:await target.save({useObjectStreams:true}),omitted};
}

export async function straightenPdfPage(bytes,index,angle,expand) {
  const doc=await PDFDocument.load(bytes,options),pages=editablePages(doc);
  const page=pages[index];
  if (!page || !Number.isFinite(angle) || Math.abs(angle)>25) throw new Error("Choose a correction between −25° and 25°.");
  const markups=annotations(page);
  if (markups.some(annot=>text(entry(annot,"Subtype"))!=="Link" || !!entry(annot,"AP"))) {
    throw new Error("This page has annotations with appearances that cannot be straightened safely.");
  }
  const radians=angle*Math.PI/180, cos=Math.cos(radians),sin=Math.sin(radians);
  const {x,y,width,height}=page.getCropBox(),cx=x+width/2,cy=y+height/2;
  const e=cx-cos*cx+sin*cy,f=cy-sin*cx-cos*cy;
  const number=n=>Number(n.toFixed(7)).toString();
  const matrix=[cos,sin,-sin,cos,e,f],context=doc.context;
  const wrap=context.register(context.flateStream("q\n"+matrix.map(number).join(" ")+" cm\n"));
  const end=context.register(context.flateStream("\nQ\n"));
  const content=page.node.Contents();
  if (content) page.node.set(name("Contents"),context.obj([wrap,...(content instanceof PDFArray ? content.asArray() : [page.node.get(name("Contents"))]),end]));
  const project=(x,y)=>[cos*x-sin*y+e,sin*x+cos*y+f];
  function rect(x,y,r,t) {
    const points=[project(x,y),project(x,t),project(r,y),project(r,t)];
    return [Math.min(...points.map(p=>p[0])),Math.min(...points.map(p=>p[1])),
      Math.max(...points.map(p=>p[0])),Math.max(...points.map(p=>p[1]))];
  }
  for (const mark of markups) {
    const r=entry(mark,"Rect");
    if (r instanceof PDFArray) mark.set(name("Rect"),context.obj(rect(...nums(r))));
    const quad=entry(mark,"QuadPoints");
    if (quad instanceof PDFArray) {
      const values=nums(quad),result=[];
      for (let i=0;i<values.length;i+=2) result.push(...project(values[i],values[i+1]));
      mark.set(name("QuadPoints"),context.obj(result));
    }
  }
  if (expand) {
    for (const label of ["MediaBox","CropBox","BleedBox","TrimBox","ArtBox"]) {
      const box=entry(page.node,label);
      if (box instanceof PDFArray) page.node.set(name(label),context.obj(rect(...nums(box))));
    }
  }
  return doc.save({useObjectStreams:true});
}

function imageCandidates(doc) {
  const matches=[];
  for (const [ref,stream] of doc.context.enumerateIndirectObjects()) {
    if (!(stream instanceof PDFRawStream)) continue;
    const dict=stream.dict;
    if (text(entry(dict,"Subtype"))!=="Image" || text(entry(dict,"Filter"))!=="DCTDecode"
      || !["DeviceRGB","DeviceGray"].includes(text(entry(dict,"ColorSpace")))) continue;
    if (["SMask","Mask","Decode","DecodeParms","Alternates","ImageMask"].some(key=>dict.has(name(key)))) continue;
    const width=entry(dict,"Width")?.asNumber(),height=entry(dict,"Height")?.asNumber();
    if (!(width>=900 && height>=900 && width*height<=26_000_000) || stream.contents.length>16*1024*1024 || stream.contents.length<180_000) continue;
    matches.push({ref,stream,width,height});
  }
  return matches;
}

export async function smallerPdf(bytes,quality) {
  const doc=await PDFDocument.load(bytes,options);
  editablePages(doc);
  if (doc.catalog.has(name("Perms"))) throw new Error("Signed PDFs cannot be compressed safely.");
  const presets={detail:[.88,2600],balanced:[.78,1950],small:[.66,1450]};
  const [ratio,cap]=presets[quality] || presets.detail;
  let changed=0,sample=null;
  for (const {ref,stream,width,height} of imageCandidates(doc).slice(0,100)) {
    let image;
    try {
      image=await createImageBitmap(new Blob([stream.contents],{type:"image/jpeg"}));
      if (image.width!==width || image.height!==height) continue;
      const sampleCanvas=new OffscreenCanvas(48,48);
      const sampleContext=sampleCanvas.getContext("2d",{willReadFrequently:true});
      sampleContext.drawImage(image,0,0,48,48);
      const pixels=sampleContext.getImageData(0,0,48,48).data;
      const unique=new Set();
      let colored=0;
      for(let i=0;i<pixels.length;i+=4) {
        const [r,g,b]=pixels.subarray(i,i+3);
        unique.add((r>>4)*256+(g>>4)*16+(b>>4));
        colored+=Math.max(r,g,b)-Math.min(r,g,b)>28 ? 1 : 0;
      }
      // Preserve scans, line art and white backgrounds containing fine labels.
      if (unique.size<60 || colored<350) continue;
      const scale=Math.min(1,cap/Math.max(width,height));
      const canvas=new OffscreenCanvas(Math.round(width*scale),Math.round(height*scale));
      canvas.getContext("2d",{alpha:false}).drawImage(image,0,0,canvas.width,canvas.height);
      const jpeg=await canvas.convertToBlob({type:"image/jpeg",quality:ratio});
      if (jpeg.size>=stream.contents.length*.95) continue;
      const dict=stream.dict.clone(doc.context);
      dict.set(name("Width"),PDFNumber.of(canvas.width));dict.set(name("Height"),PDFNumber.of(canvas.height));
      dict.set(name("ColorSpace"),name("DeviceRGB"));
      doc.context.assign(ref,PDFRawStream.of(dict,new Uint8Array(await jpeg.arrayBuffer())));
      if (!sample) sample=jpeg;
      changed++;
    } finally { image?.close(); }
  }
  if (!changed) return {changed:0,bytes};
  const output=await doc.save({useObjectStreams:true});
  return output.length<bytes.length ? {changed,bytes:output,sample} : {changed:0,bytes};
}

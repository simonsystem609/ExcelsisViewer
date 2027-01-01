const crypto=require("node:crypto");
const fs=require("node:fs/promises");
const path=require("node:path");

const MAX_PNG_BYTES=32*1024*1024;
const MAX_DRAFT_BYTES=48*1024*1024;
const MAX_SEARCH_BYTES=48*1024*1024;
const MAX_SEARCH_FILES=350;
const PNG=Buffer.from([137,80,78,71,13,10,26,10]);
const sha=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
const isPdf=bytes=>bytes.subarray(0,1024).includes(Buffer.from("%PDF-"));

function checkImage(value) {
  const bytes=Buffer.from(value || []);
  if (bytes.length<24 || bytes.length>MAX_PNG_BYTES || !bytes.subarray(0,8).equals(PNG)
      || bytes.subarray(12,16).toString("ascii")!=="IHDR") throw new Error("Expected a bounded PNG image.");
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if (!width || !height || width*height>40_000_000) throw new Error("The image exceeds the 40 megapixel limit.");
  return bytes;
}

function safeTemplate(value) {
  return typeof value==="string" && value.length<=1000 && !/[\0\u202a-\u202e]/u.test(value);
}

function safeSpecs(value) {
  if (!Array.isArray(value) || !value.length || value.length>200) return null;
  let length=0;
  return value.map(spec=>{
    if (!spec || !["shape","image"].includes(spec.kind)) throw new Error("Invalid object clipboard item.");
    const result={kind:spec.kind};
    for (const key of ["x","y","width","height","opacity","strokeWidth","graphicAngle"]) {
      if (spec[key]===undefined) continue;
      if (!Number.isFinite(spec[key]) || Math.abs(spec[key])>2e5) throw new Error("Invalid object clipboard dimensions.");
      result[key]=spec[key];
    }
    if (!(result.width>0 && result.height>0)) throw new Error("Invalid object clipboard size.");
    for (const key of ["filled","strokeEnabled","flipX","flipY","reverse"]) result[key]=spec[key]===true;
    for (const key of ["shape","color","fillColor","note"]) {
      if (spec[key]===undefined) continue;
      if (!safeTemplate(spec[key])) throw new Error("Invalid object clipboard property.");
      result[key]=spec[key];
    }
    if (spec.vector!==undefined) {
      const counts={M:2,L:2,C:6,Z:0};
      if (!Array.isArray(spec.vector) || !spec.vector.length || spec.vector.length>1000
          || spec.vector.some(cmd=>!Array.isArray(cmd)||!Object.hasOwn(counts,cmd[0])||cmd.length!==counts[cmd[0]]+1
            || cmd.slice(1).some(n=>!Number.isFinite(n)||Math.abs(n)>4))) throw new Error("Invalid vector clipboard data.");
      if ((length+=spec.vector.length*100)>MAX_PNG_BYTES) throw new Error("Object clipboard data is too large.");
      result.vector=spec.vector.map(command=>[...command]);
    }
    if (spec.clip) {
      if (!Array.isArray(spec.clip) || spec.clip.length!==4 || !spec.clip.every(n=>Number.isFinite(n)&&n>=0&&n<=1)) throw new Error("Invalid graphic clip.");
      result.clip=[...spec.clip];
    }
    if (spec.assetDataUrl!==undefined) {
      const prefix="data:image/png;base64,";
      if (typeof spec.assetDataUrl!=="string" || !spec.assetDataUrl.startsWith(prefix)
          || (length+=spec.assetDataUrl.length)>MAX_PNG_BYTES) throw new Error("Object clipboard data is too large.");
      checkImage(Buffer.from(spec.assetDataUrl.slice(prefix.length),"base64"));
      result.assetDataUrl=spec.assetDataUrl;
    }
    return result;
  });
}

function createPdfDesktop({app,dialog,clipboard,nativeImage,safeStorage,sequence,canUseClipboard,requirePath,grantPath,openFile}) {
  let graphics=null;
  const searchJobs=new Map(), drafts=new Map();
  function requireActive(event) {
    if (!event.sender.isFocused() || event.sender.isDestroyed()) throw new Error("Focus the PDF before using this command.");
  }
  async function copy(event, bytes, payload) {
    requireActive(event);
    if (!canUseClipboard()) throw new Error("Finish the pending File Cut before copying graphics.");
    const input=checkImage(bytes);
    const objects=safeSpecs(payload);
    const picture=nativeImage.createFromBuffer(input);
    if (picture.isEmpty()) throw new Error("Windows could not decode the copied image.");
    graphics=null;
    clipboard.writeImage(picture);
    let id=0;
    try { id=await sequence(); } catch { /* Standard PNG remains available. */ }
    if (id && canUseClipboard() && !event.sender.isDestroyed() && event.sender.isFocused()) {
      const current=clipboard.readImage();
      if (!current.isEmpty() && sha(current.toBitmap())===sha(picture.toBitmap()) && await sequence()===id) {
        graphics={id,objects};
      }
    }
    return {ok:true};
  }
  async function paste(event) {
    requireActive(event);
    const previous=graphics;
    let before=0;
    try { before=await sequence(); } catch { /* Read an external image only. */ }
    requireActive(event);
    const picture=clipboard.readImage();
    if (picture.isEmpty()) { graphics=null;return null; }
    const dimensions=picture.getSize();
    if (dimensions.width*dimensions.height>40_000_000) throw new Error("The clipboard image exceeds the 40 megapixel limit.");
    const png=checkImage(picture.toPNG());
    const same=previous && before && previous.id===before && before===await sequence().catch(()=>0) && graphics===previous;
    if (!same && graphics===previous) graphics=null;
    return {png:new Uint8Array(png),objects:same ? previous.objects : null};
  }
  async function exportCopy(event, bytes, suggestedName, format) {
    requireActive(event);
    let content;
    if (format==="png") content=checkImage(bytes);
    else if (format==="pdf") {
      content=Buffer.from(bytes);
      if (content.length>512*1024*1024 || !isPdf(content)) throw new Error("Invalid PDF copy.");
    } else throw new Error("Unsupported export format.");
    const extension="."+format;
    const candidate=path.basename(String(suggestedName||"drawing").replace(/[<>:"|?*\x00-\x1f]/g,"_")).slice(0,230);
    const reply=await dialog.showSaveDialog({
      title:format==="png" ? "Save area as PNG" : "Save PDF copy",
      defaultPath:candidate.toLowerCase().endsWith(extension)?candidate:candidate+extension,
      filters:[{name:format.toUpperCase(),extensions:[format]}],
    });
    if (reply.canceled || event.sender.isDestroyed()) return {canceled:true};
    const destination=reply.filePath;
    if (!destination?.toLowerCase().endsWith(extension)) throw new Error("Choose a filename ending in "+extension+".");
    try { await fs.writeFile(destination,content,{flag:"wx",mode:0o600}); }
    catch (error) {
      if (error.code==="EEXIST") throw new Error("A file already has that name. Choose a new filename.");
      throw error;
    }
    return {ok:true,name:path.basename(destination)};
  }
  async function search(event,method,id,page) {
    const owner=event.sender.id;
    if (method==="begin") {
      requireActive(event);
      const choice=await dialog.showOpenDialog({title:"Choose a folder of PDFs",properties:["openDirectory"]});
      if (choice.canceled || event.sender.isDestroyed()) return null;
      const root=await fs.realpath(choice.filePaths[0]);
      const dir=await fs.opendir(root);
      const entries=new Map();
      for await (const entry of dir) {
        if (!entry.isFile() || !/\.pdf$/i.test(entry.name)) continue;
        entries.set(crypto.randomUUID(),path.join(root,entry.name));
        if (entries.size>=MAX_SEARCH_FILES) break;
      }
      const job={entries,opened:Date.now(),inFlight:false};
      searchJobs.set(owner,job);
      event.sender.once("destroyed",()=>searchJobs.delete(owner));
      return {files:[...entries].map(([id,file])=>({id,name:path.basename(file)})).sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})),
        limited:entries.size===MAX_SEARCH_FILES,folder:path.basename(root)};
    }
    const job=searchJobs.get(owner);
    if (method==="clear") { searchJobs.delete(owner);return true; }
    const file=job?.entries.get(String(id));
    if (!file || Date.now()-job.opened>20*60*1000||job.inFlight) throw new Error("This folder search result has expired.");
    job.inFlight=true;
    try {
      const stat=await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size>MAX_SEARCH_BYTES) return null;
      if (method==="open") {
        requireActive(event);
        if (!job.identities?.has(id) || job.identities.get(id)!==identity(stat)) throw new Error("The PDF changed. Refresh the folder search.");
        grantPath(owner,file);
        return openFile(event,file,page);
      }
      if (method!=="read") throw new Error("Unsupported folder search action.");
      const real=await fs.realpath(file);
      if (path.normalize(real).toLowerCase()!==path.normalize(file).toLowerCase()) return null;
      const handle=await fs.open(file,"r");
      let bytes;
      try {
        const opened=await handle.stat();
        if (identity(opened)!==identity(stat)) return null;
        bytes=await handle.readFile();
      } finally { await handle.close(); }
      if (searchJobs.get(owner)!==job || !isPdf(bytes)) return null;
      (job.identities ||= new Map()).set(id,identity(stat));
      return new Uint8Array(bytes);
    } finally { job.inFlight=false; }
  }
  function identity(stat) { return [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(":"); }

  async function recovery(event,method,filePath,record) {
    const file=requirePath(event,filePath);
    const folder=path.join(app.getPath("userData"),"PdfRecovery");
    const target=path.join(folder,sha(path.normalize(file).toLowerCase())+".journal");
    if (drafts.has(target)) await drafts.get(target).catch(()=>{});
    if (method==="read") {
      const stat=await fs.stat(target).catch(()=>null);
      if (!stat || !stat.isFile() || stat.size>MAX_DRAFT_BYTES*1.6) return null;
      const stored=await fs.readFile(target);
      if (!stored.length) return null;
      const json=JSON.parse(await safeStorage.decryptStringAsync(stored));
      if (json.version!==1 || !/^[0-9a-f]{64}$/.test(json.digest)) return null;
      const bytes=Buffer.from(json.pdf,"base64");
      return bytes.length<=MAX_DRAFT_BYTES && isPdf(bytes) ? {digest:json.digest,pdf:new Uint8Array(bytes)} : null;
    }
    if (!["write","retire"].includes(method)) throw new Error("Unsupported recovery action.");
    const job=(async()=>{
      await fs.mkdir(folder,{recursive:true});
      const tmp=target+".next";
      try {
        if (method==="retire") {
          await fs.writeFile(tmp,Buffer.alloc(0),{mode:0o600});
        } else {
          const content=Buffer.from(record?.pdf || []);
          if (!/^[0-9a-f]{64}$/.test(record?.digest || "") || content.length>MAX_DRAFT_BYTES || !isPdf(content)) {
            throw new Error("The recovery draft exceeds the 48 MiB limit or is invalid.");
          }
          if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error("Windows recovery encryption is unavailable.");
          const envelope=await safeStorage.encryptStringAsync(JSON.stringify({version:1,digest:record.digest,pdf:content.toString("base64")}));
          if (event.sender.isDestroyed()) return;
          await fs.writeFile(tmp,envelope,{mode:0o600});
        }
        await fs.rename(tmp,target);
      } catch (error) { throw new Error(error.code ? "Could not write the local recovery draft." : error.message); }
    })();
    drafts.set(target,job);
    try { await job; }
    finally { if (drafts.get(target)===job) drafts.delete(target); }
    return true;
  }
  return {copy,paste,exportCopy,search,recovery};
}

module.exports={createPdfDesktop};

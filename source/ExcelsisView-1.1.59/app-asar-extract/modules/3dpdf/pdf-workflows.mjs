import { createPdfCommandMenu, menuCommand } from "./pdf-command-menu.mjs";
import { askPdfAction } from "./pdf-action-dialog.mjs";
import { formatPageRanges, selectedPages } from "./print-layout.mjs";
import { containsPoint } from "./pdf-selection.mjs";

export function createPdfWorkflows(env) {
  const ui=name=>document.getElementById("pdf"+name);
  const menus=createPdfCommandMenu(ui("Commands"));
  const scroller=ui("Scroller"),sidebar=ui("SidebarPanel"),thumbs=ui("Thumbnails");
  const tools=env.editor;
  const thumbnails=new Set();
  const calibrations=new WeakMap();
  const back=[];
  let area=null, lastThumb=null, job=0, pane="pages", beforeResults="pages";
  let measurementResult=null, areaSearchMark=null, folderRunning=false, reorderFrom=null;

  function status(message) { env.status(message); }
  const cmd=(label,run,options={})=>menuCommand(label,run,{error:error=>status(error.message),...options});
  const number=()=>env.currentPage();
  const current=()=>env.entry(number());
  const total=()=>env.pdf()?.numPages || 0;
  const state=()=>[env.generation(),tools.revision];
  const same=([doc,revision])=>doc===env.generation() && revision===tools.revision;
  const canEdit=()=>!!env.pdf() && !env.readOnly() && !tools.isBusy();
  const pageNumbers=()=>thumbnails.size ? [...thumbnails].sort((a,b)=>a-b) : [number()];
  const indices=()=>pageNumbers().map(index=>index-1);
  const matters=area=>area?.entry?.pageElement.isConnected && same(area.state) && area.entry.pageNumber===number();
  const pointBox=b=>[b.x,b.y,b.x+b.width,b.y+b.height];

  function invalidateArea() {
    area?.outline.remove();area=null;
    areaSearchMark?.remove();areaSearchMark=null;
  }

  function clear() {
    job++;
    invalidateArea();
    thumbnails.clear(); lastThumb=null;
    reorderFrom=null;back.length=0;
    measurementResult?.remove();measurementResult=null;
    sidebar.replaceChildren();
    closeResults();
    menus.close();
  }

  function changed() {
    job++;
    invalidateArea();
    if (pane==="results") closeResults();
  }

  function pageChanged() {
    if (area && area.entry.pageNumber!==number()) invalidateArea();
    measurementResult?.remove();measurementResult=null;
    menus.close();
  }

  function openMenu(button,title,commands) {
    if (!env.pdf()) return;
    if (menus.open) return menus.close();
    menus.from(button,title,commands);
  }

  function clip() {
    return matters(area) ? { page:area.entry.pageNumber,box:pointBox(area.bounds) } : null;
  }

  function selectArea(finish=null) {
    tools.tool("area","Drag a rectangle around the part of the sheet you need.",(entry,bounds)=>{
      invalidateArea();
      const [x0,y0,x1,y1]=entry.page.view;
      const x=Math.max(x0,bounds.x),y=Math.max(y0,bounds.y);
      const width=Math.min(x1,bounds.x+bounds.width)-x,height=Math.min(y1,bounds.y+bounds.height)-y;
      if (width<2 || height<2) return status("Drag a larger area on the sheet.");
      bounds={x,y,width,height};
      area={entry,bounds,state:state(),outline:tools.selectionElement(entry,bounds)};
      area.outline.classList.add("pdf-selected-area");
      const mm=(entry.page.userUnit||1)*25.4/72;
      status(`Area · ${(width*mm).toFixed(1)} × ${(height*mm).toFixed(1)} mm. Right-click for area actions.`);
      return finish?.(area);
    });
  }

  function withArea(action,always=false) {
    if (!always && matters(area)) return action(area);
    selectArea(action);
  }

  function zoomHere({entry,bounds}) {
    back.push(env.capture());
    env.zoomBox(entry,bounds);
  }

  function goBack() {
    const view=back.pop();
    if (view) env.restore(view);
  }

  function areaCommands() {
    return [
      cmd("Zoom here",()=>withArea(zoomHere)),
      cmd("Print area",()=>withArea(()=>env.print({area:true,clip:clip()}))),
      cmd("Save area as PNG…",()=>withArea(exportArea)),
      cmd("Find similar symbol…",()=>withArea(findSymbols)),
      tools.mode==="text" && cmd("Recognize area",()=>withArea(({entry,bounds})=>tools.recognizeRegion(entry,bounds)),{disabled:!canEdit()}),
      cmd("Clear area",invalidateArea),
    ];
  }

  async function saveCopy(output,suffix,format="pdf") {
    const safe=env.label().replace(/\.pdf$/i,"");
    return env.saveCopy(output,`${safe}-${suffix}.${format}`,format);
  }

  async function exportArea(selected) {
    const token=state();
    const settings=await askPdfAction("Save area as PNG",[{id:"dpi",label:"Resolution",value:"300",
      values:[["150","150 DPI"],["300","300 DPI"],["600","600 DPI"]]}],{apply:"Save PNG"});
    if (!settings || !same(token)) return;
    await env.withClean(async doc=>{
      const page=await doc.getPage(selected.entry.pageNumber);
      const rendered=await env.renderRegion(page,selected.bounds,Number(settings.dpi)/72);
      if (!same(token)) return;
      const blob=await new Promise(resolve=>rendered.canvas.toBlob(resolve,"image/png"));
      if (!blob) throw new Error("Could not encode the selected area.");
      await saveCopy(new Uint8Array(await blob.arrayBuffer()),"area","png");
    });
  }

  function setPane(next) {
    if (pane!=="results" && next==="results") beforeResults=pane;
    pane=next;
    thumbs.hidden=pane!=="pages";sidebar.hidden=pane==="pages";
    ui("PagesTab").setAttribute("aria-pressed",String(pane==="pages"));
    ui("OutlineTab").setAttribute("aria-pressed",String(pane==="outline"));
  }

  function closeResults() {
    job++;
    if (folderRunning) env.desktop?.searchPdfFolder?.("clear").catch(()=>{});
    folderRunning=false;
    setPane("pages");
    sidebar.replaceChildren();
  }

  function renderOutline() {
    const doc=env.pdf();
    if (!doc) return;
    setPane("outline");
    sidebar.replaceChildren();
    return doc.getOutline().then(outline=>{
      if (env.pdf()!==doc || pane!=="outline") return;
      if (!outline?.length) { sidebar.textContent="This PDF has no bookmarks.";return; }
      let count=0;
      const add=(items,parent,depth)=>{
        for (const item of items || []) {
          if (++count>2500 || depth>32) break;
          const link=document.createElement("button");
          link.type="button";link.textContent=String(item.title || "Bookmark");
          link.style.paddingInlineStart=`${8+Math.min(16,depth)*8}px`;
          link.disabled=!item.dest;
          link.addEventListener("click",()=>follow(item.dest).catch(error=>status(error.message)));
          parent.append(link);
          add(item.items,parent,depth+1);
        }
      };
      add(outline,sidebar,0);
    });
  }

  async function follow(destination) {
    const doc=env.pdf();
    const token=state();
    const resolved=typeof destination==="string" ? await doc.getDestination(destination) : destination;
    if (!resolved?.length || !same(token)) throw new Error("The internal link destination is unavailable.");
    const [pageRef,fit,x,y,zoom]=resolved;
    const target=Number.isInteger(pageRef) ? pageRef+1 : await doc.getPageIndex(pageRef)+1;
    if (same(token) && target>=1 && target<=doc.numPages) {
      back.push(env.capture());
      env.go(target);
      if (fit?.name==="XYZ") env.focusDestination(target,x,y,zoom);
    }
  }

  async function linksAt(entry,point,linkMenu=false) {
    const token=state();
    const marks=await (entry.linkAnnotations ||= entry.page.getAnnotations({intent:"display"}));
    if (!same(token)) return;
    const link=marks.find(mark=>mark.subtype==="Link" && mark.dest && !mark.hidden && !mark.noView
      && mark.rect?.length===4 && containsPoint({x:mark.rect[0],y:mark.rect[1],width:mark.rect[2]-mark.rect[0],height:mark.rect[3]-mark.rect[1]},...point));
    if (linkMenu) return link ? [cmd("Follow internal link",()=>follow(link.dest)),cmd("Back",goBack,{disabled:!back.length})] : [];
    if (link) await follow(link.dest);
  }

  function startMeasure() {
    const entry=current();
    if (!entry) return;
    return askPdfAction("Measure a drawing",[
      {id:"type",label:"Measure",value:"distance",values:[["distance","Distance"],["angle","Angle"],["area","Area"],["calibrate","Set scale from a known distance"]]},
    ],{apply:"Start"}).then(async form=>{
      if (!form || !entry.pageElement.isConnected) return;
      const {measurement}=await import("./pdf-analysis.mjs");
      const points=[];
      const need=form.type==="angle" ? 3 : 2;
      const areaMode=form.type==="area";
      const paper=(entry.page.userUnit||1)*25.4/72;
      const finish=async()=>{
        if (form.type==="calibrate") {
          const length=measurement(points,"distance",paper);
          if (!length) throw new Error("Choose two distinct points.");
          const scale=await askPdfAction("Calibrate this sheet",[
            {id:"known",label:"Known length",type:"number",min:.001,step:"any",required:true},
            {id:"unit",label:"Unit",value:"mm",values:[["mm","mm"],["cm","cm"],["m","m"],["in","in"],["ft","ft"]]},
          ],{note:`On paper, these points are ${length.toFixed(2)} mm apart.`});
          if (!scale || !entry.pageElement.isConnected) return;
          calibrations.set(entry,{factor:Number(scale.known)/length*paper,unit:scale.unit,ratio:Number(scale.known)/length});
          status(`Page ${entry.pageNumber} calibrated in ${scale.unit}.`);
          return;
        }
        const scale=calibrations.get(entry);
        const value=measurement(points,form.type,scale?.factor || paper);
        const unit=form.type==="angle"?"°":(scale?.unit||"paper mm")+(areaMode?"²":"");
        status(`${value.toFixed(2)} ${unit}${scale && form.type!=="angle" ? " · calibrated" : ""}`);
        measurementResult?.remove();
        const mark=document.createElement("output");
        mark.className="pdf-measure-result";
        mark.textContent=`${value.toFixed(2)} ${unit}`;
        const [left,top]=entry.displayViewport.convertToViewportPoint(...points.at(-1));
        mark.style.left=`${Math.max(0,Math.min(left+5,entry.displayViewport.width-120))}px`;
        mark.style.top=`${Math.max(0,top-28)}px`;
        entry.editorLayer.append(mark);
        measurementResult=mark;
      };
      function next() {
        tools.tool("measure",form.type==="calibrate"?"Calibrate · pick the "+(points.length?"second":"first")+" point"
          :`${form.type==="angle"?"Angle":areaMode?"Area":"Distance"} · Pick point ${points.length+1}${areaMode && points.length>=3 ? " or click the first point to finish" : ""}`,
          async (target,point)=>{
            if (target!==entry) {status("Measure on the starting sheet.");next();return;}
            if (areaMode && points.length>=3 && Math.hypot(points[0][0]-point[0],points[0][1]-point[1])*entry.displayViewport.scale<10) {
              await finish();return;
            }
            points.push(point);
            if ((!areaMode && points.length===need) || points.length>=60) await finish();
            else next();
          },{point:true});
      }
      next();
    });
  }

  function jobPane(title,token) {
    setPane("results");
    const backButton=button("Back",()=>{job++;if(folderRunning)env.desktop?.searchPdfFolder?.("clear").catch(()=>{});folderRunning=false;
      if(beforeResults==="outline")renderOutline().catch(error=>status(error.message));else closeResults();});
    const label=document.createElement("strong");label.textContent=title;
    const info=document.createElement("p");info.setAttribute("role","status");
    const stop=button("Stop",()=>{if(token===job)job++;folderRunning=false;
      info.textContent="Stopped. Results so far are shown below.";stop.disabled=true;});
    sidebar.replaceChildren(backButton,label,info,stop);
    return {info,stop};
  }

  function button(label,invoke) {
    const item=document.createElement("button");item.type="button";item.textContent=label;
    item.addEventListener("click",()=>Promise.resolve().then(invoke).catch(error=>status(error.message)));
    return item;
  }

  async function findSymbols(selection) {
    const settings=await askPdfAction("Find similar symbols",[
      {id:"pages",label:"Pages",value:String(number()),maxLength:200,required:true},
      {id:"rotation",label:"Include quarter turns",type:"checkbox"},
    ],{note:"Enter all, a page, or a range such as 1,3–5.",apply:"Find symbols"});
    if (!settings || !matters(selection)) return;
    const pages=selectedPages(settings.pages.replaceAll("–","-"),total(),{strict:true});
    if (!pages.length) throw new Error("Enter a valid set of pages.");
    const {symbolPattern,symbolMatches}=await import("./pdf-analysis.mjs");
    const token=++job,identity=state(),{info,stop}=jobPane("Similar symbols",token);
    let likely=0,uncertain=0,reviewed=0;
    await env.withClean(async doc=>{
      const page=await doc.getPage(selection.entry.pageNumber);
      const source=await env.renderRegion(page,selection.bounds,1.8);
      const pattern=symbolPattern(source.canvas);
      for (const sheet of pages) {
        if (token!==job || !same(identity)) return;
        info.textContent=`Checked ${reviewed} of ${pages.length} · ${likely} likely · ${uncertain} uncertain`;
        const target=await doc.getPage(sheet);
        const drawing=await env.renderRegion(target,null,0,1100);
        const swapped=(target.rotate-page.rotate)%180!==0;
        const ratio=drawing.viewport.scale/source.viewport.scale;
        const dimensions={width:(swapped?source.canvas.height:source.canvas.width)*ratio,height:(swapped?source.canvas.width:source.canvas.height)*ratio};
        const found=await symbolMatches(drawing.canvas,pattern,dimensions,{
          quarterTurns:settings.rotation,isCurrent:()=>token===job&&same(identity),
          pause:()=>new Promise(resolve=>setTimeout(resolve,0)),
        });
        if (token!==job || !same(identity)) return;
        reviewed++;
        for (const [index,result] of found.entries()) {
          const firm=result.error<.09;
          if (firm) likely++;else uncertain++;
          const buttonLabel=`Page ${sheet} · ${firm?"Likely":"Uncertain"} · ${index+1}`;
          const row=document.createElement("div");row.className="pdf-result-row";
          const select=button(buttonLabel,()=>{
            if (!same(identity)) return;
            env.go(sheet);
            const entry=env.entry(sheet);
            const a=drawing.viewport.convertToPdfPoint(result.x,result.y),b=drawing.viewport.convertToPdfPoint(result.x+result.width,result.y+result.height);
            const bounds={x:Math.min(a[0],b[0]),y:Math.min(a[1],b[1]),width:Math.abs(a[0]-b[0]),height:Math.abs(a[1]-b[1])};
            if (entry) {
              areaSearchMark?.remove();areaSearchMark=tools.selectionElement(entry,bounds);
              env.reveal(entry,bounds);
            }
          });
          const exclude=button("×",()=>{row.remove();if(firm)likely--;else uncertain--;summary();});
          exclude.setAttribute("aria-label","Exclude this symbol match");
          row.append(select,exclude);sidebar.append(row);
        }
      }
    });
    function summary() {info.textContent=`${likely} likely · ${uncertain} uncertain · ${reviewed} pages checked`;}
    if(token===job) {summary();stop.disabled=true;}
  }

  async function folderSearch() {
    if (!env.desktop?.searchPdfFolder) throw new Error("Folder search is available on Windows.");
    const form=await askPdfAction("Search PDF folder",[{id:"query",label:"Search text",value:ui("Search").value,maxLength:100,required:true}],
      {apply:"Choose folder"});
    if (!form?.query.trim()) return;
    const token=++job;
    const request=await env.desktop.searchPdfFolder("begin");
    if (!request || token!==job) return;
    const {info,stop}=jobPane(`Results in ${request.folder || "selected folder"}`,token);
    folderRunning=true;
    const query=form.query.trim().toLocaleLowerCase();
    let scanned=0,unreadable=0,hits=0;
    try {
      for (const file of request.files) {
        if (token!==job) return;
        let other;
        try {
          const bytes=await env.desktop.searchPdfFolder("read",file.id);
          if (!bytes) {unreadable++;continue;}
          other=await env.openOther(new Uint8Array(bytes),{check3d:true});
          for (let n=1;n<=other.doc.numPages;n++) {
            if (token!==job) return;
            const page=await other.doc.getPage(n);
            const content=await page.getTextContent();
            if (token!==job) return;
            const match=content.items.map(item=>item.str || "").join(" ").toLocaleLowerCase().includes(query);
            if (!match) continue;
            hits++;
            const go=button(`${file.name} · page ${n}`,()=>env.desktop.searchPdfFolder("open",file.id,n));
            go.title="Result from saved PDF";
            sidebar.append(go);
            if (hits>=600) break;
          }
        } catch {unreadable++;}
        finally { if (other) await other.destroy();scanned++; }
        info.textContent=`${scanned}/${request.files.length} files · ${hits} matching sheets · ${unreadable} skipped`;
        if (hits>=600) break;
      }
    } finally {folderRunning=false;}
    if (token===job) {stop.disabled=true;if(request.limited)info.textContent+=" · stopped at folder limit";}
  }

  async function compare() {
    const token=state(),pageNumber=number();
    const {comparePdf}=await import("./pdf-analysis.mjs");
    await comparePdf({
      page:pageNumber,valid:()=>same(token)&&pageNumber===number(),openOther:bytes=>env.openOther(bytes,{check3d:true}),
      render:async page=>(await env.renderRegion(page,null,0,1400)).canvas,
      renderCurrent:()=>env.withClean(async doc=>(await env.renderRegion(await doc.getPage(pageNumber),null,0,1400)).canvas),
    });
  }

  async function organize(action,target=null) {
    if (!canEdit()) throw new Error("The PDF is read-only.");
    const token=state(), list=indices();
    let insertBytes=null;
    if (action==="move" && target==null) {
      const cursor=await askPdfAction("Move selected pages",[{id:"page",label:"Insert before page",type:"number",min:1,max:total()+1,step:1,value:number(),required:true}],
        {note:`Use ${total()+1} to move to the end.`});
      if (!cursor || !same(token)) return;
      target=Number(cursor.page)-1;
    }
    if (action==="insert") {
      const input=await askPdfAction("Insert pages",[
        {id:"kind",label:"Source",values:[["blank","Blank page"],["pdf","Another PDF"]],value:"blank"},
        {id:"file",label:"PDF to insert",type:"file",accept:"application/pdf,.pdf"},
        {id:"page",label:"Insert before page",type:"number",min:1,max:total()+1,step:1,value:Math.min(total()+1,number()+1),required:true},
      ],{apply:"Insert",validate:form=>{if(form.kind==="pdf"&&!form.file)throw new Error("Choose the PDF to insert.");}});
      if (!input || !same(token)) return;
      target=Number(input.page)-1;
      if (input.kind==="pdf") {
        if (input.file.size>128*1024*1024) throw new Error("Choose a PDF up to 128 MiB.");
        insertBytes=new Uint8Array(await input.file.arrayBuffer());
        const valid=await env.openOther(insertBytes,{check3d:true});
        await valid.destroy();
      }
    }
    await env.editPages(async bytes=>{
      const {pageOperation}=await import("./pdf-document-tools.mjs");
      if (action==="delete") {
        const warning=await pageOperation(bytes,{action,indices:list});
        const answer=await askPdfAction("Delete selected pages?",[],{apply:"Delete pages",
          note:`Remove page(s) ${formatPageRanges(warning.pages)}.${warning.affected ? ` This will clear ${warning.affected} internal reference(s).` : ""}`});
        if (!answer || !same(token)) return null;
      }
      const result=await pageOperation(bytes,{action,indices:list,target,insertBytes,confirmRemoval:true});
      return same(token) ? result : null;
    });
  }

  async function extract() {
    const pages=indices(), token=state();
    const answer=await askPdfAction("Extract sheets",[{id:"output",label:"Save as",value:"one",
      values:[["one","One PDF"],["individual","Separate PDFs"]]}],
      {apply:"Extract",note:`Selected pages ${formatPageRanges(pages.map(n=>n+1))}.`});
    if (!answer || !same(token)) return;
    const {extractPdfPages}=await import("./pdf-document-tools.mjs");
    const bytes=await env.bytes(), groups=answer.output==="one"?[pages]:pages.map(page=>[page]);
    let written=0,omitted=0;
    for (const group of groups) {
      if (!same(token)) break;
      const result=await extractPdfPages(bytes,group);
      const output=await saveCopy(result.bytes,group.length===1 ? `page-${group[0]+1}` : "extracted");
      if (output?.canceled) break;
      written++;omitted+=result.omitted;
    }
    status(`${written} extracted PDF(s) saved.${omitted ? ` ${omitted} link(s) to omitted pages were cleared.` : ""}`);
  }

  function straighten() {
    const entry=current(), token=state();
    if (!entry) return;
    const points=[];
    function next() {
      tools.tool("straighten",`Straighten · pick the ${points.length?"second":"first"} point of a horizontal reference.`,async (target,point)=>{
        if (target!==entry || !same(token)) return;
        points.push(point);
        if (points.length===1) return next();
        const [a,b]=points;
        const screenA=entry.displayViewport.convertToViewportPoint(...a),screenB=entry.displayViewport.convertToViewportPoint(...b);
        const dx=screenB[0]-screenA[0],dy=screenB[1]-screenA[1];
        if (Math.hypot(dx,dy)<6) throw new Error("Choose two distinct points on the scan.");
        let angle=Math.atan2(dy,dx)*180/Math.PI;
        if(angle>90)angle-=180;if(angle<-90)angle+=180;
        if (Math.abs(angle)>25) throw new Error("Choose a nearly horizontal reference line.");
        const settings=await askPdfAction("Straighten scan",[
          {id:"angle",label:"Rotation (degrees)",type:"number",step:"any",min:-25,max:25,value:angle.toFixed(2)},
          {id:"expand",label:"Expand sheet to keep all corners",type:"checkbox"},
        ],{apply:"Review copy",note:"Keeping the original paper size may clip corners."});
        if (!settings || !same(token)) return;
        const {straightenPdfPage}=await import("./pdf-document-tools.mjs");
        const bytes=await env.bytes();
        const output=await straightenPdfPage(bytes,entry.pageNumber-1,Number(settings.angle),settings.expand);
        const review=await env.reviewOutput(bytes,output,entry.pageNumber,"Review straightened copy");
        if (review && same(token)) await saveCopy(output,"straightened");
      },{point:true});
    }
    next();
  }

  async function smaller() {
    const token=state();
    const settings=await askPdfAction("Create a smaller PDF copy",[
      {id:"quality",label:"Image quality",value:"detail",values:[["detail","Preserve fine detail"],["balanced","Balanced"],["small","Smaller file"]]},
    ],{apply:"Estimate size",note:"Eligible large photographs are recompressed. Text and vector artwork keep their detail."});
    if (!settings || !same(token)) return;
    const bytes=await env.bytes(), {smallerPdf}=await import("./pdf-document-tools.mjs");
    const result=await smallerPdf(bytes,settings.quality);
    if (!same(token)) return;
    if (!result.changed) return status("This PDF has no useful photographic image reduction.");
    const summary=`${(bytes.length/1048576).toFixed(2)} → ${(result.bytes.length/1048576).toFixed(2)} MiB`;
    const review=await env.reviewOutput(bytes,result.bytes,number(),"Smaller PDF · "+summary);
    if (review && same(token)) await saveCopy(result.bytes,"smaller");
  }

  function thumbState() {
    for (const item of thumbs.children) item.setAttribute("aria-pressed",String(thumbnails.has(Number(item.dataset.page))));
  }

  function chooseThumb(entry,event) {
    if (event.ctrlKey || event.shiftKey || thumbnails.size) {
      const n=entry.pageNumber;
      if (event.shiftKey && lastThumb) {
        for(let i=Math.min(lastThumb,n);i<=Math.max(lastThumb,n);i++) thumbnails.add(i);
      } else if (thumbnails.has(n)) thumbnails.delete(n);
      else thumbnails.add(n);
      lastThumb=n;thumbState();
      status(`${thumbnails.size} selected sheet(s).`);
    } else env.go(entry.pageNumber);
  }

  function thumbCommands() {
    return [
      cmd("Extract sheets…",extract),
      cmd("Move pages…",()=>organize("move"),{disabled:!canEdit()}),
      cmd("Insert pages…",()=>organize("insert"),{disabled:!canEdit()}),
      cmd("Duplicate pages",()=>organize("duplicate"),{disabled:!canEdit()}),
      cmd("Rotate pages right",()=>organize("rotate-right"),{disabled:!canEdit()}),
      cmd("Rotate pages left",()=>organize("rotate-left"),{disabled:!canEdit()}),
      cmd("Print selected pages",()=>env.print({range:formatPageRanges(pageNumbers())})),
      cmd("Straighten scan",straighten,{disabled:thumbnails.size>1}),
      cmd("Clear page selection",()=>{thumbnails.clear();thumbState();},{disabled:!thumbnails.size}),
      cmd(`Delete ${pageNumbers().length} page(s)`,()=>organize("delete"),{disabled:!canEdit(),danger:true}),
    ];
  }

  function bindThumb(entry) {
    const tile=entry.thumbnailButton;
    tile.addEventListener("click",event=>chooseThumb(entry,event));
    tile.addEventListener("contextmenu",event=>{
      event.preventDefault();
      if (!thumbnails.has(entry.pageNumber)) {thumbnails.clear();thumbnails.add(entry.pageNumber);lastThumb=entry.pageNumber;}
      thumbState();env.go(entry.pageNumber);
      menus.show({x:event.clientX,y:event.clientY,title:`${pageNumbers().length} selected sheet(s)`,commands:thumbCommands(),focus:tile});
    });
    tile.addEventListener("keydown",event=>{
      if (["ArrowLeft","ArrowRight"].includes(event.key)) event.stopPropagation();
      if (event.key==="F10" && event.shiftKey) {
        event.preventDefault();event.stopPropagation();
        if (!thumbnails.size) {thumbnails.add(entry.pageNumber);thumbState();}
        menus.from(tile,"Pages",thumbCommands());
      }
    });
    tile.draggable=true;
    tile.addEventListener("dragstart",event=>{
      if (!canEdit()) {event.preventDefault();return;}
      if (!thumbnails.has(entry.pageNumber)) {thumbnails.clear();thumbnails.add(entry.pageNumber);}
      thumbState();reorderFrom=entry;event.dataTransfer.effectAllowed="move";
      event.dataTransfer.setData("application/x-excelsis-page","page");
    });
    tile.addEventListener("dragover",event=>{
      if (!reorderFrom || !canEdit()) return;
      event.preventDefault();tile.classList.add("insert-before");
    });
    tile.addEventListener("dragleave",()=>tile.classList.remove("insert-before"));
    tile.addEventListener("drop",event=>{
      tile.classList.remove("insert-before");
      if (!reorderFrom) return;
      event.preventDefault();event.stopPropagation();
      reorderFrom=null;
      organize("move",entry.pageNumber-1).catch(error=>status(error.message));
    });
    tile.addEventListener("dragend",()=>{reorderFrom=null;for(const node of thumbs.children)node.classList.remove("insert-before");});
  }

  function pageCommands(entry=current()) {
    return [cmd("Select area",()=>selectArea()),cmd("Zoom box",()=>withArea(zoomHere,true)),
      cmd("Measure…",startMeasure),cmd("Print this page",()=>env.print({range:String(entry.pageNumber)})),
      cmd("Find in document",showFind),cmd("Outline",renderOutline),cmd("Back",goBack,{disabled:!back.length})];
  }
  function onPageAction(action,detail) {
    if (action==="area") return selectArea();
    if (action==="area-menu" && matters(area) && area.entry===detail.entry && containsPoint(area.bounds,...detail.point)) return areaCommands();
    if (action==="page-menu") {
      const rect=scroller.getBoundingClientRect();
      return menus.show({x:rect.left+6,y:rect.top+6,title:`Page ${detail.entry.pageNumber}`,commands:pageCommands(detail.entry),focus:scroller});
    }
    if (action==="link-commands") return linksAt(detail.entry,detail.point,true);
    if (action==="follow-link") return linksAt(detail.entry,detail.point);
  }

  let panArmed=false, panning=null;
  function enablePan() {panArmed=true;status("Drag the sheet to pan.");scroller.classList.add("pdf-pan-armed");}
  scroller.addEventListener("pointerdown",event=>{
    if (!env.pdf() || event.button!==1 && !(panArmed && event.button===0)) return;
    if (event.target.closest("input,textarea,button")) return;
    event.preventDefault();event.stopImmediatePropagation();
    panning={id:event.pointerId,x:event.clientX,y:event.clientY,left:scroller.scrollLeft,top:scroller.scrollTop};
    try {scroller.setPointerCapture(event.pointerId);} catch {}
  },true);
  scroller.addEventListener("pointermove",event=>{
    if (panning?.id!==event.pointerId) return;
    scroller.scrollLeft=panning.left-(event.clientX-panning.x);
    scroller.scrollTop=panning.top-(event.clientY-panning.y);
    env.showScrollThumb();
  });
  const endPan=()=>{panning=null;panArmed=false;scroller.classList.remove("pdf-pan-armed");};
  scroller.addEventListener("pointerup",endPan);
  scroller.addEventListener("pointercancel",endPan);
  scroller.addEventListener("auxclick",event=>{if(event.button===1)event.preventDefault();});
  addEventListener("blur",endPan);
  function showFind() {env.showFind();}
  function fileCommands() {
    const action=(id,label)=>cmd(label,()=>ui(id)?.click(),{disabled:ui(id)?.disabled});
    return [cmd("Open PDF…",()=>document.getElementById("file").click()),
      cmd("Recents",()=>document.getElementById("recentsButton").click()),
      cmd("Search folder…",folderSearch),action("SaveAs","Save As…"),
      cmd("Smaller copy…",smaller),cmd("Export area as PNG…",()=>withArea(exportArea)),
      cmd("Recover work…",env.recover),
      action("RenameFile","Rename File…"),action("CutFile","Cut File"),action("Discard","Discard Changes…"),
      cmd("Delete File…",()=>ui("DeleteFile").click(),{disabled:ui("DeleteFile").disabled,danger:true})];
  }
  const viewCommands=()=>[cmd("Fit width",()=>env.zoom("fit-width")),cmd("Fit page",()=>env.zoom("fit-page")),
    cmd("Actual size",()=>env.zoom("1")),cmd("Pan",enablePan),cmd("Zoom box",()=>withArea(zoomHere,true)),
    cmd("Back",goBack,{disabled:!back.length}),cmd("Rotate view",()=>ui("Rotate").click()),cmd("Outline",renderOutline),
    cmd("Select area",()=>selectArea()),cmd("Measure…",startMeasure),cmd("Compare revisions…",compare)];
  const printCommands=()=>[cmd("Print preview",()=>env.print()),cmd("Current page",()=>env.print({range:String(number())})),
    cmd("Selected sheets",()=>env.print({range:formatPageRanges(pageNumbers())}),{disabled:!thumbnails.size}),
    cmd("Print area",()=>withArea(()=>env.print({clip:clip(),area:true})))];
  const findCommands=()=>[cmd("In this PDF",showFind),cmd("Replace this match",()=>env.replaceFound()),
    cmd("Search folder…",folderSearch),cmd("Find similar symbol…",()=>withArea(findSymbols))];
  for (const [id,label,commands] of [
    ["FileMenuButton","File",fileCommands],["PagesMenuButton","Pages",()=>[
      cmd("Organize pages",()=>{setPane("pages");status("Select sheets in the sidebar. Drag to reorder, or right-click for page actions.");}),
      ...thumbCommands(),cmd("Mirror to new copy…",()=>ui("Mirror").click()),cmd("Scale to new copy…",()=>ui("Scale").click())]],
    ["ViewMenuButton","View",viewCommands],["FindMenuButton","Find",findCommands],["PrintMenuButton","Print",printCommands],
  ]) ui(id).addEventListener("click",()=>openMenu(ui(id),label,commands()));
  ui("OutlineTab").addEventListener("click",()=>renderOutline().catch(error=>status(error.message)));
  ui("PagesTab").addEventListener("click",closeResults);
  ui("FileName").addEventListener("contextmenu",event=>{
    if (!env.pdf()) return;
    event.preventDefault();
    menus.show({x:event.clientX,y:event.clientY,title:env.label(),commands:[
      cmd("Save As…",()=>ui("SaveAs").click()),cmd("Smaller copy…",smaller),cmd("Compare revisions…",compare),
    ]});
  });
  return {clear,changed,pageChanged,bindThumb,onPageAction,clip,smaller,viewCommands};
}

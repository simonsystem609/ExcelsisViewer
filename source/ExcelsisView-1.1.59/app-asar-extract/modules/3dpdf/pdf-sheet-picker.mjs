import { formatPageRanges, selectedPages } from "./print-layout.mjs";

export async function renderSheetTile(pdf, number, signal) {
  const page=await pdf.getPage(number);
  if (signal.aborted) return null;
  const unit=page.getViewport({scale:1});
  const view=page.getViewport({scale:Math.min(140/unit.width,126/unit.height)});
  const canvas=document.createElement("canvas");
  canvas.width=Math.max(1,Math.ceil(view.width));
  canvas.height=Math.max(1,Math.ceil(view.height));
  const task=page.render({canvas,viewport:view,intent:document.hidden ? "print" : "display"});
  const cancel=()=>task.cancel();
  signal.addEventListener("abort",cancel,{once:true});
  try { await task.promise; return canvas; }
  finally { signal.removeEventListener("abort",cancel); }
}

export function installPdfSheetPicker({prefix,button,field,pdf,canOpen=()=>true,
  readRange=()=>field.value, onApply, allowEmpty=false}) {
  const get=suffix=>document.getElementById(prefix+suffix);
  const dialog=get("SheetsDialog"), tiles=get("SheetTiles"), apply=get("SheetsApply"), count=get("SheetsCount");
  let state=null;
  function update() {
    const n=state.selected.size, total=state.document.numPages;
    count.textContent=n===0 && allowEmpty ? "All pages when empty" : `${n} of ${total} selected`;
    apply.disabled=(!allowEmpty && !n) || (n!==total && formatPageRanges(state.selected).length>field.maxLength);
  }
  async function renderVisible(session) {
    if (session.rendering) return;
    session.rendering=true;
    try {
      while (session.queue.length && !session.controller.signal.aborted) {
        const tile=session.queue.shift();
        try {
          const picture=await renderSheetTile(session.document,Number(tile.dataset.page),session.controller.signal);
          if (!picture || session.controller.signal.aborted) continue;
          const canvas=tile.querySelector("canvas");
          canvas.width=picture.width;canvas.height=picture.height;
          canvas.getContext("2d").drawImage(picture,0,0);
        } catch { if (!session.controller.signal.aborted) tile.classList.add("thumbnail-unavailable"); }
      }
    } finally { session.rendering=false; }
  }
  button.addEventListener("click",()=>{
    const documentHandle=pdf();
    if (!documentHandle || !canOpen() || dialog.open) return;
    const range=readRange().trim();
    const session={
      document:documentHandle,controller:new AbortController(),queue:[],rendering:false,observer:null,
      selected:new Set(range ? selectedPages(range,documentHandle.numPages,{strict:true}) : []),
    };
    state=session;
    const children=document.createDocumentFragment();
    for (let number=1;number<=documentHandle.numPages;number++) {
      const tile=document.createElement("label");
      tile.className="print-sheet-tile";
      tile.dataset.page=String(number);
      const canvas=document.createElement("canvas");
      canvas.width=75;canvas.height=100;canvas.setAttribute("aria-hidden","true");
      const check=document.createElement("input");
      check.type="checkbox";check.checked=session.selected.has(number);
      check.addEventListener("change",()=>{
        if (check.checked) session.selected.add(number); else session.selected.delete(number);
        update();
      });
      const caption=document.createElement("span");
      caption.textContent=`Page ${number}`;
      tile.append(canvas,check,caption);
      children.append(tile);
    }
    tiles.replaceChildren(children);
    dialog.showModal();
    tiles.scrollTop=0;
    session.observer=new IntersectionObserver(records=>{
      for (const record of records) if (record.isIntersecting) {
        session.queue.push(record.target);session.observer.unobserve(record.target);
      }
      renderVisible(session);
    },{root:tiles,rootMargin:"160px"});
    for (const tile of tiles.children) session.observer.observe(tile);
    update();
  });
  function toggle(value) {
    if (!state) return;
    state.selected.clear();
    for (const tile of tiles.children) {
      tile.querySelector("input").checked=value;
      if (value) state.selected.add(Number(tile.dataset.page));
    }
    update();
  }
  get("SheetsAll").addEventListener("click",()=>toggle(true));
  get("SheetsClear").addEventListener("click",()=>toggle(false));
  get("SheetsCancel").addEventListener("click",()=>dialog.close());
  apply.addEventListener("click",()=>{
    if (!state || apply.disabled) return;
    const value=state.selected.size===state.document.numPages ? "all" : formatPageRanges(state.selected);
    dialog.close();
    onApply(value);
  });
  dialog.addEventListener("close",()=>{
    state?.controller.abort();state?.observer.disconnect();
    state=null;tiles.replaceChildren();button.focus();
  });
}

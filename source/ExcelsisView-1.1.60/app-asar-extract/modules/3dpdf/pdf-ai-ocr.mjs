import { installPdfSheetPicker } from "./pdf-sheet-picker.mjs";
import { selectedPages } from "./print-layout.mjs";

export function createPdfAiOcr({ api, getPdf, generation, withVisibleCopy, render, publish, status }) {
  const element=suffix=>document.getElementById("pdfAiOcr"+suffix);
  const button=element(""), dialog=element("Dialog"), field=element("Range"), note=element("Message");
  const accept=element("Start"), grid=element("Tiles");
  let running=null, documentAtOpen=null;
  installPdfSheetPicker({
    prefix:"aiOcr",button:grid,field,pdf:()=>documentAtOpen,allowEmpty:true,
    canOpen:()=>getPdf()===documentAtOpen && dialog.open,
    onApply(value) { field.value=value==="all" ? "" : value; },
  });
  element("Cancel").addEventListener("click",()=>dialog.close());
  function cancel() {
    if (!running) return;
    running.cancelled=true;
    api.cancelPdfCodexOcr().catch(()=>{});
  }
  function reset() {
    if (dialog.open) dialog.close();
    const tiles=document.getElementById("aiOcrSheetsDialog");
    if (tiles?.open) tiles.close();
    cancel();
  }
  async function open() {
    if (running) { cancel(); return; }
    if (dialog.open) return;
    documentAtOpen=getPdf();
    if (!documentAtOpen) return;
    field.value="";
    note.textContent="Checking the Codex connection…";
    accept.disabled=true;
    dialog.showModal();
    try {
      const {configured}=await api?.codexOcrStatus?.() || {};
      if (!dialog.open || documentAtOpen!==getPdf()) return;
      accept.disabled=!configured;
      note.textContent=configured ? "Codex receives images of the selected pages, including your current edits." :
        "Set up Codex using AI-OCR-README.md in the installation folder.";
    } catch { note.textContent="The Codex connection is unavailable."; }
  }
  accept.addEventListener("click",async()=>{
    const doc=documentAtOpen;
    if (running || !doc || doc!==getPdf()) return;
    const pages=selectedPages(field.value.trim() || "all",doc.numPages,{strict:true});
    if (!pages.length) {
      note.textContent="Enter a valid page number, list or range.";
      field.focus();
      return;
    }
    dialog.close();
    const ticket=generation();
    const work={cancelled:false};
    running=work;
    button.dataset.running="true";
    let completed=0, recognized=0, failed=0;
    try {
      await withVisibleCopy(async visible=>{
        for (const [index,number] of pages.entries()) {
          if (work.cancelled || ticket!==generation()) break;
          button.textContent=`Cancel AI OCR · ${index+1}/${pages.length}`;
          status(`AI OCR · page ${number} · ${index+1} of ${pages.length}`);
          try {
            const frame=await render(await visible.getPage(number));
            const image=await new Promise(resolve=>frame.canvas.toBlob(resolve,"image/png"));
            if (work.cancelled || ticket!==generation()) break;
            if (!image) throw new Error("Page image is unavailable.");
            const reply=await api.recognizePdfWithCodex(new Uint8Array(await image.arrayBuffer()));
            if (work.cancelled || reply.cancelled || ticket!==generation()) break;
            if (await publish(number,frame,reply.words)) recognized++;
            completed++;
          } catch { failed++; }
        }
      });
      if (ticket===generation()) status(work.cancelled ? `AI OCR cancelled after ${completed} page(s).`
        : `AI OCR finished. ${recognized} page(s) with readable words${failed ? ` · ${failed} failed` : ""}.`);
    } catch (error) {
      if (ticket===generation()) status(error.message || "Could not render the PDF for AI OCR.");
    } finally {
      button.textContent="AI OCR…";
      delete button.dataset.running;
      running=null;
    }
  });
  return {open, reset};
}

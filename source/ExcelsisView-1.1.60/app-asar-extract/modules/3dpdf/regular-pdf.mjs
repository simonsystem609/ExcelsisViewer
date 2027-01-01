import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";
import { viewBounds } from "./pdf-selection.mjs";
import { createPdfWorkflows } from "./pdf-workflows.mjs";
import { askPdfAction } from "./pdf-action-dialog.mjs";
import { looksLikePrcPdf, looksLikeU3dPdf } from "./nano-prc.mjs";
import { createPdfScrollThumb } from "./pdf-scroll-thumb.mjs";
import { showPdfTransformDialog } from "./pdf-transform-dialog.mjs";
import { yieldDocumentWork } from '../shared/document-yield.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "./vendor/pdfjs/pdf.worker.min.mjs",
  import.meta.url,
).href;

const CSS_UNITS = 96 / 72;
const MAX_CANVAS_PIXELS = 32_000_000;
const MIN_DISPLAY_PIXEL_RATIO = 2;
const MAX_CONCURRENT_RENDERS = 2;

function resourceUrl(relativePath) {
  return new URL(`./vendor/pdfjs/${relativePath}`, import.meta.url).href;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function bytesFrom(value) {
  const source = value instanceof Uint8Array ? value : new Uint8Array(value);
  return new Uint8Array(source);
}

function downloadBytes(bytes, fileName, type="application/pdf") {
  const blob = new Blob([bytes], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName || "document.pdf";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createRegularPdfViewer({ onModeChange, onStatus, onPathChange, onStateChange } = {}) {
  const workspace = document.getElementById("pdfWorkspace");
  const pagesElement = document.getElementById("pdfPages");
  const scroller = document.getElementById("pdfScroller");
  const thumbnailsElement = document.getElementById("pdfThumbnails");
  const pageNumberInput = document.getElementById("pdfPageNumber");
  const pageCountElement = document.getElementById("pdfPageCount");
  const zoomSelect = document.getElementById("pdfZoom");
  const zoomCustomOption = document.getElementById("pdfZoomCustom");
  const searchInput = document.getElementById("pdfSearch");
  const searchState = document.getElementById("pdfSearchState");
  const desktopApi = window.pdfApp?.isDesktop ? window.pdfApp : null;
  const saveSplit = document.getElementById("pdfSaveSplit");
  const saveButton = document.getElementById("pdfSave");
  const saveMenuButton = document.getElementById("pdfSaveMenuButton");
  const saveMenu = document.getElementById("pdfSaveMenu");
  const saveAsButton = document.getElementById("pdfSaveAs");

  let documentHandle = null;
  let cleanTile = null;
  let loadingTask = null;
  let sourceBytes = null;
  let sourceLabel = "document.pdf";
  let sourcePath = null;
  let readOnly = false;
  let fileReadOnly = false;
  let encrypted = false;
  let saveBusy = false;
  let printBusy = false;
  let transformBusy = false;
  let generation = 0;
  let rotation = 0;
  let zoomMode = "fit-width";
  let currentPage = 1;
  let pageEntries = [];
  let renderTasks = new Map();
  let pageObserver = null;
  let thumbnailObserver = null;
  let scrollFrame = 0;
  let resizeTimer = 0;
  let searchGeneration = 0;
  let searchMatches = [];
  let searchIndex = -1;
  let pendingWheelZoom = null;
  let wheelZoomFrame = 0;
  let wheelZoomTimer = 0;
  let activeRenderJobs = 0;
  let savedBase = null;
  let originalFingerprint = null;
  let recoveryTimer = 0;
  let compositeTimer = 0;
  let recoveryPending = null;
  let recoveryChecked = false;
  let recoveryError = false;
  let renderedSnapshot = null;
  let workingHistory = [];
  let workingRedo = [];
  let workingDirty = false;
  let requestedPageJump = null;
  const renderJobQueue = [];

  function releaseRenderJob() {
    // Priorities are read when a slot frees up, so the sheet being read now
    // goes before sheets that were only passed while scrolling.
    let best = 0;
    for (let index = 1; index < renderJobQueue.length; index += 1) {
      if (renderJobQueue[index].priority() > renderJobQueue[best].priority()) best = index;
    }
    const [next] = renderJobQueue.splice(best, 1);
    if (next) next.resolve();
    else activeRenderJobs = Math.max(0, activeRenderJobs - 1);
  }

  function acquireRenderJob(priority) {
    if (activeRenderJobs < MAX_CONCURRENT_RENDERS) {
      activeRenderJobs += 1;
      return Promise.resolve(releaseRenderJob);
    }
    return new Promise((resolve) => {
      renderJobQueue.push({
        priority,
        resolve: () => resolve(releaseRenderJob),
      });
    });
  }

  let editorCore = null;
  let editorLoading = null;
  let aiOcr = null, aiOcrLoading = null;
  let desiredEditorMode = "text";
  let firstSharpPage = false;
  const deferredThumbnails = new Set();
  const deferredSheets = new Set();
  function loadEditor() {
    if (editorCore) return Promise.resolve(editorCore);
    if (editorLoading) return editorLoading;
    editorLoading = import("./pdf-editor.mjs").then(({ createPdfEditor }) => {
      editorCore = createPdfEditor({
        pdfjs,
        getCurrentPage: () => currentPage,
        getEntries: () => pageEntries,
        getSourceBytes: () => sourceBytes,
        getSourceLabel: () => sourceLabel,
        onStatus: setStatus,
        onBusyChange: updateSaveControls,
        onChange: editorChanged,
        onPageAction: (action,detail) => workflows.onPageAction(action,detail),
        undoDocument: () => changePageHistory(true),
        redoDocument: () => changePageHistory(false),
        hasPageUndo: () => workingHistory.length>0,
        hasPageRedo: () => workingRedo.length>0,
        clipboard: desktopApi ? {write:desktopApi.copyPdfGraphics,read:desktopApi.readPdfGraphics} : null,
      });
      for (const entry of pageEntries) if (entry) editorCore.attachEntry(entry);
      editorCore.setReadOnly(readOnly || transformBusy);
      editorCore.setEditMode(desiredEditorMode);
      return editorCore;
    }).finally(() => { editorLoading = null; });
    return editorLoading;
  }
  const editor = {
    get mode() { return editorCore?.mode ?? desiredEditorMode; },
    get revision() { return editorCore?.revision ?? 0; },
    isDirty: () => !!editorCore?.isDirty(),
    isBusy: () => !!editorCore?.isBusy(),
    setReadOnly: value => editorCore?.setReadOnly(value),
    setEditMode(mode) { desiredEditorMode = mode; editorCore?.setEditMode(mode); },
    clear() { desiredEditorMode = "text"; editorCore?.clear(); },
    pageChanged: page => editorCore?.pageChanged(page),
    attachEntry: entry => editorCore?.attachEntry(entry),
    refreshEntry: entry => editorCore?.refreshEntry(entry),
    exportBytes: options => editorCore ? editorCore.exportBytes(options) : bytesFrom(sourceBytes),
    tool(...args) {
      const current = generation;
      loadEditor().then(instance => {
        if (current === generation) instance.tool(...args);
      }).catch(error => setStatus(error.message));
    },
    selectionElement: (...args) => editorCore?.selectionElement(...args),
    recognizeRegion: (...args) => loadEditor().then(instance=>instance.recognizeRegion(...args)),
    editFoundText: (...args) => loadEditor().then(instance=>instance.editFoundText(...args)),
  };
  for (const [id, mode] of [["pdfTextMode","text"],["pdfObjectsMode","objects"]]) {
    document.getElementById(id).addEventListener("click", () => {
      if (editorCore) return;
      desiredEditorMode = mode;
      loadEditor().catch(error => setStatus(error.message));
    });
  }
  document.getElementById("pdfEditorBar").addEventListener("click", event => {
    const button=event.target.closest("button");
    if (editorCore || !button || ["pdfTextMode","pdfObjectsMode","pdfAiOcr"].includes(button.id)) return;
    const ticket=generation;
    event.stopImmediatePropagation();
    loadEditor().then(() => {
      if (ticket===generation && button.isConnected && !button.disabled) button.click();
    }).catch(error=>setStatus(error.message));
  }, true);
  document.getElementById("pdfAiOcr").addEventListener("click",()=>{
    const ticket=generation;
    aiOcrLoading ||= import("./pdf-ai-ocr.mjs").then(({createPdfAiOcr})=>{
      aiOcr=createPdfAiOcr({
        api:desktopApi,getPdf:()=>documentHandle,generation:()=>generation,status:setStatus,
        withVisibleCopy:withClean,render:page=>renderRegion(page,null,0,2600),
        async publish(number,frame,words) {
          const current=generation;
          const entry=pageEntries[number-1],instance=await loadEditor();
          return !!entry && current===generation && instance.acceptCodexWords(entry,frame,words);
        },
      });
      return aiOcr;
    }).catch(error=>{ aiOcrLoading=null;throw error; });
    aiOcrLoading.then(control=>{ if (ticket===generation) return control.open(); }).catch(error=>setStatus(error.message));
  });

  const scrollThumb = createPdfScrollThumb({
    scroller, getCount: () => documentHandle?.numPages || 0, getPage: () => currentPage, goToPage,
    async preview(pageNumber) {
      const entry = pageEntries[pageNumber-1];
      if (!entry) return null;
      await renderThumbnail(entry);
      return entry.thumbnailCanvas;
    },
  });

  const workflows=createPdfWorkflows({
    editor,desktop:desktopApi,pdf:()=>documentHandle,entry:n=>pageEntries[n-1],
    generation:()=>generation,currentPage:()=>currentPage,label:()=>sourceLabel,
    status:setStatus,readOnly:()=>readOnly||transformBusy||saveBusy,
    go:goToPage,zoom:setZoom,print:options=>printDocument(options),
    capture:()=>({page:currentPage,zoomMode,rotation,top:scroller.scrollTop,left:scroller.scrollLeft}),
    restore(view) {
      rotation=view.rotation;
      setZoom(view.zoomMode);
      goToPage(view.page);
      scroller.scrollTop=view.top;scroller.scrollLeft=view.left;
    },
    zoomBox(entry,bounds) {
      const currentScale=entry.displayViewport.scale;
      const box=viewBounds(entry.displayViewport,bounds);
      const multiplier=Math.min((scroller.clientWidth-48)/box.width,(scroller.clientHeight-48)/box.height);
      setZoom(String(currentScale*multiplier/CSS_UNITS));
      revealBounds(entry,bounds);
    },
    reveal:revealBounds,
    focusDestination(n,x,y,zoom) {
      if (Number.isFinite(zoom)&&zoom>0) setZoom(String(zoom));
      const entry=pageEntries[n-1];
      if (entry && Number.isFinite(x) && Number.isFinite(y)) revealBounds(entry,{x,y,width:1,height:1});
    },
    showScrollThumb:scrollThumb.show,
    bytes:()=>editor.exportBytes({quiet:true}),withClean,openOther,renderRegion,reviewOutput,
    saveCopy,editPages:editPageDocument,recover:offerRecovery,showFind,replaceFound,
  });

  function isDirty() { return workingDirty || editor.isDirty(); }

  function showFind() {
    for (const control of [searchInput,searchState,document.getElementById("pdfSearchPrev"),document.getElementById("pdfSearchNext")]) control.hidden=false;
    searchInput.focus();searchInput.select();
  }

  function revealBounds(entry,bounds) {
    if (!entry?.displayViewport) return;
    const rect=entry.pageSurface.getBoundingClientRect(), viewport=scroller.getBoundingClientRect();
    const [x,y]=entry.displayViewport.convertToViewportPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
    scroller.scrollLeft+=rect.left-viewport.left+x-scroller.clientWidth/2;
    scroller.scrollTop+=rect.top-viewport.top+y-scroller.clientHeight/2;
  }

  function setStatus(text) {
    const stats=document.getElementById("stats");
    if (stats) stats.title=text || "";
    onStatus?.(text);
  }

  function documentStatus() {
    return encrypted ? "Encrypted PDF · Viewing and printing only" : documentHandle ? "" : sourceLabel;
  }

  function setSaveMenuOpen(open) {
    const nextOpen = !!open && !saveBusy && !transformBusy && !!documentHandle;
    saveMenu.hidden = !nextOpen;
    saveMenuButton.setAttribute("aria-expanded", String(nextOpen));
  }

  function updateSaveControls() {
    const loaded = !!documentHandle && !!sourceBytes;
    saveButton.disabled = saveBusy
      || editor.isBusy()
      || transformBusy
      || readOnly
      || !loaded
      || !sourcePath
      || !desktopApi?.writeFile;
    saveMenuButton.disabled = saveBusy || transformBusy || !loaded || editor.isBusy();
    saveAsButton.disabled = saveBusy || transformBusy || !loaded || editor.isBusy();
    document.getElementById("pdfPrint").disabled = printBusy || saveBusy || transformBusy || !loaded || editor.isBusy();
    saveSplit.classList.toggle("saving", saveBusy);
    document.getElementById("pdfMirror").disabled = saveBusy || transformBusy || !loaded || editor.isBusy();
    document.getElementById("pdfScale").disabled = saveBusy || transformBusy || !loaded || editor.isBusy();
    onStateChange?.();
  }

  function setReadOnly(nextReadOnly) {
    fileReadOnly = !!nextReadOnly;
    readOnly = fileReadOnly || encrypted;
    editor.setReadOnly(readOnly || transformBusy);
    updateSaveControls();
  }

  function setCurrentPage(pageNumber) {
    if (!documentHandle) return;
    const next=clamp(Number(pageNumber) || 1,1,documentHandle.numPages);
    if (next!==currentPage) {
      pageEntries[currentPage-1]?.thumbnailButton.classList.remove("current");
      currentPage=next;workflows.pageChanged();editor.pageChanged(next);
      if (isDirty()) scheduleComposite();
    }
    else currentPage=next;
    pageNumberInput.value = String(currentPage);
    scrollThumb.follow();
    pageEntries[currentPage-1]?.thumbnailButton.classList.add("current");
  }

  function cancelRenders() {
    for (const task of renderTasks.values()) task.cancel();
    renderTasks = new Map();
    for (const entry of pageEntries) {
      entry.renderRequestId += 1;
      entry.renderRequestedKey = "";
      entry.thumbnailRenderRequestId += 1;
      entry.thumbnailRenderRequestedKey = "";
    }
  }

  async function clearDocument() {
    generation += 1;
    encrypted=false;
    readOnly=fileReadOnly;
    workspace.classList.remove("pdf-protected");
    aiOcr?.reset();
    searchGeneration += 1;
    clearTimeout(wheelZoomTimer);
    wheelZoomTimer = 0;
    pendingWheelZoom = null;
    cancelRenders();
    firstSharpPage = false;
    requestedPageJump = null;
    deferredThumbnails.clear();
    deferredSheets.clear();
    clearTimeout(recoveryTimer);clearTimeout(compositeTimer);
    dropSnapshot();
    workflows.clear();
    scrollThumb.clear();
    editor.clear();
    editor.setReadOnly(readOnly || transformBusy);
    pageObserver?.disconnect();
    thumbnailObserver?.disconnect();
    pageObserver = null;
    thumbnailObserver = null;
    pageEntries = [];
    pagesElement.replaceChildren();
    thumbnailsElement.replaceChildren();
    searchMatches = [];
    searchIndex = -1;
    searchState.textContent = "0/0";
    sourceBytes = null;
    cleanTile = null;
    sourcePath = null;
    setSaveMenuOpen(false);
    const oldLoadingTask = loadingTask;
    documentHandle = null;
    loadingTask = null;
    if (oldLoadingTask) await oldLoadingTask.destroy().catch(() => {});
    updateSaveControls();
  }

  function viewportFor(entry) {
    return entry.page.getViewport({ scale: 1, rotation: effectiveRotation(entry) });
  }

  function effectiveRotation(entry) {
    return ((Number(entry.page.rotate) || 0) + rotation + 360) % 360;
  }

  function displayScaleFor(entry) {
    const viewport = viewportFor(entry);
    if (zoomMode === "fit-page") {
      const widthScale = Math.max(0.05, (scroller.clientWidth - 56) / viewport.width);
      const heightScale = Math.max(0.05, (scroller.clientHeight - 48) / viewport.height);
      return Math.min(widthScale, heightScale);
    }
    if (zoomMode === "fit-width") {
      return Math.max(0.05, (scroller.clientWidth - 56) / viewport.width);
    }
    return clamp(Number(zoomMode) || 1, 0.2, 6) * CSS_UNITS;
  }

  function updateEntrySize(entry) {
    const viewport = entry.page.getViewport({
      scale: displayScaleFor(entry),
      rotation: effectiveRotation(entry),
    });
    entry.displayViewport = viewport;
    entry.pageElement.style.width = `${Math.ceil(viewport.width)}px`;
    entry.pageElement.style.height = `${Math.ceil(viewport.height)}px`;
    entry.pageSurface.style.width = `${Math.ceil(viewport.width)}px`;
    entry.pageSurface.style.height = `${Math.ceil(viewport.height)}px`;
    entry.canvas.style.width = `${Math.ceil(viewport.width)}px`;
    entry.canvas.style.height = `${Math.ceil(viewport.height)}px`;
    editor.refreshEntry(entry);
    if (entry.composite) {
      entry.composite.style.width=`${Math.ceil(viewport.width)}px`;
      entry.composite.style.height=`${Math.ceil(viewport.height)}px`;
    }
  }

  async function renderPage(entry, force = false) {
    if (!documentHandle) return;
    const requestedKey = `${effectiveRotation(entry)}:${zoomMode}:${scroller.clientWidth}:${scroller.clientHeight}`;
    if (entry.renderPromise && entry.renderRequestedKey === requestedKey) return entry.renderPromise;
    if (!force && entry.renderedKey === requestedKey) return;
    const localGeneration = generation;
    const requestId = ++entry.renderRequestId;
    entry.renderRequestedKey = requestedKey;
    const previousPromise = entry.renderPromise;
    entry.renderTask?.cancel();
    const promise = (async () => {
      if (previousPromise) await previousPromise.catch(() => {});
      if (
        !documentHandle
        || localGeneration !== generation
        || requestId !== entry.renderRequestId
      ) return;
      const releaseSlot = await acquireRenderJob(() => (entry.pageNumber === currentPage ? 20 : 10));
      try {
        if (
          !documentHandle
          || localGeneration !== generation
          || requestId !== entry.renderRequestId
        ) return;
        // A sheet scrolled past while queued gives up its turn. The observer
        // requests it again when it comes back near the view.
        if (!force && entry.nearView === false && entry.pageNumber !== currentPage) return;
        const viewport = entry.displayViewport;
        const pixelRatioLimit = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height));
        const preferredRatio = Math.min(
          Math.max(devicePixelRatio || 1, MIN_DISPLAY_PIXEL_RATIO),
          3,
          pixelRatioLimit,
        );
        // Large drawings can paint at display density and refine in a
        // detached canvas after the first readable sheet is visible.
        const fastFirst = !entry.hasBitmap && entry.pageNumber===currentPage && preferredRatio > 1.15
          && viewport.width*viewport.height*preferredRatio*preferredRatio>1_000_000;
        const pixelRatio=fastFirst ? Math.min(preferredRatio,Math.max(1,devicePixelRatio || 1)) : preferredRatio;
        const renderViewport = entry.page.getViewport({
          scale: displayScaleFor(entry) * pixelRatio,
          rotation: effectiveRotation(entry),
        });
        // Render into a detached canvas. The previous bitmap stays visible and
        // compositor-scaled until the new one is complete, so zoom never flashes
        // a blank/repainted sheet.
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.ceil(renderViewport.width));
        canvas.height = Math.max(1, Math.ceil(renderViewport.height));
        canvas.style.width = `${Math.ceil(viewport.width)}px`;
        canvas.style.height = `${Math.ceil(viewport.height)}px`;
        const context = canvas.getContext("2d", { alpha: false });
        const shouldDiscover = !fastFirst && !entry.nativeDiscovered && !entry.page.recordedBBoxes;
        const task = entry.page.render({
          canvas,
          canvasContext: context,
          viewport: renderViewport,
          recordImages: shouldDiscover,
          recordOperations: shouldDiscover,
        });
        const taskKey = `page:${entry.pageNumber}`;
        entry.renderTask = task;
        renderTasks.set(taskKey, task);
        let keepRecording = false;
        try {
          await task.promise;
          if (
            localGeneration !== generation
            || requestId !== entry.renderRequestId
          ) return;
          keepRecording = true;
          entry.canvas.replaceWith(canvas);
          entry.canvas = canvas;
          // PDF.js's public getOperatorList() is intentionally unoptimized;
          // recorded paint boxes belong to this optimized rendering program.
          // This adapter is pinned/tested with our exact PDF.js runtime.
          if (shouldDiscover || !entry.displayOperationList) entry.displayOperationList = task._internalRenderTask?.operatorList || null;
          entry.hasBitmap = true;
          entry.renderedKey = fastFirst ? "" : requestedKey;
          entry.loading.hidden = true;
          if (fastFirst) {
            setTimeout(()=>{
              if (localGeneration===generation && requestId===entry.renderRequestId && entry.pageElement.isConnected) {
                renderPage(entry,true).catch(error=>setStatus(error.message));
              }
            },30);
          } else if (!firstSharpPage) {
            // Counts even if the reader has scrolled on meanwhile; otherwise
            // the deferred sheets could wait for a frame that never comes.
            firstSharpPage = true;
            const waiting = [...deferredThumbnails];
            const sheets = [...deferredSheets];
            deferredSheets.clear();
            deferredThumbnails.clear();
            yieldDocumentWork().then(() => {
              if (localGeneration !== generation) return;
              for (const target of sheets) renderPage(target).catch(error=>setStatus(error.message));
              for (const target of waiting) renderThumbnail(target).catch(() => {});
            });
          }
          if (!fastFirst && !entry.nativeDiscovered && !entry.discovery) {
            entry.discovery=yieldDocumentWork().then(async()=>{
              if (localGeneration!==generation || !entry.pageElement.isConnected) return;
              const instance = await loadEditor();
              if (localGeneration!==generation || !entry.pageElement.isConnected) return;
              await instance.discoverEntry(entry,renderViewport);
              instance.refreshEntry(entry);
            }).catch(error=>{ if(localGeneration===generation) setStatus(error.message); });
          }
          if (isDirty()) scheduleComposite();
        } catch (error) {
          if (error?.name !== "RenderingCancelledException") throw error;
        } finally {
          // PDF.js can retain partially recorded paint bounds on cancellation.
          // The next render needs bounds from its own complete operator list.
          if (shouldDiscover && !keepRecording) {
            entry.page.recordedBBoxes = null;
            entry.page.imageCoordinates = null;
          }
          if (entry.renderTask === task) entry.renderTask = null;
          if (renderTasks.get(taskKey) === task) renderTasks.delete(taskKey);
        }
      } finally {
        releaseSlot();
      }
    })();
    entry.renderPromise = promise;
    try {
      return await promise;
    } finally {
      if (entry.renderPromise === promise) {
        entry.renderPromise = null;
        if (entry.renderRequestedKey === requestedKey) entry.renderRequestedKey = "";
      }
    }
  }

  async function renderThumbnail(entry, force = false) {
    if (!documentHandle) return;
    if (!firstSharpPage && !document.hidden) {
      deferredThumbnails.add(entry);
      return;
    }
    const changedHere=entry.editObjects?.some(object=>object.activated && !object.removed);
    const requestedKey = `${effectiveRotation(entry)}:${changedHere ? editor.revision : 0}`;
    if (
      entry.thumbnailRenderPromise
      && entry.thumbnailRenderRequestedKey === requestedKey
    ) return entry.thumbnailRenderPromise;
    if (!force && entry.thumbnailRenderedKey === requestedKey) return;
    const localGeneration = generation;
    const requestId = ++entry.thumbnailRenderRequestId;
    entry.thumbnailRenderRequestedKey = requestedKey;
    const previousPromise = entry.thumbnailRenderPromise;
    entry.thumbnailRenderTask?.cancel();
    const promise = (async () => {
      if (previousPromise) await previousPromise.catch(() => {});
      if (
        !documentHandle
        || localGeneration !== generation
        || requestId !== entry.thumbnailRenderRequestId
      ) return;
      const releaseSlot = await acquireRenderJob(() => 1);
      try {
        if (
          !documentHandle
          || localGeneration !== generation
          || requestId !== entry.thumbnailRenderRequestId
        ) return;
        const snapshot=changedHere ? await checkedSnapshot(editor.revision) : null;
        if (localGeneration!==generation || requestId!==entry.thumbnailRenderRequestId) return;
        const page=snapshot ? await snapshot.doc.getPage(entry.pageNumber) : entry.page;
        const pageRotation = effectiveRotation(entry);
        const viewport = page.getViewport({ scale: 1, rotation: pageRotation });
        const scale = Math.min(130 / viewport.width, 160 / viewport.height);
        const thumbnailViewport=page.getViewport({scale,rotation:pageRotation});
        const thumbnail=document.createElement("canvas");
        thumbnail.width=Math.max(1,Math.floor(thumbnailViewport.width));
        thumbnail.height=Math.max(1,Math.floor(thumbnailViewport.height));
        const task=page.render({canvas:thumbnail,canvasContext:thumbnail.getContext("2d",{alpha:false}),viewport:thumbnailViewport});
        const taskKey = `thumb:${entry.pageNumber}`;
        entry.thumbnailRenderTask = task;
        renderTasks.set(taskKey, task);
        try {
          await task.promise;
          if (
            localGeneration !== generation
            || requestId !== entry.thumbnailRenderRequestId
          ) return;
          entry.thumbnailCanvas.replaceWith(thumbnail);
          entry.thumbnailCanvas=thumbnail;
          entry.thumbnailRenderedKey = requestedKey;
        } catch (error) {
          if (error?.name !== "RenderingCancelledException") throw error;
        } finally {
          if (entry.thumbnailRenderTask === task) entry.thumbnailRenderTask = null;
          if (renderTasks.get(taskKey) === task) renderTasks.delete(taskKey);
        }
      } finally {
        releaseSlot();
      }
    })();
    entry.thumbnailRenderPromise = promise;
    try {
      return await promise;
    } finally {
      if (entry.thumbnailRenderPromise === promise) {
        entry.thumbnailRenderPromise = null;
        if (entry.thumbnailRenderRequestedKey === requestedKey) {
          entry.thumbnailRenderRequestedKey = "";
        }
      }
    }
  }

  function observePages() {
    pageObserver?.disconnect();
    thumbnailObserver?.disconnect();
    pageObserver = new IntersectionObserver((records) => {
      for (const record of records) {
        const entry = pageEntries[Number(record.target.dataset.page) - 1];
        if (!entry || entry.pageElement!==record.target) continue;
        entry.nearView = record.isIntersecting;
        if (!record.isIntersecting) { deferredSheets.delete(entry); continue; }
        if (!firstSharpPage && entry.pageNumber!==currentPage) { deferredSheets.add(entry); continue; }
        renderPage(entry).catch((error) => setStatus(`PDF render error: ${error.message}`));
      }
    }, { root: scroller, rootMargin: "1000px 0px" });
    thumbnailObserver = new IntersectionObserver((records) => {
      for (const record of records) {
        if (!record.isIntersecting) continue;
        const entry = pageEntries[Number(record.target.dataset.page) - 1];
        if (entry) renderThumbnail(entry).catch(() => {});
      }
    }, { root: document.getElementById("pdfSidebar"), rootMargin: "500px 0px" });
    // A zoom, resize or rotation replaces both observers. Watch the existing
    // sheets again, or those scrolled into view later stay blank.
    for (const entry of pageEntries) {
      pageObserver.observe(entry.pageElement);
      thumbnailObserver.observe(entry.thumbnailButton);
    }
  }

  async function buildPages(localGeneration) {
    let firstPageRender = null;
    observePages();
    let batch=[], batchStart=1;
    for (let pageNumber = 1; pageNumber <= documentHandle.numPages; pageNumber += 1) {
      if (pageNumber>=batchStart+batch.length) {
        batchStart=pageNumber;
        const count=Math.min(pageNumber===1 ? 1 : firstSharpPage ? 16 : 4,documentHandle.numPages-pageNumber+1);
        batch=await Promise.all(Array.from({length:count},(_,i)=>documentHandle.getPage(pageNumber+i)));
        if (localGeneration !== generation) return;
      }
      const page=batch[pageNumber-batchStart];
      if (localGeneration !== generation) return;
      const pageElement = document.createElement("section");
      pageElement.className = "pdf-page";
      pageElement.dataset.page = String(pageNumber);
      pageElement.setAttribute("aria-label", `Page ${pageNumber}`);
      const pageSurface = document.createElement("div");
      pageSurface.className = "pdf-page-surface";
      const canvas = document.createElement("canvas");
      const loading = document.createElement("div");
      loading.className = "pdf-page-loading";
      loading.textContent = `Page ${pageNumber}`;
      pageSurface.append(canvas, loading);
      pageElement.append(pageSurface);

      const thumbnailButton = document.createElement("button");
      thumbnailButton.className = "pdf-thumb";
      thumbnailButton.type = "button";
      thumbnailButton.dataset.page = String(pageNumber);
      const thumbnailCanvas = document.createElement("canvas");
      const thumbnailLabel = document.createElement("span");
      thumbnailLabel.textContent = String(pageNumber);
      thumbnailButton.append(thumbnailCanvas, thumbnailLabel);


      const entry = {
        pageNumber,
        page,
        pageElement,
        pageSurface,
        canvas,
        loading,
        thumbnailButton,
        thumbnailCanvas,
        displayViewport: null,
        renderedKey: "",
        renderPromise: null,
        renderRequestId: 0,
        renderRequestedKey: "",
        renderTask: null,
        thumbnailRenderedKey: "",
        thumbnailRenderPromise: null,
        thumbnailRenderRequestId: 0,
        thumbnailRenderRequestedKey: "",
        thumbnailRenderTask: null,
        nativeDiscovered: false,
        hasBitmap: false,
        searchText: null,
        searchTextPromise: null,
      };
      editor.attachEntry(entry);
      workflows.bindThumb(entry);
      pageEntries[pageNumber-1]=entry;
      updateEntrySize(entry);
      pagesElement.append(pageElement);
      thumbnailsElement.append(thumbnailButton);
      // Let the reader scroll the first sheets before the remaining page
      // dimensions of a long document have arrived.
      thumbnailObserver.observe(thumbnailButton);
      pageObserver.observe(pageElement);
      if (pageNumber === 1) {
        setCurrentPage(1);
        // PDF.js display rendering waits for animation frames. A detached
        // tile editor has none, so it must finish loading without awaiting a
        // display bitmap. Its independent print-intent PNG preview is ready
        // immediately; observers render the normal page when it is revealed.
        if (!document.hidden) {
          firstPageRender = renderPage(entry, true);
        }
      }
      if (requestedPageJump===pageNumber) {
        requestedPageJump=null;
        goToPage(pageNumber);
      }
      if (pageNumber % (firstSharpPage ? 16 : 4) === 0) {
        await yieldDocumentWork();
        if (localGeneration !== generation) return;
      }
    }
    await firstPageRender;
    if (localGeneration!==generation) return;
    if (requestedPageJump != null) { const desired=requestedPageJump;requestedPageJump=null;goToPage(desired); }
  }

  function goToPage(pageNumber) {
    requestedPageJump=null;
    if (documentHandle && Number(pageNumber)>pageEntries.length && pageEntries.length<documentHandle.numPages) {
      requestedPageJump=Math.min(documentHandle.numPages,Math.trunc(Number(pageNumber)));
      return;
    }
    const entry = pageEntries[clamp(Number(pageNumber) || 1, 1, pageEntries.length) - 1];
    if (!entry) return;
    setCurrentPage(entry.pageNumber);
    entry.pageElement.scrollIntoView({ block: "start" });
    renderPage(entry).catch(() => {});
  }

  function updateCurrentPageFromScroll() {
    scrollFrame = 0;
    if (!pageEntries.length) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const marker = scrollerRect.top + Math.min(scrollerRect.height * 0.38, 260);
    // Pages are laid out vertically. Only the two neighbors at the marker
    // can be current, even with mixed sheet sizes and rotations.
    let low=0, high=pageEntries.length-1;
    while (low<high) {
      const mid=(low+high)>>>1;
      if (pageEntries[mid].pageElement.getBoundingClientRect().bottom<marker) low=mid+1;
      else high=mid;
    }
    if (low && pageEntries[low].pageElement.getBoundingClientRect().top-marker
      > marker-pageEntries[low-1].pageElement.getBoundingClientRect().bottom) low--;
    if (currentPage!==low+1) {
      setCurrentPage(low+1);
      // Returns at once when the sheet is drawn; retries one that failed.
      renderPage(pageEntries[low]).catch(error=>setStatus(error.message));
    }
  }

  function captureViewportAnchor(clientX, clientY) {
    if (!pageEntries.length) return null;
    const scrollerRect = scroller.getBoundingClientRect();
    const anchorX = Number.isFinite(clientX) ? clientX : scrollerRect.left + scrollerRect.width / 2;
    const anchorY = Number.isFinite(clientY) ? clientY : scrollerRect.top + scrollerRect.height / 2;
    let entry = pageEntries.find((candidate) => {
      const rect = candidate.pageElement.getBoundingClientRect();
      return anchorX >= rect.left && anchorX <= rect.right && anchorY >= rect.top && anchorY <= rect.bottom;
    });
    if (!entry) {
      entry = pageEntries.reduce((best, candidate) => {
        const rect = candidate.pageElement.getBoundingClientRect();
        const dx = anchorX < rect.left ? rect.left - anchorX : anchorX > rect.right ? anchorX - rect.right : 0;
        const dy = anchorY < rect.top ? rect.top - anchorY : anchorY > rect.bottom ? anchorY - rect.bottom : 0;
        const distance = Math.hypot(dx, dy);
        return !best || distance < best.distance ? { entry: candidate, distance } : best;
      }, null)?.entry;
    }
    if (!entry?.displayViewport) return null;
    const pageRect = entry.pageElement.getBoundingClientRect();
    return {
      entry,
      clientX: anchorX,
      clientY: anchorY,
      pdfPoint: entry.displayViewport.convertToPdfPoint(
        clamp(anchorX - pageRect.left, 0, pageRect.width),
        clamp(anchorY - pageRect.top, 0, pageRect.height),
      ),
    };
  }

  function restoreViewportAnchor(anchor) {
    if (!anchor?.entry?.displayViewport) return;
    const viewportPoint = anchor.entry.displayViewport.convertToViewportPoint(...anchor.pdfPoint);
    const pageRect = anchor.entry.pageElement.getBoundingClientRect();
    scroller.scrollLeft += pageRect.left + viewportPoint[0] - anchor.clientX;
    scroller.scrollTop += pageRect.top + viewportPoint[1] - anchor.clientY;
    setCurrentPage(anchor.entry.pageNumber);
    renderPage(anchor.entry).catch(() => {});
  }

  function relayout({ anchor = captureViewportAnchor() } = {}) {
    if (!documentHandle) return;
    clearTimeout(wheelZoomTimer);
    wheelZoomTimer = 0;
    pendingWheelZoom = null;
    for (const entry of pageEntries) entry.pageSurface.style.transform = "";
    cancelRenders();
    for (const entry of pageEntries) {
      entry.renderedKey = "";
      entry.loading.hidden = entry.hasBitmap;
      updateEntrySize(entry);
    }
    observePages();
    requestAnimationFrame(() => restoreViewportAnchor(anchor));
  }

  function setZoom(nextZoom, { anchor = captureViewportAnchor() } = {}) {
    clearTimeout(wheelZoomTimer);
    wheelZoomTimer = 0;
    pendingWheelZoom = null;
    for (const entry of pageEntries) entry.pageSurface.style.transform = "";
    zoomMode = String(nextZoom);
    zoomSelect.value = zoomMode;
    if (!zoomSelect.value && Number.isFinite(Number(zoomMode))) {
      zoomCustomOption.hidden = false;
      zoomCustomOption.value = zoomMode;
      zoomCustomOption.textContent = `${Math.round(Number(zoomMode) * 100)}%`;
      zoomSelect.value = zoomMode;
    } else {
      zoomCustomOption.hidden = true;
    }
    relayout({ anchor });
  }

  function viewportForLiveZoom(entry, zoom) {
    return entry.page.getViewport({
      scale: zoom * CSS_UNITS,
      rotation: effectiveRotation(entry),
    });
  }

  function captureLiveZoomAnchor(zoom, clientX, clientY) {
    if (!pageEntries.length) return null;
    const scrollerRect = scroller.getBoundingClientRect();
    const anchorX = Number.isFinite(clientX) ? clientX : scrollerRect.left + scrollerRect.width / 2;
    const anchorY = Number.isFinite(clientY) ? clientY : scrollerRect.top + scrollerRect.height / 2;
    let entry = pageEntries.find((candidate) => {
      const rect = candidate.pageElement.getBoundingClientRect();
      return anchorX >= rect.left && anchorX <= rect.right && anchorY >= rect.top && anchorY <= rect.bottom;
    });
    if (!entry) {
      entry = pageEntries.reduce((best, candidate) => {
        const rect = candidate.pageElement.getBoundingClientRect();
        const dx = anchorX < rect.left ? rect.left - anchorX : anchorX > rect.right ? anchorX - rect.right : 0;
        const dy = anchorY < rect.top ? rect.top - anchorY : anchorY > rect.bottom ? anchorY - rect.bottom : 0;
        const distance = Math.hypot(dx, dy);
        return !best || distance < best.distance ? { entry: candidate, distance } : best;
      }, null)?.entry;
    }
    if (!entry) return null;
    const pageRect = entry.pageElement.getBoundingClientRect();
    const viewport = viewportForLiveZoom(entry, zoom);
    return {
      entry,
      clientX: anchorX,
      clientY: anchorY,
      pdfPoint: viewport.convertToPdfPoint(
        clamp(anchorX - pageRect.left, 0, pageRect.width),
        clamp(anchorY - pageRect.top, 0, pageRect.height),
      ),
    };
  }

  function applyLiveWheelZoom(zoom, anchor) {
    for (const entry of pageEntries) {
      const targetViewport = viewportForLiveZoom(entry, zoom);
      const currentViewport = entry.displayViewport;
      if (!currentViewport) continue;
      entry.pageElement.style.width = `${Math.ceil(targetViewport.width)}px`;
      entry.pageElement.style.height = `${Math.ceil(targetViewport.height)}px`;
      entry.pageSurface.style.transform = `scale(${targetViewport.width / currentViewport.width}, ${targetViewport.height / currentViewport.height})`;
    }
    if (anchor?.entry) {
      const viewport = viewportForLiveZoom(anchor.entry, zoom);
      const point = viewport.convertToViewportPoint(...anchor.pdfPoint);
      const pageRect = anchor.entry.pageElement.getBoundingClientRect();
      scroller.scrollLeft += pageRect.left + point[0] - anchor.clientX;
      scroller.scrollTop += pageRect.top + point[1] - anchor.clientY;
      setCurrentPage(anchor.entry.pageNumber);
    }
    zoomCustomOption.hidden = false;
    zoomCustomOption.value = String(zoom);
    zoomCustomOption.textContent = `${Math.round(zoom * 100)}%`;
    zoomSelect.value = String(zoom);
  }

  function commitLiveWheelZoom() {
    wheelZoomTimer = 0;
    const pending = pendingWheelZoom;
    pendingWheelZoom = null;
    if (!pending || !documentHandle) return;
    zoomMode = String(Math.round(pending.zoom * 1000) / 1000);
    zoomCustomOption.hidden = false;
    zoomCustomOption.value = zoomMode;
    zoomCustomOption.textContent = `${Math.round(Number(zoomMode) * 100)}%`;
    zoomSelect.value = zoomMode;
    cancelRenders();
    for (const entry of pageEntries) {
      entry.pageSurface.style.transform = "";
      entry.renderedKey = "";
      entry.loading.hidden = entry.hasBitmap;
      updateEntrySize(entry);
    }
    observePages();
    if (pending.anchor?.entry) {
      renderPage(pending.anchor.entry, true).catch((error) => setStatus(`PDF render error: ${error.message}`));
    }
  }

  function stepZoom(direction) {
    const steps = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6];
    let current = Number(zoomMode);
    if (!Number.isFinite(current)) {
      const entry = pageEntries[currentPage - 1];
      current = entry ? displayScaleFor(entry) / CSS_UNITS : 1;
    }
    const index = direction > 0
      ? steps.findIndex((value) => value > current + 0.01)
      : [...steps].reverse().findIndex((value) => value < current - 0.01);
    const next = direction > 0
      ? (index < 0 ? steps.at(-1) : steps[index])
      : (index < 0 ? steps[0] : [...steps].reverse()[index]);
    setZoom(next, { anchor: captureViewportAnchor() });
  }

  function updateSearchState() {
    searchState.textContent = searchMatches.length ? `${searchIndex + 1}/${searchMatches.length}` : "0/0";
  }

  async function entrySearchText(entry) {
    const local=entry.editObjects.some(object=>object.activated && !object.removed);
    const revision=local ? editor.revision : 0;
    if (entry.searchText !== null && entry.searchRevision===revision) return entry.searchText;
    if (entry.searchTextPromise && entry.pendingSearchRevision===revision) return entry.searchTextPromise;
    entry.pendingSearchRevision=revision;
    const pending=(async()=>{
      const snapshot=local ? await checkedSnapshot(revision) : null;
      const page=snapshot ? await snapshot.doc.getPage(entry.pageNumber) : entry.page;
      const content=await page.getTextContent();
      const text=content.items.map(item=>item.str || "").join(" ").toLocaleLowerCase();
      if (entry.pendingSearchRevision===revision) {
        entry.searchRevision=revision;
        entry.searchText=text;
      }
      return text;
    })();
    entry.searchTextPromise=pending;
    try {return await pending;}
    finally {if (entry.searchTextPromise===pending) entry.searchTextPromise=null;}
  }

  async function findText({ direction = 1, restart = false } = {}) {
    const query = searchInput.value.trim().toLocaleLowerCase();
    if (!query || !documentHandle) {
      searchMatches = [];
      searchIndex = -1;
      updateSearchState();
      return;
    }
    if (restart || searchInput.dataset.query !== query) {
      const localSearchGeneration = ++searchGeneration;
      searchInput.dataset.query = query;
      searchMatches = [];
      searchIndex = -1;
      searchState.textContent = "...";
      for (const [entryIndex, entry] of pageEntries.entries()) {
        const text = await entrySearchText(entry);
        if (localSearchGeneration !== searchGeneration) return;
        let offset = 0;
        while ((offset = text.indexOf(query, offset)) >= 0) {
          searchMatches.push(entry.pageNumber);
          offset += Math.max(query.length, 1);
        }
        if ((entryIndex + 1) % 4 === 0) {
          await yieldDocumentWork();
        }
      }
      if (localSearchGeneration !== searchGeneration) return;
      searchIndex = searchMatches.findIndex((pageNumber) => pageNumber >= currentPage);
      if (searchIndex < 0 && searchMatches.length) searchIndex = 0;
    } else if (searchMatches.length) {
      searchIndex = (searchIndex + direction + searchMatches.length) % searchMatches.length;
    }
    updateSearchState();
    if (searchIndex >= 0) goToPage(searchMatches[searchIndex]);
  }

  function transferableBytes(bytes) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async function saveDocument({ saveAs = false } = {}) {
    if (!sourceBytes || saveBusy || transformBusy || editor.isBusy()) return;
    if (!saveAs && (readOnly || !sourcePath || !desktopApi?.writeFile)) return;
    setSaveMenuOpen(false);
    saveBusy = true;
    editor.setReadOnly(true);
    updateSaveControls();
    const viewState = { page: currentPage, rotation, zoomMode };
    const wasDirty = isDirty();
    try {
      setStatus(saveAs ? `Saving ${sourceLabel} as...` : `Saving ${sourceLabel}...`);
      const outputBytes = await editor.exportBytes();
      if (saveAs && (!desktopApi?.saveAs || !sourcePath)) {
        downloadBytes(outputBytes, sourceLabel);
        setStatus(`${sourceLabel} saved.`);
        return;
      }
      const result = saveAs
        ? await desktopApi.saveAs(sourcePath, transferableBytes(outputBytes), sourceLabel)
        : await desktopApi.writeFile(sourcePath, transferableBytes(outputBytes));
      if (result?.canceled) {
        setStatus(documentStatus());
        return;
      }
      if (!result?.ok) throw new Error(result?.error || "Could not save the PDF.");
      const nextPath = result.path || sourcePath;
      const nextLabel = result.name
        || String(nextPath || sourceLabel).split(/[\\/]/).pop()
        || sourceLabel;
      if (!saveAs) await retireRecovery(sourcePath);
      if (saveAs) onPathChange?.(nextPath, result.lockState);
      if (wasDirty || saveAs) {
        await load(outputBytes, nextLabel, nextPath, { viewState });
      } else {
        sourcePath = nextPath;
        sourceLabel = nextLabel;
        updateSaveControls();
      }
      setStatus(`${nextLabel} saved.`);
    } finally {
      saveBusy = false;
      editor.setReadOnly(readOnly);
      updateSaveControls();
    }
  }

  async function transformDocument(kind) {
    if (!sourceBytes || !documentHandle || saveBusy || transformBusy || editor.isBusy()) return;
    transformBusy = true;
    setSaveMenuOpen(false);
    editor.setReadOnly(true); // Commit inline text and freeze edits while exporting.
    updateSaveControls();
    const viewState = { page: currentPage, rotation: 0, zoomMode };
    try {
      await showPdfTransformDialog({ kind, page: currentPage, pageCount: documentHandle.numPages, execute: async config => {
        const { transformPdfPages } = await import("./pdf-page-transform.mjs");
        const outputBytes = await transformPdfPages(await editor.exportBytes(), { ...config, viewRotation: rotation });
        const label = sourceLabel.replace(/\.pdf$/i, "") + (kind === "mirror" ? "-mirrored.pdf" : "-scaled.pdf");
        if (!desktopApi || !sourcePath) {
          downloadBytes(outputBytes, label);
          setStatus(`${label} downloaded; the original remains open.`);
          return true;
        }
        const result = await desktopApi.saveTransformedCopy(sourcePath, transferableBytes(outputBytes), label);
        if (result?.canceled) return false;
        if (!result?.ok) throw new Error(result?.error || "Could not save the transformed PDF.");
        onPathChange?.(result.path, result.lockState);
        await load(outputBytes, result.name, result.path, { viewState });
        setStatus(`${result.name} saved. Original unchanged.`);
        return true;
      }});
    } finally {
      transformBusy = false;
      editor.setReadOnly(readOnly);
      updateSaveControls();
    }
  }

  async function printDocument(options = {}) {
    if (!documentHandle || printBusy || saveBusy || transformBusy || editor.isBusy()) return;
    if (!desktopApi?.openPrintPreview) {
      window.print();
      return;
    }
    printBusy = true;
    updateSaveControls();
    const snapshot={path:sourcePath,label:sourceLabel,rotation,revision:editor.revision,generation};
    const printOptions={currentPage,clip:workflows.clip(),...options};
    try {
      setStatus(`Preparing ${snapshot.label} for print preview...`);
      let outputBytes=await editor.exportBytes();
      if (snapshot.rotation) {
        const {PDFDocument,degrees}=await import("./vendor/pdf-edit/pdf-export-runtime.mjs");
        const printCopy=await PDFDocument.load(outputBytes,{updateMetadata:false});
        for (const page of printCopy.getPages()) {
          page.setRotation(degrees((page.getRotation().angle+snapshot.rotation+360)%360));
        }
        outputBytes=await printCopy.save();
      }
      if (snapshot.generation!==generation || snapshot.revision!==editor.revision || snapshot.path!==sourcePath) {
        throw new Error("The PDF changed while preparing print. Open preview again.");
      }
      const result=await desktopApi.openPrintPreview(snapshot.path,transferableBytes(outputBytes),snapshot.label,printOptions);
      if (!result?.ok) throw new Error(result?.error || "Could not open the print preview.");
      setStatus(`${snapshot.label} print preview opened.`);
    } finally {printBusy=false;updateSaveControls();}
  }

  async function load(data, label = "document.pdf", filePath = null, { viewState = null, working=false, dirtyBase=true } = {}) {
    const previousMode=editor.mode;
    await clearDocument();
    onModeChange?.("regular");
    workspace.hidden = false;
    sourceBytes = bytesFrom(data);
    if (working) {workingDirty=dirtyBase;editor.setEditMode(previousMode);}
    else {
      savedBase=sourceBytes;
      recoveryChecked=false;recoveryPending=null;recoveryError=false;originalFingerprint=null;
      workingDirty=false;workingHistory=[];workingRedo=[];
    }
    sourceLabel = label || "document.pdf";
    sourcePath = filePath ? String(filePath) : null;
    rotation = Number.isFinite(Number(viewState?.rotation))
      ? ((Number(viewState.rotation) % 360) + 360) % 360
      : 0;
    zoomMode = viewState?.zoomMode ? String(viewState.zoomMode) : "fit-width";
    zoomSelect.value = zoomMode;
    if (!zoomSelect.value && Number.isFinite(Number(zoomMode))) {
      zoomCustomOption.hidden = false;
      zoomCustomOption.value = zoomMode;
      zoomCustomOption.textContent = `${Math.round(Number(zoomMode) * 100)}%`;
      zoomSelect.value = zoomMode;
    } else {
      zoomCustomOption.hidden = true;
    }
    currentPage = 1;
    const localGeneration = generation;
    setStatus(`Opening ${sourceLabel}...`);
    loadingTask = pdfjs.getDocument({
      data: bytesFrom(sourceBytes),
      cMapUrl: resourceUrl("cmaps/"),
      cMapPacked: true,
      standardFontDataUrl: resourceUrl("standard_fonts/"),
      wasmUrl: resourceUrl("wasm/"),
      iccUrl: resourceUrl("iccs/"),
      enableXfa: true,
      enableScripting: false,
      fontExtraProperties: true,
      isEvalSupported: false,
      useWorkerFetch: false,
    });
    documentHandle = await loadingTask.promise;
    if (localGeneration !== generation) return null;
    // The local export engine cannot rewrite encrypted content. PDF.js
    // reports a permissions array even for files opened without a password.
    // Check in parallel with page loading, before offering editable targets.
    documentHandle.getPermissions().then(permissions=>{
      if (localGeneration!==generation || !Array.isArray(permissions)) return;
      encrypted=true;
      workspace.classList.add("pdf-protected");
      setReadOnly(fileReadOnly);
      setStatus(documentStatus());
    }).catch(()=>{});
    pageCountElement.textContent = `/ ${documentHandle.numPages}`;
    pageNumberInput.max = String(documentHandle.numPages);
    await buildPages(localGeneration);
    if (localGeneration!==generation) return null;
    if (viewState?.page) goToPage(clamp(Number(viewState.page) || 1, 1, documentHandle.numPages));
    if (!working && sourcePath && desktopApi?.recoverPdf) setTimeout(()=>readRecovery(localGeneration),500);
    updateSaveControls();
    if (!editor.isBusy()) setStatus(documentStatus());
    return { pageCount: documentHandle.numPages };
  }

  scroller.addEventListener("scroll", () => {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(updateCurrentPageFromScroll);
  }, { passive: true });
  scroller.addEventListener("wheel", (event) => {
    if (!event.ctrlKey || !documentHandle) return;
    event.preventDefault();
    const delta = event.deltaY * (
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? Math.max(scroller.clientHeight, 1)
          : 1
    );
    const entry = pageEntries[currentPage - 1];
    const currentZoom = pendingWheelZoom?.zoom
      ?? (Number.isFinite(Number(zoomMode))
        ? Number(zoomMode)
        : entry
          ? displayScaleFor(entry) / CSS_UNITS
          : 1);
    const nextZoom = clamp(currentZoom * Math.exp(-delta * 0.002), 0.2, 6);
    pendingWheelZoom = {
      anchor: captureLiveZoomAnchor(currentZoom, event.clientX, event.clientY),
      zoom: nextZoom,
    };
    if (!wheelZoomFrame) {
      wheelZoomFrame = requestAnimationFrame(() => {
        wheelZoomFrame = 0;
        const pending = pendingWheelZoom;
        if (pending) applyLiveWheelZoom(pending.zoom, pending.anchor);
      });
    }
    clearTimeout(wheelZoomTimer);
    wheelZoomTimer = setTimeout(commitLiveWheelZoom, 140);
  }, { passive: false });
  new ResizeObserver(() => {
    // Live wheel zoom intentionally changes page layout before committing the
    // numeric zoom. Ignore scrollbar/client-size observations during that
    // short compositor-only phase or fit-width would overwrite the gesture.
    if (!documentHandle || pendingWheelZoom || !zoomMode.startsWith("fit-")) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => relayout(), 100);
  }).observe(scroller);
  document.getElementById("pdfPrevPage").addEventListener("click", () => goToPage(currentPage - 1));
  document.getElementById("pdfNextPage").addEventListener("click", () => goToPage(currentPage + 1));
  pageNumberInput.addEventListener("change", () => goToPage(pageNumberInput.value));
  zoomSelect.addEventListener("change", () => setZoom(zoomSelect.value));
  document.getElementById("pdfZoomOut").addEventListener("click", () => stepZoom(-1));
  document.getElementById("pdfZoomIn").addEventListener("click", () => stepZoom(1));
  document.getElementById("pdfRotate").addEventListener("click", () => {
    if (transformBusy) return;
    const anchor = captureViewportAnchor();
    rotation = (rotation + 90) % 360;
    relayout({ anchor });
  });
  document.getElementById("pdfMirror").addEventListener("click", () => transformDocument("mirror").catch(error => setStatus(error.message)));
  document.getElementById("pdfScale").addEventListener("click", () => transformDocument("scale").catch(error => setStatus(error.message)));
  searchInput.addEventListener("input", () => {
    searchGeneration += 1;
    searchInput.dataset.query = "";
    searchMatches = [];
    searchIndex = -1;
    updateSearchState();
  });
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") findText({ direction: event.shiftKey ? -1 : 1 }).catch((error) => setStatus(error.message));
  });
  document.getElementById("pdfSearchPrev").addEventListener("click", () => findText({ direction: -1 }).catch((error) => setStatus(error.message)));
  document.getElementById("pdfSearchNext").addEventListener("click", () => findText({ direction: 1 }).catch((error) => setStatus(error.message)));
  saveButton.addEventListener("click", () => saveDocument().catch((error) => setStatus(error.message)));
  saveMenuButton.addEventListener("click", (event) => {
    event.stopPropagation();
    setSaveMenuOpen(saveMenu.hidden);
  });
  saveAsButton.addEventListener("click", () => saveDocument({ saveAs: true }).catch((error) => setStatus(error.message)));
  document.getElementById("pdfSaveSmaller").addEventListener("click",()=>{setSaveMenuOpen(false);workflows.smaller().catch(error=>setStatus(error.message));});
  document.addEventListener("pointerdown", (event) => {
    if (!saveSplit.contains(event.target)) setSaveMenuOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey && event.key.toLowerCase()==="f" && !workspace.hidden && documentHandle
        && !document.querySelector("dialog[open]")) {event.preventDefault();showFind();}
    if (event.key==="Escape" && event.target===searchInput) {
      for (const control of [searchInput,searchState,document.getElementById("pdfSearchPrev"),document.getElementById("pdfSearchNext")]) control.hidden=true;
      scroller.focus();
    }
    if (event.ctrlKey && event.key.toLowerCase() === "p" && !workspace.hidden && documentHandle
        && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      printDocument().catch(error => setStatus(error.message));
    }
    if (event.key === "Escape" && !saveMenu.hidden) {
      event.preventDefault();
      setSaveMenuOpen(false);
      saveMenuButton.focus();
    }
    if (
      event.ctrlKey
      && event.key.toLowerCase() === "s"
      && !workspace.hidden
      && documentHandle
    ) {
      event.preventDefault();
      saveDocument({ saveAs: event.shiftKey }).catch((error) => setStatus(error.message));
    }
  });
  document.getElementById("pdfPrint").addEventListener("click", () => printDocument().catch((error) => setStatus(error.message)));

  updateSaveControls();

  async function openOther(bytes,{check3d=false}={}) {
    if (check3d && (looksLikePrcPdf(bytes) || looksLikeU3dPdf(bytes))) throw new Error("Choose a regular PDF.");
    const task=pdfjs.getDocument({
      data:bytesFrom(bytes),cMapUrl:resourceUrl("cmaps/"),cMapPacked:true,
      standardFontDataUrl:resourceUrl("standard_fonts/"),wasmUrl:resourceUrl("wasm/"),iccUrl:resourceUrl("iccs/"),
      enableScripting:false,isEvalSupported:false,useWorkerFetch:false,enableXfa:true,
    });
    try { return {doc:await task.promise,destroy:()=>task.destroy().catch(()=>{})}; }
    catch (error) {await task.destroy().catch(()=>{});throw error;}
  }

  async function renderRegion(page,bounds,scale=0,limit=1400,viewRotation=rotation) {
    const angle=(page.rotate+viewRotation+360)%360;
    const unit=page.getViewport({scale:1,rotation:angle});
    const viewport=page.getViewport({scale:scale || Math.min(2,limit/unit.width,limit/unit.height),rotation:angle});
    let left=0,top=0,width=viewport.width,height=viewport.height;
    if (bounds) {
      const box=viewBounds(viewport,bounds);
      left=Math.max(0,box.x);top=Math.max(0,box.y);
      width=Math.min(viewport.width,box.x+box.width)-left;height=Math.min(viewport.height,box.y+box.height)-top;
    }
    width=Math.max(1,Math.round(width));height=Math.max(1,Math.round(height));
    if (width*height>32_000_000) throw new Error("Choose a smaller area or a lower resolution.");
    const canvas=document.createElement("canvas");
    canvas.width=width;canvas.height=height;
    await page.render({canvas,canvasContext:canvas.getContext("2d",{alpha:false,willReadFrequently:true}),
      viewport,transform:[1,0,0,1,-left,-top],background:"#ffffff",annotationMode:pdfjs.AnnotationMode.ENABLE}).promise;
    return {canvas,viewport};
  }

  async function reviewOutput(before,after,number,title) {
    const current=generation;
    const [first,second]=await Promise.all([openOther(before),openOther(after)]);
    const dialog=document.getElementById("pdfOutputDialog");
    const a=document.getElementById("pdfOutputBefore"),b=document.getElementById("pdfOutputAfter");
    try {
      const pages=await Promise.all([first.doc.getPage(number),second.doc.getPage(number)]);
      const [old,next]=await Promise.all(pages.map(page=>renderRegion(page,null,0,850)));
      if (current!==generation || dialog.open) return false;
      a.replaceChildren(old.canvas);b.replaceChildren(next.canvas);
      document.getElementById("pdfOutputTitle").textContent=title;
      return await new Promise(resolve=>{
        const cancel=document.getElementById("pdfOutputCancel"),save=document.getElementById("pdfOutputSave");
        const close=()=>dialog.close(),commit=()=>dialog.close("save");
        cancel.addEventListener("click",close);save.addEventListener("click",commit);
        dialog.returnValue="";
        dialog.addEventListener("close",()=>{cancel.removeEventListener("click",close);save.removeEventListener("click",commit);
          resolve(dialog.returnValue==="save");},{once:true});
        dialog.showModal();
      });
    } finally { a.replaceChildren();b.replaceChildren();await first.destroy();await second.destroy(); }
  }

  async function withClean(action) {
    const doc=documentHandle;
    const currentGeneration=generation;
    if (!doc) throw new Error("Open a regular PDF first.");
    if (!editor.isDirty()) return action(doc);
    const snapshot=await editor.exportBytes({quiet:true});
    if (generation!==currentGeneration) throw new Error("The current PDF changed.");
    const temporary=await openOther(snapshot);
    try {return await action(temporary.doc);}
    finally {await temporary.destroy();}
  }

  async function saveCopy(output,label,format) {
    if (!desktopApi?.exportPdfCopy) {
      downloadBytes(output,label,format==="png"?"image/png":"application/pdf");
      return {ok:true};
    }
    if (!document.hasFocus()) scroller.focus({preventScroll:true});
    const result=await desktopApi.exportPdfCopy(transferableBytes(output),label,format);
    if (result?.ok) setStatus(`Saved ${result.name}.`);
    return result;
  }

  async function editPageDocument(operation) {
    if (saveBusy || transformBusy || readOnly || editor.isBusy()) return;
    transformBusy=true;
    editor.setReadOnly(true);
    updateSaveControls();
    const ticket=generation;
    const label=sourceLabel, file=sourcePath, beforeView={page:currentPage,zoomMode,rotation};
    try {
      const previous=await editor.exportBytes({quiet:true}),dirty=isDirty();
      const result=await operation(previous);
      if (!result || generation!==ticket) return;
      workingHistory.push({bytes:previous,dirty,view:beforeView});
      if (workingHistory.length>6) workingHistory.shift();
      while (workingHistory.length>1 && workingHistory.reduce((total,item)=>total+item.bytes.length,0)>128*1024*1024) workingHistory.shift();
      workingRedo=[];
      await load(result.bytes,label,file,{working:true,viewState:{...beforeView,page:result.page}});
      scheduleRecovery();
      setStatus("Updated page order or layout. Save to apply it to the file.");
    } finally {transformBusy=false;editor.setReadOnly(readOnly);updateSaveControls();}
  }

  async function changePageHistory(isUndo) {
    const from=isUndo ? workingHistory:workingRedo,to=isUndo ? workingRedo:workingHistory;
    if (!from.length || readOnly || saveBusy || transformBusy || editor.isBusy()) return;
    transformBusy=true;
    updateSaveControls();
    const selected=from.pop();
    try {
      to.push({bytes:await editor.exportBytes({quiet:true}),dirty:isDirty(),view:{page:currentPage,zoomMode,rotation}});
      await load(selected.bytes,sourceLabel,sourcePath,{working:true,dirtyBase:selected.dirty,viewState:selected.view});
      scheduleRecovery();
    } finally {transformBusy=false;updateSaveControls();}
  }

  function dropSnapshot() {
    const active=renderedSnapshot;renderedSnapshot=null;
    active?.promise.then(other=>other.destroy()).catch(()=>{});
  }
  async function checkedSnapshot(rev) {
    if (renderedSnapshot?.rev!==rev) {
      dropSnapshot();
      const promise=editor.exportBytes({quiet:true}).then(bytes=>openOther(bytes));
      renderedSnapshot={rev,promise};
    }
    return renderedSnapshot.promise;
  }
  function scheduleComposite() {
    clearTimeout(compositeTimer);
    compositeTimer=setTimeout(()=>paintComposite().catch(error=>{
      if (error?.name!=="RenderingCancelledException") console.warn("Could not refresh the edited PDF preview.",error.message);
    }),85);
  }
  async function paintComposite() {
    const entry=pageEntries[currentPage-1];
    if (!entry?.hasBitmap || document.hidden) return;
    if (!editor.isDirty()) {
      const current=pageEntries[currentPage-1];
      if (current) renderThumbnail(current).catch(()=>{});
      for (const item of pageEntries) {
        item?.composite?.remove();
        item?.pageSurface.classList.remove("has-clean-composite");
        if (item) item.composite=null;
      }
      dropSnapshot();
      return;
    }
    const rev=editor.revision,open=generation,viewport=entry.displayViewport;
    if (entry.composite && entry.compositeRevision===rev && entry.compositeViewport===viewport) return;
    const {doc}=await checkedSnapshot(rev);
    if (rev!==editor.revision || open!==generation || viewport!==entry.displayViewport) return;
    const page=await doc.getPage(entry.pageNumber);
    const pixelRatio=entry.canvas.width/Math.max(1,viewport.width);
    const {canvas}=await renderRegion(page,null,viewport.scale*pixelRatio);
    if (rev!==editor.revision || open!==generation || viewport!==entry.displayViewport) return;
    canvas.className="pdf-sheet-composite";
    if (entry.composite) entry.composite.replaceWith(canvas);
    else entry.pageSurface.insertBefore(canvas,entry.editorLayer);
    entry.composite=canvas;entry.compositeRevision=rev;entry.compositeViewport=viewport;
    entry.pageSurface.classList.add("has-clean-composite");
    renderThumbnail(entry).catch(()=>{});
  }

  function editorChanged() {
    searchGeneration++;
    searchInput.dataset.query="";
    workflows.changed();
    scheduleComposite();
    scheduleRecovery();
    updateSaveControls();
  }

  async function digest(bytes) {
    if (!bytes) return null;
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join("");
  }

  async function readRecovery(ticket) {
    if (!sourcePath || generation!==ticket || !desktopApi?.recoverPdf) return;
    try {
      const pending=await desktopApi.recoverPdf("read",sourcePath);
      if (generation!==ticket) return;
      recoveryPending=pending;
      recoveryChecked=true;
      if (recoveryPending) setStatus("An unsaved PDF draft is available. Use File → Recover work.");
      else scheduleRecovery();
    } catch { if (generation===ticket) recoveryChecked=true; }
  }

  function scheduleRecovery() {
    if (!desktopApi?.recoverPdf || !sourcePath || !recoveryChecked || recoveryPending || readOnly) return;
    clearTimeout(recoveryTimer);
    const ticket=generation, rev=editor.revision, file=sourcePath;
    recoveryTimer=setTimeout(async()=>{
      if (ticket!==generation || rev!==editor.revision || recoveryPending || readOnly || editor.isBusy() || saveBusy) return;
      try {
        if (!isDirty()) {await retireRecovery(file);return;}
        const base=originalFingerprint ||= digest(savedBase);
        const [fingerprint,data]=await Promise.all([base,editor.exportBytes({quiet:true})]);
        if (ticket!==generation || rev!==editor.revision || file!==sourcePath) return;
        await desktopApi.recoverPdf("write",file,{digest:fingerprint,pdf:transferableBytes(data)});
        recoveryError=false;
      } catch(error) {
        if (!recoveryError && ticket===generation && isDirty()) {
          recoveryError=true;setStatus(`Recovery draft could not be saved. ${error.message}`);
        }
      }
    },850);
  }

  async function retireRecovery(file) {
    clearTimeout(recoveryTimer);
    if (!file || !desktopApi?.recoverPdf || readOnly) return;
    await desktopApi.recoverPdf("retire",file).catch(()=>{});
  }
  async function offerRecovery() {
    const ticket=generation;
    if (!sourcePath || !desktopApi?.recoverPdf) return setStatus("There is no recovery draft for this PDF.");
    const draft=recoveryPending || await desktopApi.recoverPdf("read",sourcePath);
    if (!draft || ticket!==generation) return setStatus("There is no recovery draft for this PDF.");
    const matches=draft.digest===await (originalFingerprint ||= digest(savedBase));
    const actions=matches && !readOnly ? [["restore","Restore unsaved changes"],["copy","Save recovered copy"],["discard","Discard draft"]]
      : [["copy","Save recovered copy"],["discard","Discard draft"]];
    const answer=await askPdfAction("Recover unsaved PDF",[{id:"action",label:"Action",value:actions[0][0],values:actions}],{
      note:matches ? "A local draft was saved before the last session ended." : "The source has changed since this draft was saved.",
    });
    if (!answer || ticket!==generation) return;
    if (answer.action==="discard") {
      if (readOnly) return setStatus("Close the writable copy before discarding this draft.");
      await retireRecovery(sourcePath);recoveryPending=null;scheduleRecovery();return;
    }
    const bytes=Uint8Array.from(draft.pdf);
    if (answer.action==="copy") return saveCopy(bytes,sourceLabel.replace(/\.pdf$/i,"")+"-recovered.pdf","pdf");
    if (isDirty()) throw new Error("Save or discard the current edits before restoring a draft.");
    await load(bytes,sourceLabel,sourcePath,{working:true,viewState:{page:currentPage,zoomMode,rotation}});
    recoveryPending=null;scheduleRecovery();
  }

  async function replaceFound() {
    if (searchIndex<0 || !searchInput.value.trim()) throw new Error("Find text in this document first.");
    const entry=pageEntries[searchMatches[searchIndex]-1];
    if (!entry) return;
    goToPage(entry.pageNumber);
    await renderPage(entry);
    await entry.discovery;
    await editor.editFoundText(entry,searchInput.value.trim());
  }

  async function tilePreview() {
    if (!documentHandle) return null;
    const previewDocument = documentHandle;
    const previousStatus = document.getElementById('stats')?.textContent;
    let temporary = null;
    try {
      // Keep clean tiles identical when returning to the grid after a zoom.
      // A hidden editor cannot rely on animation frames. Use a separate
      // print render when the live document has an active display cache.
      const first=pageEntries[0],dirty=editor.isDirty(),turn=rotation;
      if (!dirty && cleanTile?.document===previewDocument && cleanTile.rotation===turn) return cleanTile.png;
      const separate=dirty || first?.hasBitmap || first?.renderTask || !document.hidden;
      const handle = separate ? await (temporary = pdfjs.getDocument({
        data: bytesFrom(dirty ? await editor.exportBytes() : sourceBytes),
        cMapUrl: resourceUrl('cmaps/'), cMapPacked: true,
        standardFontDataUrl: resourceUrl('standard_fonts/'),
        wasmUrl: resourceUrl('wasm/'), isEvalSupported: false, enableScripting: false,
      })).promise : documentHandle;
      const page = await handle.getPage(1);
      const angle = (page.rotate + turn) % 360;
      const unit = page.getViewport({ scale: 1, rotation: angle });
      const viewport = page.getViewport({ scale: Math.min(1600 / unit.width, 1100 / unit.height), rotation: angle });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport,
        background: '#ffffff', intent: 'print', annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
      const png=canvas.toDataURL('image/png');
      if (!dirty && png.length<=2_000_000 && documentHandle===previewDocument) {
        cleanTile={document:previewDocument,rotation:turn,png};
      }
      return png;
    } finally {
      if (temporary) await temporary.destroy();
      if (documentHandle === previewDocument && previousStatus !== undefined) setStatus(previousStatus);
    }
  }

  return {
    load,
    clear: clearDocument,
    setReadOnly,
    isDirty,
    goToPage,
    save: () => saveDocument(),
    isBusy: () => printBusy || saveBusy || transformBusy || editor.isBusy(),
    hasDocument: () => !!documentHandle,
    tilePreview,
    setFileIdentity(filePath, label) {
      sourcePath = filePath;
      sourceLabel = label;
      updateSaveControls();
      setStatus(documentStatus());
    },
    async discard() {
      if (!sourceBytes || saveBusy) return;
      const bytes = sourcePath && desktopApi?.readFile ? await desktopApi.readFile(sourcePath) : bytesFrom(sourceBytes);
      await retireRecovery(sourcePath);
      await load(bytes, sourceLabel, sourcePath, { viewState: { page: currentPage, rotation, zoomMode } });
    },
  };
}

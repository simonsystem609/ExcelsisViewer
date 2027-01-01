import { installPdfSheetPicker } from "./pdf-sheet-picker.mjs";
import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";
import {
  computePrintRenderPlan,
  layoutForPage,
  selectedPages,
} from "./print-layout.mjs";

import { printRegion, printRenderOptions } from "./print-render.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "./vendor/pdfjs/pdf.worker.min.mjs",
  import.meta.url,
).href;

const api = window.batchPrintApp;
const controls = {
  printer: document.getElementById("printer"),
  paperSize: document.getElementById("paperSize"),
  orientation: document.getElementById("orientation"),
  margins: document.getElementById("margins"),
  scaleMode: document.getElementById("scaleMode"),
  customScale: document.getElementById("customScale"),
  copies: document.getElementById("copies"),
  qualityDpi: document.getElementById("qualityDpi"),
  color: document.getElementById("color"),
  duplexMode: document.getElementById("duplexMode"),
  pageRanges: document.getElementById("pageRanges"),
};
const previewStage = document.querySelector(".preview-stage");
const previewSheet = document.getElementById("previewSheet");
const previewContent = document.getElementById("previewContent");
let previewCanvas = document.getElementById("previewCanvas");
const previewPageCount = document.getElementById("previewPageCount");
const previewDecision = document.getElementById("previewDecision");
const borderlessWarning = document.getElementById("borderlessWarning");
const customScaleLabel = document.getElementById("customScaleLabel");
const printButton = document.getElementById("printBtn");
const closeButton = document.getElementById("closeBtn");
const status = document.getElementById("status");
const progress = document.getElementById("progress");
let previewLoadingTask = null;
let previewPdf = null;
let previewRenderTask = null;
let previewRenderGeneration = 0;
let previewPageSize = null;
let previewPageNumber = 0;
let mode = "batch";
let running = false;
let saveTimer = 0;
let previewTimer = 0;
let jobOptions = {};
let sheetIndex = 0;
let previewKey = "";
let previewSignature = "";
let readyToPrint = false;
let hasPrinter = false;
const pageChoice = document.getElementById("pageChoice");
const previewPrev = document.getElementById("previewPrev");
const previewNext = document.getElementById("previewNext");
const clipWarning = document.getElementById("printClipWarning");
const autoButton = document.getElementById("useAutoOrientation");
const dimensions = new Map();

function bytesFrom(value) {
  return value instanceof Uint8Array ? new Uint8Array(value) : Uint8Array.from(value?.data || value || []);
}

function pdfResource(relativePath) {
  return new URL(`./vendor/pdfjs/${relativePath}`, import.meta.url).href;
}

function idlePrintLabel(repeat = false) {
  if (repeat) return mode === "single" ? "Print again" : "Print batch again";
  return mode === "single" ? "Print" : "Print batch";
}

function configureMode(job) {
  mode = job.mode === "single" ? "single" : "batch";
  if (mode !== "single") return;
  document.title = "ExcelsisView Print";
  document.body.classList.add("single-print");
  jobOptions = job.options || {};
  document.getElementById("pageChoiceLabel").hidden = false;
  document.getElementById("openPrintSheets").hidden = false;
  document.getElementById("previewPager").hidden = false;
  pageChoice.querySelector('[value="area"]')?.toggleAttribute("disabled", !jobOptions.clip);
  pageChoice.value = jobOptions.area ? "area" : jobOptions.range ? "range" : "all";
  controls.orientation.querySelector('[value="auto"]').textContent = "Auto per page";
  ["0 mm / paper edge", "5 mm", "12.7 mm"].forEach((label, index) => {
    controls.margins.options[index].textContent = label;
  });
  controls.scaleMode.add(new Option("Shrink oversized only", "shrink"));
  controls.color.add(new Option("Black linework", "black-linework"));
  document.getElementById("printTitle").textContent = "Print PDF";
  document.getElementById("batchSummary").textContent = job.files[0].name;
  document.getElementById("previewHeading").textContent = "Print preview";
  document.getElementById("previewNote").textContent =
    "Use the arrows to review selected sheets. Printer hardware can clip near paper edges.";
  document.getElementById("copiesLabel").textContent = "Copies";
  document.getElementById("pagesLabel").textContent = "Pages";
  printButton.textContent = idlePrintLabel();
}

function setControlValues(settings) {
  controls.paperSize.value = settings.paperSize;
  controls.orientation.value = settings.orientation;
  controls.margins.value = settings.margins;
  controls.scaleMode.value = settings.scaleMode;
  controls.customScale.value = String(settings.customScale);
  controls.copies.value = String(settings.copies);
  controls.qualityDpi.value = String(settings.qualityDpi || 600);
  controls.color.value = settings.blackLinework ? "black-linework" : settings.color ? "color" : "grayscale";
  controls.duplexMode.value = settings.duplexMode;
  controls.pageRanges.value = jobOptions.range || (mode === "single" ? "all" : settings.pageRanges);
}

function selectedSettings() {
  const single = mode === "single";
  const scope = pageChoice.value;
  return {
    single,
    clip: single && scope === "area" ? jobOptions.clip : null,
    area: single && scope === "area",
    deviceName: controls.printer.value,
    paperSize: controls.paperSize.value,
    orientation: controls.orientation.value,
    margins: controls.margins.value,
    scaleMode: controls.scaleMode.value,
    customScale: Number(controls.customScale.value),
    copies: Number(controls.copies.value),
    qualityDpi: Number(controls.qualityDpi.value),
    color: controls.color.value !== "grayscale",
    blackLinework: controls.color.value === "black-linework",
    duplexMode: controls.duplexMode.value,
    pageRanges: !single || scope === "range" ? controls.pageRanges.value.trim()
      : scope === "current" ? String(jobOptions.currentPage || 1)
        : scope === "area" ? String(jobOptions.clip?.page || "") : "all",
  };
}

function updateDependentControls() {
  const custom = controls.scaleMode.value === "custom";
  const borderless = controls.scaleMode.value === "fit-border";
  customScaleLabel.hidden = !custom;
  controls.customScale.disabled = running || !custom;
  controls.margins.disabled = running || borderless || (mode === "single" && !["fit", "shrink"].includes(controls.scaleMode.value));
  if (mode === "single") {
    document.getElementById("pagesLabel").textContent = "Page range";
    document.getElementById("openPrintSheets").disabled = running || !previewPdf;
    pageChoice.disabled = running;
    previewPrev.disabled = running || sheetIndex < 1;
    printButton.disabled = running || !readyToPrint || !hasPrinter;
  }
  borderlessWarning.hidden = !borderless;
}

function updatePreviewLayout() {
  updateDependentControls();
  if (!previewPageSize) return;
  const settings = selectedSettings();
  const layout = layoutForPage(previewPageSize, settings);
  const availableWidth = Math.max(1, previewStage.clientWidth - 40);
  const availableHeight = Math.max(1, previewStage.clientHeight - 40);
  const displayScale = Math.min(
    availableWidth / layout.paperWidthMm,
    availableHeight / layout.paperHeightMm,
  );
  previewSheet.style.width = `${Math.max(1, layout.paperWidthMm * displayScale)}px`;
  previewSheet.style.height = `${Math.max(1, layout.paperHeightMm * displayScale)}px`;
  previewContent.style.left = `${layout.marginMm / layout.paperWidthMm * 100}%`;
  previewContent.style.top = `${layout.marginMm / layout.paperHeightMm * 100}%`;
  previewContent.style.width = `${layout.usableWidthMm / layout.paperWidthMm * 100}%`;
  previewContent.style.height = `${layout.usableHeightMm / layout.paperHeightMm * 100}%`;
  previewCanvas.style.width = `${layout.contentWidthMm / layout.usableWidthMm * 100}%`;
  previewCanvas.style.height = `${layout.contentHeightMm / layout.usableHeightMm * 100}%`;
  previewCanvas.style.maxWidth = "none";
  previewCanvas.style.maxHeight = "none";
  const orientation = layout.landscape ? "Landscape" : "Portrait";
  if (mode === "single") {
    previewCanvas.style.filter = settings.color ? "" : "grayscale(1)";
    previewDecision.textContent = `${orientation} · ${layout.paperWidthMm} × ${layout.paperHeightMm} mm · ${(layout.printScale * 100).toFixed(2).replace(/\.?0+$/, "")}%`;
    const edges = [];
    if (layout.clippedXMm > 0.02) edges.push(`${layout.clippedXMm.toFixed(1)} mm at left and right`);
    if (layout.clippedYMm > 0.02) edges.push(`${layout.clippedYMm.toFixed(1)} mm at top and bottom`);
    clipWarning.hidden = !edges.length;
    clipWarning.textContent = edges.length ? `Page ${previewPageNumber} is clipped by ${edges.join(" and ")}.` : "";
    autoButton.hidden = !edges.length || settings.orientation === "auto"
      || layout.landscape === (previewPageSize.width > previewPageSize.height);
    return;
  }
  const edgeNote = layout.fitToBorder ? " - paper border" : "";
  previewDecision.textContent = settings.orientation === "auto"
    ? `Auto -> ${orientation}${edgeNote}`
    : `${orientation}${edgeNote}`;
}

async function renderPreviewPage(pageNumber, settings = selectedSettings()) {
  if (!previewPdf) return;
  const generation = ++previewRenderGeneration;
  previewRenderTask?.cancel();
  const page = await previewPdf.getPage(pageNumber);
  if (generation !== previewRenderGeneration) return;
  const box = settings.clip?.page === pageNumber ? settings.clip.box : null;
  const base = printRegion(page, box);
  const renderScale = Math.min(1600 / base.width, 1600 / base.height, 2.5);
  const region = printRegion(page, box, renderScale);
  const nextCanvas = document.createElement("canvas");
  nextCanvas.id = "previewCanvas";
  nextCanvas.width = Math.max(1, Math.round(region.width));
  nextCanvas.height = Math.max(1, Math.round(region.height));
  const rendering = printRenderOptions(pdfjs, page, nextCanvas, region, settings);
  if (mode === "batch") delete rendering.options.intent;
  const task = page.render(rendering.options);
  rendering.setTask(task);
  previewRenderTask = task;
  try {
    await task.promise;
  } catch (error) {
    if (error?.name === "RenderingCancelledException") return;
    throw error;
  } finally {
    if (previewRenderTask === task) previewRenderTask = null;
  }
  if (generation !== previewRenderGeneration) return;
  previewCanvas.replaceWith(nextCanvas);
  previewCanvas = nextCanvas;
  previewPageSize = { width: base.width, height: base.height };
  previewPageNumber = pageNumber;
  previewPageCount.textContent = `Page ${pageNumber} of ${previewPdf.numPages}`;
  updatePreviewLayout();
}

async function renderSelectedPreview() {
  if (!previewPdf) return;
  if (mode === "single") return renderSinglePreview();
  const pages = selectedPages(controls.pageRanges.value, previewPdf.numPages);
  if (!pages.length) {
    previewDecision.textContent = "No page selected";
    return;
  }
  if (pages[0] === previewPageNumber && previewPageSize) {
    updatePreviewLayout();
    return;
  }
  await renderPreviewPage(pages[0]);
}

async function renderSinglePreview() {
  const request = ++previewRenderGeneration;
  const settings = selectedSettings();
  const pages = settings.pageRanges
    ? selectedPages(settings.pageRanges, previewPdf.numPages, { strict: true }) : [];
  readyToPrint = false;
  updateDependentControls();
  if (!pages.length || !controls.customScale.checkValidity() || !controls.copies.checkValidity()) {
    previewDecision.textContent = "Enter a valid page range, scale and copy count.";
    previewNext.disabled = true;
    return;
  }
  sheetIndex = Math.min(sheetIndex, pages.length - 1);
  previewNext.disabled = running || sheetIndex >= pages.length - 1;
  document.getElementById("previewPosition").textContent = `${sheetIndex + 1} / ${pages.length}`;
  const page = pages[sheetIndex];
  const signature = JSON.stringify([page, settings.clip, settings.blackLinework]);
  if (signature !== previewKey) {
    await renderPreviewPage(page, settings);
    if (request + 1 !== previewRenderGeneration || previewPageNumber !== page) return;
    previewKey = signature;
  } else updatePreviewLayout();
  const currentRequest = previewRenderGeneration;
  const planSignature = JSON.stringify(settings);
  if (planSignature !== previewSignature) {
    const sizes = [];
    for (const number of pages) {
      const key = JSON.stringify([number, settings.clip]);
      if (!dimensions.has(key)) {
        const region = printRegion(await previewPdf.getPage(number), settings.clip?.box);
        dimensions.set(key, { width: region.width, height: region.height });
      }
      if (currentRequest !== previewRenderGeneration) return;
      sizes.push(dimensions.get(key));
    }
    const plan = computePrintRenderPlan(sizes, settings);
    status.textContent = `${pages.length} page(s) · ${settings.copies} copy/copies · ${plan.effectiveDpi} DPI`
      + (plan.reducedQuality ? ` (reduced from ${plan.requestedDpi} DPI to fit memory)` : "");
    previewSignature = planSignature;
  }
  readyToPrint = true;
  updateDependentControls();
}

function refreshSinglePreview({ reset = false } = {}) {
  if (mode !== "single") return;
  if (reset) sheetIndex = 0;
  readyToPrint = false;
  previewRenderGeneration++;
  previewRenderTask?.cancel();
  updateDependentControls();
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    renderSelectedPreview().catch(error => { status.textContent = error.message; });
  }, 100);
}

pageChoice?.addEventListener("change", () => {
  if (pageChoice.value === "all") controls.pageRanges.value = "all";
  if (pageChoice.value === "current") controls.pageRanges.value = String(jobOptions.currentPage || 1);
  if (pageChoice.value === "area") controls.pageRanges.value = String(jobOptions.clip?.page || "");
  if (pageChoice.value === "range") {
    if (controls.pageRanges.value === "all") controls.pageRanges.value = "";
    controls.pageRanges.focus();
  }
  refreshSinglePreview({ reset: true });
});
previewPrev?.addEventListener("click", () => { sheetIndex = Math.max(0, sheetIndex - 1); refreshSinglePreview(); });
previewNext?.addEventListener("click", () => { sheetIndex++; refreshSinglePreview(); });
autoButton?.addEventListener("click", () => { controls.orientation.value = "auto"; refreshSinglePreview(); });

installPdfSheetPicker({
  prefix:"print",button:document.getElementById("openPrintSheets"),field:controls.pageRanges,
  pdf:()=>previewPdf,canOpen:()=>!running,readRange:()=>selectedSettings().pageRanges,
  onApply(range) {
    controls.pageRanges.value=range;
    pageChoice.value=range==="all" ? "all" : "range";
    refreshSinglePreview({reset:true});
  },
});

async function loadPreview(bytes) {
  previewLoadingTask = pdfjs.getDocument({
    data: bytesFrom(bytes),
    cMapUrl: pdfResource("cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: pdfResource("standard_fonts/"),
    wasmUrl: pdfResource("wasm/"),
    iccUrl: pdfResource("iccs/"),
    enableXfa: true,
    enableScripting: false,
    isEvalSupported: false,
    useWorkerFetch: false,
  });
  previewPdf = await previewLoadingTask.promise;
  await renderSelectedPreview();
}

function setDisabled(disabled) {
  for (const control of Object.values(controls)) control.disabled = disabled;
  printButton.disabled = disabled;
  updateDependentControls();
}

api.onProgress((state) => {
  status.textContent = state.message || "";
  progress.value = state.total ? Math.round((state.index / state.total) * 100) : 0;
  if (state.phase === "complete" || state.phase === "canceled" || state.phase === "error") {
    running = false;
    setDisabled(false);
    printButton.textContent = state.phase === "complete" ? idlePrintLabel(true) : idlePrintLabel();
    closeButton.textContent = "Close";
    if (state.phase === "complete") progress.value = 100;
  }
});

for (const control of Object.values(controls)) {
  const onChange = () => {
    if (mode === "single") {
      if (control === controls.pageRanges) pageChoice.value = controls.pageRanges.value.trim().toLowerCase() === "all" ? "all" : "range";
      refreshSinglePreview({ reset: control === controls.pageRanges });
      return;
    }
    updatePreviewLayout();
    if (control === controls.pageRanges) {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        renderSelectedPreview().catch((error) => {
          status.textContent = error?.message || "Could not update the preview page.";
        });
      }, 220);
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      api.saveSettings(selectedSettings()).catch(() => {});
    }, 250);
  };
  control.addEventListener("input", onChange);
  control.addEventListener("change", onChange);
}

printButton.addEventListener("click", async () => {
  if (mode === "single" && !readyToPrint) return;
  try {
    running = true;
    setDisabled(true);
    closeButton.disabled = false;
    closeButton.textContent = mode === "single" ? "Cancel preparation" : "Stop after current PDF";
    status.textContent = mode === "single" ? "Starting print..." : "Starting batch print...";
    progress.value = 0;
    await api.start(selectedSettings());
  } catch (error) {
    running = false;
    setDisabled(false);
    closeButton.textContent = "Close";
    status.textContent = error?.message || "Could not start printing.";
  }
});

closeButton.addEventListener("click", async () => {
  if (running) {
    await api.cancel();
    status.textContent = mode === "single"
      ? "Cancellation requested..."
      : "Stopping after the current PDF...";
    closeButton.disabled = true;
    return;
  }
  clearTimeout(saveTimer);
  clearTimeout(previewTimer);
  const remembered = selectedSettings();
  if (mode === "single") remembered.pageRanges = "all";
  await api.saveSettings(remembered).catch(() => {});
  window.close();
});

new ResizeObserver(updatePreviewLayout).observe(previewStage);
window.addEventListener("unload", () => {
  previewRenderGeneration += 1;
  previewRenderTask?.cancel();
  previewLoadingTask?.destroy().catch(() => {});
});

try {
  const job = await api.getJob();
  configureMode(job);
  if (mode === "batch") {
    document.getElementById("batchSummary").textContent = `${job.files.length} selected PDF document(s)`;
  }
  document.getElementById("previewLabel").textContent = job.files[0].name;
  controls.printer.replaceChildren();
  for (const printer of job.printers) {
    const option = document.createElement("option");
    option.value = printer.name;
    option.textContent = `${printer.displayName}${printer.isDefault ? " (default)" : ""}`;
    controls.printer.append(option);
  }
  setControlValues(job.settings);
  const savedPrinter = job.printers.find((printer) => printer.name === job.settings.deviceName);
  const defaultPrinter = job.printers.find((printer) => printer.isDefault) || job.printers[0];
  controls.printer.value = savedPrinter?.name || defaultPrinter?.name || "";
  hasPrinter = job.printers.length > 0;
  await loadPreview(job.firstBytes);
  if (!hasPrinter) throw new Error("No Windows printers are available.");
  if (mode === "batch") {
    status.textContent = "Review the first PDF and settings, then print the batch.";
    printButton.disabled = false;
  }
  updateDependentControls();
} catch (error) {
  status.textContent = error?.message || "Could not prepare the print preview.";
  printButton.disabled = true;
}

import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";
import {
  computePrintRenderPlan,
  selectedPages,
} from "./print-layout.mjs";

import { printRegion, printRenderOptions } from "./print-render.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "./vendor/pdfjs/pdf.worker.min.mjs",
  import.meta.url,
).href;

function bytesFrom(value) {
  return value instanceof Uint8Array ? new Uint8Array(value) : Uint8Array.from(value?.data || value || []);
}

function pdfResource(relativePath) {
  return new URL(`./vendor/pdfjs/${relativePath}`, import.meta.url).href;
}

try {
  const job = await window.printDocumentApp.getJob();
  const task = pdfjs.getDocument({
    data: bytesFrom(job.bytes),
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
  const pdf = await task.promise;
  const pageNumbers = selectedPages(job.settings.pageRanges, pdf.numPages, { strict: job.settings.single });
  if (!pageNumbers.length) throw new Error("The page range does not select any pages.");

  const records = [];
  for (const pageNumber of pageNumbers) {
    const page = await pdf.getPage(pageNumber);
    const clip = job.settings.clip?.page === pageNumber ? job.settings.clip.box : null;
    const region = printRegion(page, clip);
    records.push({
      page,
      pageNumber,
      clip,
      size: { width: region.width, height: region.height },
    });
  }
  const plan = computePrintRenderPlan(records.map((record) => record.size), job.settings);
  const pagesElement = document.getElementById("pages");
  const dimensions = [plan.layouts[0].paperWidthMm, plan.layouts[0].paperHeightMm].sort((a,b)=>a-b);
  if (plan.landscape) dimensions.reverse();
  // PDF.js's print service specifies physical @page dimensions as well as
  // raster DPI. Without this, Chromium can paginate/shrink an A4 canvas into
  // its default Letter page before the printer receives it.
  document.styleSheets[0].insertRule(`@page { size: ${dimensions[0]}mm ${dimensions[1]}mm; margin: 0; }`);

  for (let index = 0; index < records.length; index += 1) {
    const { page, clip } = records[index];
    const layout = plan.layouts[index];
    const region = printRegion(page, clip, layout.printScale * plan.effectiveDpi / 72);
    const sheet = document.createElement("section");
    sheet.className = "print-sheet";
    sheet.style.width = `${dimensions[0]}mm`;
    sheet.style.height = `${dimensions[1]}mm`;
    const pageFrame = document.createElement("div");
    pageFrame.className = "print-page-frame";
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(region.width));
    canvas.height = Math.max(1, Math.round(region.height));
    canvas.style.width = `${layout.contentWidthMm}mm`;
    canvas.style.height = `${layout.contentHeightMm}mm`;
    canvas.classList.toggle("rotate-landscape", layout.landscape !== plan.landscape);
    pageFrame.append(canvas);
    sheet.append(pageFrame);
    pagesElement.append(sheet);
    const rendering = printRenderOptions(pdfjs, page, canvas, region, job.settings);
    const renderTask = page.render(rendering.options);
    rendering.setTask(renderTask);
    await renderTask.promise;
  }
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await window.printDocumentApp.ready({
    landscape: plan.landscape,
    pageCount: pageNumbers.length,
    requestedDpi: plan.requestedDpi,
    effectiveDpi: plan.effectiveDpi,
    reducedQuality: plan.reducedQuality,
    mixedOrientation: plan.mixedOrientation,
  });
} catch (error) {
  await window.printDocumentApp.fail(error?.message || "Could not render the PDF for printing.");
}

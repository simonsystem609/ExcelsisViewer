// Shared single-PDF preview and output geometry.
export function printRegion(page, clip, scale = 1) {
  const viewport = page.getViewport({ scale });
  if (!clip) return { viewport, x: 0, y: 0, width: viewport.width, height: viewport.height };
  const corners = [...viewport.convertToViewportPoint(clip[0],clip[1]),...viewport.convertToViewportPoint(clip[2],clip[3])];
  const x = Math.max(0, Math.min(corners[0], corners[2]));
  const y = Math.max(0, Math.min(corners[1], corners[3]));
  const width = Math.min(viewport.width, Math.max(corners[0], corners[2])) - x;
  const height = Math.min(viewport.height, Math.max(corners[1], corners[3])) - y;
  if (!(width > 0 && height > 0)) throw new Error("The selected area lies outside this page.");
  return { viewport, x, y, width, height };
}

export function printRenderOptions(pdfjs, page, canvas, region, settings) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const result = {
    canvas, canvasContext: ctx, viewport: region.viewport, intent: "print",
    transform: [1, 0, 0, 1, -region.x, -region.y],
  };
  if (!settings.blackLinework) return { options: result, setTask() {} };
  // PDF.js paints stroked vectors and glyphs through these calls. Image
  // compositing and ordinary fills are excluded. Preserve white knockouts.
  let task;
  let drawingText = false;
  const textOperators = new Set([pdfjs.OPS.showText, pdfjs.OPS.showSpacedText,
    pdfjs.OPS.nextLineShowText, pdfjs.OPS.nextLineSetSpacingShowText]);
  result.operationsFilter = index => {
    drawingText = textOperators.has(task?._internalRenderTask?.operatorList?.fnArray[index]);
    return true;
  };
  const toBlack = (method, property, onlyText) => {
    const draw = ctx[method];
    ctx[method] = function (...args) {
      const color = this[property];
      if ((onlyText && !drawingText) || typeof color !== "string" || color === "#ffffff") {
        return draw.apply(this, args);
      }
      this[property] = "#000000";
      try { return draw.apply(this, args); }
      finally { this[property] = color; }
    };
  };
  toBlack("stroke", "strokeStyle", false);
  toBlack("strokeText", "strokeStyle", false);
  toBlack("fillText", "fillStyle", false);
  toBlack("fill", "fillStyle", true);
  return { options: result, setTask(value) { task = value; } };
}

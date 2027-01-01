export function createPdfScrollThumb({ scroller, getCount, getPage, goToPage, preview }) {
  const panel = document.getElementById("pdfScrollControl");
  const slider = document.getElementById("pdfScrollPage");
  const bubble = document.getElementById("pdfScrollPreview");
  const label = document.getElementById("pdfScrollLabel");
  const canvas = document.getElementById("pdfScrollCanvas");
  let timer = 0;
  let dragging = false;
  let pendingPage = null;
  let previewTimer = 0;
  let revision = 0;
  function clear() {
    clearTimeout(timer);
    clearTimeout(previewTimer);
    revision++;
    dragging = false;
    pendingPage = null;
    panel.hidden = true;
    bubble.hidden = true;
  }
  function show() {
    const count = getCount();
    if (count < 2) return;
    clearTimeout(timer);
    panel.hidden = false;
    slider.max = String(count);
    if (!dragging && pendingPage == null) slider.value = String(getPage());
    timer = setTimeout(() => { if (!dragging) clear(); }, 5000);
  }
  function follow() {
    if (!panel.hidden && pendingPage == null && !dragging) slider.value = String(getPage());
  }
  function showPreview() {
    const page = Number(slider.value);
    const ticket = ++revision;
    pendingPage = page;
    label.textContent = `Page ${page} of ${getCount()}`;
    slider.setAttribute("aria-valuetext", label.textContent);
    bubble.hidden = false;
    canvas.hidden = true;
    const position = (page-1) / Math.max(1,getCount()-1);
    const travel = Math.max(0,panel.clientHeight-bubble.offsetHeight);
    bubble.style.top = `${travel*position}px`;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      try {
        const image = await preview(page);
        if (!image?.width || ticket !== revision || bubble.hidden) return;
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext("2d").drawImage(image, 0, 0);
        canvas.hidden = false;
      } catch {
        if (ticket === revision && !bubble.hidden) label.textContent += " · preview unavailable";
      }
    }, 75);
  }
  function commit() {
    const page = pendingPage;
    pendingPage = null;
    if (page) goToPage(page);
    show();
    if (page) {
      const ticket = revision;
      setTimeout(() => { if (ticket === revision && !dragging) bubble.hidden = true; }, 650);
    }
  }
  slider.addEventListener("pointerdown", () => { dragging = true; show(); showPreview(); });
  slider.addEventListener("input", () => { showPreview(); show(); });
  slider.addEventListener("change", () => { if (!dragging) commit(); });
  window.addEventListener("pointerup", () => {
    if (!dragging) return;
    dragging = false;
    commit();
  });
  window.addEventListener("pointercancel", () => { if (dragging) clear(); });
  window.addEventListener("blur", clear);
  scroller.addEventListener("wheel", event => { if (!event.ctrlKey && event.deltaY) show(); }, { passive:true });
  scroller.addEventListener("scroll", follow, { passive:true });
  return { clear, show, follow };
}

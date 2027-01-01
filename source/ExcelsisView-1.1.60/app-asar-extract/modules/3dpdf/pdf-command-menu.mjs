export function createPdfCommandMenu(root) {
  let anchor = null;
  let generation = 0;
  let items = [];
  let dismiss = null;
  function close(restore = false) {
    generation++;
    const cleanup = dismiss;
    dismiss = null;
    const previous = anchor;
    anchor = null;
    items = [];
    root.hidden = true;
    root.replaceChildren();
    cleanup?.();
    if (restore && previous?.isConnected) previous.focus({preventScroll:true});
  }
  function show({ x, y, title, commands, focus = document.activeElement, onClose = null }) {
    close();
    dismiss = onClose;
    anchor = focus;
    const revision = generation;
    if (title) {
      const heading = document.createElement("div");
      heading.className = "pdf-menu-title";
      heading.textContent = title;
      root.append(heading);
    }
    for (const command of commands.filter(Boolean)) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role","menuitem");
      button.textContent = command.label;
      if (command.icon) button.prepend(command.icon);
      button.disabled = !!command.disabled;
      button.title = command.reason || "";
      button.classList.toggle("danger",!!command.danger);
      if (command.keys) {
        const hint = document.createElement("kbd");
        hint.textContent = command.keys;
        button.append(hint);
      }
      button.addEventListener("click", () => {
        if (revision !== generation || command.disabled) return;
        close();
        Promise.resolve().then(command.run).catch(error => command.error?.(error));
      });
      root.append(button);
      if (!button.disabled) items.push(button);
    }
    if (!root.querySelector("button")) { close(); return; }
    root.hidden = false;
    const rect = root.getBoundingClientRect();
    root.style.left = `${Math.max(4,Math.min(x,innerWidth-rect.width-6))}px`;
    root.style.top = `${Math.max(4,Math.min(y,innerHeight-rect.height-6))}px`;
    items[0]?.focus({preventScroll:true});
  }
  root.addEventListener("keydown", event => {
    const index = items.indexOf(document.activeElement);
    const keys = ["Escape","Tab","ArrowDown","ArrowUp","ArrowLeft","ArrowRight","Home","End"];
    if (!keys.includes(event.key)) return;
    if (event.key !== "Tab") event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape" || event.key === "Tab") return close(true);
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length-1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus({preventScroll:true});
  });
  document.addEventListener("pointerdown", event => {
    if (!root.hidden && !root.contains(event.target) && event.target !== anchor) close();
  }, true);
  window.addEventListener("blur",()=>close());
  return {
    show, close,
    from(button,title,commands) {
      const rect = button.getBoundingClientRect();
      show({ x:rect.left,y:rect.bottom+3,title,commands,focus:button });
    },
    get open() { return !root.hidden; },
  };
}

export const menuCommand = (label, run, options = {}) => ({ label, run, ...options });

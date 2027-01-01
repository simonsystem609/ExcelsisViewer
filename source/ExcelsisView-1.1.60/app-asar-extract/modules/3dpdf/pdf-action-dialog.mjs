export function askPdfAction(title, fields, { apply = "Apply", note = "", validate } = {}) {
  const dialog = document.getElementById("pdfActionDialog");
  if (dialog.open) return Promise.resolve(null);
  const target = document.getElementById("pdfActionFields");
  const error = document.getElementById("pdfActionError");
  const form = dialog.querySelector("form");
  const cancel = document.getElementById("pdfActionCancel");
  const confirm = document.getElementById("pdfActionApply");
  document.getElementById("pdfActionTitle").textContent = title;
  confirm.textContent = apply;
  error.textContent = "";
  target.replaceChildren();
  if (note) {
    const p = document.createElement("p");
    p.className = "modal-note";
    p.textContent = note;
    target.append(p);
  }
  const inputs = new Map();
  for (const field of fields) {
    const row = document.createElement("label");
    row.className = "pdf-action-field";
    const caption = document.createElement("span");
    caption.textContent = field.label;
    const input = document.createElement(field.values ? "select" : "input");
    if (field.values) for (const [value,name] of field.values) input.add(new Option(name,value));
    else input.type = field.type || "text";
    input.value = field.value ?? "";
    if (field.type === "checkbox") input.checked = !!field.value;
    for (const name of ["min","max","step","maxLength","accept"]) if (field[name] != null) input[name] = field[name];
    input.required = field.required ?? false;
    row.append(caption,input);
    inputs.set(field.id,input);
    target.append(row);
  }
  return new Promise(resolve => {
    let output = null;
    const submit = event => {
      event.preventDefault();
      const values = Object.fromEntries([...inputs].map(([key,input]) => [key,
        input.type === "file" ? input.files?.[0] || null : input.type === "checkbox" ? input.checked : input.value]));
      try {
        validate?.(values);
        output = values;
        dialog.close();
      } catch (issue) { error.textContent = issue.message; }
    };
    const close = () => dialog.close();
    form.addEventListener("submit",submit);
    cancel.addEventListener("click",close);
    dialog.addEventListener("close",() => {
      form.removeEventListener("submit",submit);
      cancel.removeEventListener("click",close);
      target.replaceChildren();
      resolve(output);
    },{ once:true });
    dialog.showModal();
  });
}

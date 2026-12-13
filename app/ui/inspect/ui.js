export const count = (value) => Number.isFinite(value) ? integer.format(value) : "—";
export function number(value) {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  return value !== 0 && (magnitude < 0.001 || magnitude >= 1e12) ? scientific.format(value) : decimal.format(value);
}
export const share = (value) => Number.isFinite(value) ? percentage.format(value) : "—";
const integer = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });
const scientific = new Intl.NumberFormat("en", { notation: "scientific", maximumSignificantDigits: 4 });
const percentage = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

export function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

export function button(text, className, action) {
  const node = element("button", className, text);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

export function valueLabel(value) {
  return value === "" ? "(empty value)" : String(value);
}

export function selectField(label, items, selected, change) {
  const wrapper = element("label", "wk-field", label);
  const select = element("select");
  for (const { path, label: caption } of items) {
    const option = element("option", "", caption ?? path);
    option.value = path;
    select.append(option);
  }
  select.value = selected ?? items[0]?.path ?? "";
  select.disabled = !items.length;
  select.addEventListener("change", () => change(select.value));
  wrapper.append(select);
  return wrapper;
}

export function note(text) {
  return element("p", "analytics-note", text);
}

export function dataTable(headings, rows) {
  const wrap = element("div", "analytics-table-scroll");
  const table = element("table", "analytics-table");
  const header = table.createTHead().insertRow();
  for (const label of headings) {
    const cell = element("th", "", label);
    cell.scope = "col";
    header.append(cell);
  }
  const body = table.createTBody();
  for (const entries of rows) {
    const row = body.insertRow();
    for (const entry of entries) {
      const cell = row.insertCell();
      if (entry instanceof Node) cell.append(entry);
      else cell.textContent = entry;
    }
  }
  wrap.append(table);
  return wrap;
}

export function dataDetails(table, label = "View data") {
  const node = element("details", "analytics-data");
  node.append(element("summary", "", label), table);
  return node;
}

export function summary(entries) {
  const list = element("dl", "analytics-summary");
  for (const [label, value] of entries) {
    const item = element("div");
    item.append(element("dt", "", label), element("dd", "", value));
    list.append(item);
  }
  return list;
}

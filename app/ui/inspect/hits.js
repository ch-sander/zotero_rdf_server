import { exportIdHits, loadHits } from "./opensearch.js";
import { button, count, dataTable, element, note } from "./ui.js";

const PAGE_SIZE = 25;

function display(value) {
  if (Array.isArray(value)) return value.join(", ") || "—";
  return value == null || value === "" ? "—" : String(value);
}

function viewerLink(hit, source) {
  const label = source.label || source.meta?.file_label || source.meta?.file || "Untitled document";
  const link = element("a", "analytics-table-button", display(label));
  link.href = `/plugin/fts/view/${encodeURIComponent(hit._id)}`;
  if (typeof source.viewer === "string" && source.viewer) {
    try {
      const linkUrl = new URL(source.viewer, window.location.href);
      if (["https:", "http:"].includes(linkUrl.protocol)) link.href = linkUrl.href;
    } catch {
      // The Workbench viewer can open the hit by its ID.
    }
  }
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function hitRow(hit) {
  const source = hit._source ?? {};
  const meta = source.meta ?? {};
  return [
    viewerLink(hit, source), display(source.page), display(meta.library_label ?? meta.library ?? source.source),
    display(meta.date ?? meta.year), element("code", "analytics-hit-id", display(hit._id)),
    element("code", "analytics-hit-id", display(source.doc_id))
  ];
}

function csvCell(value) {
  const raw = Array.isArray(value) ? JSON.stringify(value) : String(value ?? "");
  return `"${raw.replaceAll('"', '""')}"`;
}

function downloadCsv(index, parts) {
  const blob = new Blob(parts, { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = element("a");
  link.download = `${index}-ids.csv`;
  link.href = url;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function exportControls(ctx, estimate, paging) {
  const actions = element("div", "analytics-hits-actions");
  const feedback = element("p", "analytics-status");
  feedback.setAttribute("role", "status");
  let running;

  const cancel = button("Cancel export", "wk-button", () => running?.abort());
  cancel.hidden = true;
  const download = button("Export IDs (CSV)", "wk-button wk-primary", async () => {
    running = new AbortController();
    const signal = AbortSignal.any([ctx.signal, running.signal]);
    const disabled = paging.map((item) => item.disabled);
    download.disabled = true;
    cancel.hidden = false;
    feedback.removeAttribute("data-error");
    feedback.textContent = "Preparing ID export…";
    for (const item of paging) item.disabled = true;
    const parts = ["_index,_id,doc_id\r\n"];
    let rows = 0;
    try {
      const exported = await exportIdHits(ctx.index, ctx.query, estimate, signal, (hits, total) => {
        parts.push(hits.map((hit) => [hit._index, hit._id, hit._source?.doc_id].map(csvCell).join(",") + "\r\n").join(""));
        rows += hits.length;
        feedback.textContent = `Read ${count(rows)}${total === null ? "" : ` of ${count(total)}`} IDs…`;
      });
      signal.throwIfAborted();
      downloadCsv(ctx.index, parts);
      feedback.textContent = `Exported ${count(exported)} ${exported === 1 ? "ID" : "IDs"}.`;
    } catch (error) {
      if (ctx.signal.aborted) return;
      feedback.textContent = signal.aborted ? "Export canceled." : error.message;
      feedback.toggleAttribute("data-error", !signal.aborted);
    } finally {
      running = undefined;
      download.disabled = false;
      cancel.hidden = true;
      paging.forEach((item, index) => { item.disabled = disabled[index]; });
    }
  });
  actions.append(download, cancel);
  return { actions, feedback };
}

export async function hitsView(ctx) {
  const page = ctx.settings.hitsPage;
  const from = page * PAGE_SIZE;
  const move = (offset) => {
    ctx.settings.hitsPage = page + offset;
    ctx.redraw();
  };
  const previous = button("Previous", "wk-button", () => move(-1));
  previous.disabled = page === 0;

  let data;
  try {
    data = await loadHits(ctx.index, ctx.query, from, PAGE_SIZE, ctx.signal);
  } catch (error) {
    if (!ctx.signal.aborted && page > 0) ctx.output.append(previous);
    throw error;
  }

  const { hits, total } = data;
  if (!hits.length) {
    ctx.output.append(note(page === 0 ? "No matching documents." : "There are no documents on this page."));
    if (page > 0) ctx.output.append(previous);
    return;
  }

  const next = button("Next", "wk-button", () => move(1));
  next.disabled = total === null ? hits.length < PAGE_SIZE : from + hits.length >= total;
  const { actions, feedback } = exportControls(ctx, total, [previous, next]);
  const toolbar = element("div", "analytics-hits-toolbar");
  const label = `${count(from + 1)}–${count(from + hits.length)}${total === null ? "" : ` of ${count(total)}`} matching documents`;
  toolbar.append(element("p", "analytics-note", label), actions);
  const pager = element("div", "analytics-pager");
  pager.append(previous, element("span", "", `Page ${count(page + 1)}`), next);
  ctx.output.append(toolbar, feedback, dataTable(["Document", "Page", "Library / source", "Date", "OpenSearch ID", "Document ID"], hits.map(hitRow)), pager);
}

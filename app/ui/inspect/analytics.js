import { aggregate, allOf, bucketCounts, keyedFilters, keywordContains, loadFields, matchAll, rangeFilter, readTerms, resetInspector, term, termsAgg, termsFilter } from "./opensearch.js";
import { button, count, element, selectField, share, valueLabel } from "./ui.js";
import { views } from "./views.js";

const DEFAULT_INDEX = "scigma-main-corpus";
const PRODUCTION = window.location.hostname === "app.scigma.de";
const FACET_TERMS = 8;
const FACET_SEARCH_TERMS = 24;
const FACET_SEARCH_DELAY = 280;
const byId = (id) => document.getElementById(id);
const indexSelect = byId("index-select");
const queryInput = byId("query");
const dashboard = byId("analytics-dashboard");
const controls = byId("view-controls");
const output = byId("view-output");
const tabs = [...document.querySelectorAll("[data-view]")];
const state = {
  query: "", index: DEFAULT_INDEX, fields: [], byPath: new Map(),
  keywords: [], numbers: [], measured: [], docNumbers: [],
  keywordsSelected: new Map(), ranges: new Map(), facets: [], facetSearch: new Map(), facetJoins: new Map(),
  view: "distribution", settings: {}
};
let mappingRun;
let facetRun;
let facetSearchTimer;
let viewRun;
let disposeChart;
let facetLists = [];

function status(id, text, failed = false) {
  const node = byId(id);
  node.textContent = text;
  node.toggleAttribute("data-error", failed);
}

function errorText(error) {
  return error instanceof TypeError && error.message === "Failed to fetch"
    ? "The OpenSearch proxy is unavailable from this page."
    : error.message;
}

function preferred(fields, names, limit = 1) {
  const paths = fields.map(({ path }) => path);
  return [...new Set([...names.filter((name) => paths.includes(name)), ...paths])].slice(0, limit);
}

function initializeFields(fields) {
  state.fields = fields;
  state.byPath = new Map(fields.map((field) => [field.path, field]));
  state.keywords = fields.filter((field) => field.kind === "keyword");
  state.numbers = fields.filter((field) => field.kind === "number");
  state.measured = fields.filter((field) => field.kind !== "keyword");
  state.docNumbers = state.numbers.filter((field) => !field.nested.length);
  const defaults = preferred(state.keywords, ["meta.language", "meta.library_label", "meta.collection_labels", "source"], 3);
  state.facets = defaults;
  state.settings = {
    distribution: preferred(state.measured, ["meta.year", "meta.date", "text_length"])[0],
    cloud: preferred(state.keywords, ["significant_terms", "frequent_terms", "concepts_flat.normalized"])[0],
    correlation: preferred(state.docNumbers, ["meta.year", "page", "text_length"], 4),
    coX: defaults[0], coY: defaults[1] ?? defaults[0], coMetric: "count",
    groupField: defaults[0], groupMetric: preferred(state.numbers, ["text_length", "page", "meta.year"])[0],
    groupStatistic: "mean", coverageFilter: "", coveragePage: 0, hitsPage: 0
  };
}

function facetJoin(path) {
  return state.facetJoins.get(path) ?? "any";
}

function currentQuery(excludePath) {
  const base = state.query ? { query_string: {
    query: state.query, default_field: "text", default_operator: "AND"
  } } : matchAll;
  const clauses = [];
  for (const [path, { field, values }] of state.keywordsSelected) {
    if (path !== excludePath) clauses.push(termsFilter(field, values, facetJoin(path)));
  }
  for (const { field, bounds } of state.ranges.values()) clauses.push(rangeFilter(field, bounds));
  return allOf(clauses, base);
}

function chip(text, remove) {
  const entry = button(`${text} ×`, "analytics-chip", () => { remove(); refresh(); });
  entry.setAttribute("aria-label", `Remove ${text} filter`);
  return entry;
}

function renderChips() {
  const target = byId("analytics-chips");
  target.replaceChildren();
  if (state.query) target.append(chip(`Query: ${state.query}`, () => { state.query = ""; queryInput.value = ""; }));
  for (const [path, { values }] of state.keywordsSelected) {
    const description = values.map(valueLabel).join(facetJoin(path) === "all" ? " and " : " or ");
    target.append(chip(`${path}: ${description}`, () => state.keywordsSelected.delete(path)));
  }
  for (const [path, { label }] of state.ranges) {
    target.append(chip(`${path}: ${label}`, () => state.ranges.delete(path)));
  }
  byId("analytics-filters").hidden = !target.childElementCount;
}

function updateTerm(field, value, toggle = true) {
  const current = state.keywordsSelected.get(field.path) ?? { field, values: [] };
  const exists = current.values.includes(value);
  current.values = exists ? current.values.filter((entry) => !toggle || entry !== value) : [...current.values, value];
  if (current.values.length) state.keywordsSelected.set(field.path, current);
  else state.keywordsSelected.delete(field.path);
  refresh();
}

function applyPair(first, a, second, b) {
  if (first.path === second.path) {
    state.facetJoins.set(first.path, "all");
    state.keywordsSelected.set(first.path, { field: first, values: [...new Set([a, b])] });
  } else {
    state.keywordsSelected.set(first.path, { field: first, values: [a] });
    state.keywordsSelected.set(second.path, { field: second, values: [b] });
  }
  refresh();
}

function applyRange(field, bounds, label) {
  state.ranges.set(field.path, { field, bounds, label });
  refresh();
}

function exactFilter() {
  const details = element("details", "analytics-exact");
  details.append(element("summary", "", "Filter by exact value"));
  const form = element("form");
  const label = element("label", "wk-field", "Value");
  const input = element("input");
  const action = element("button", "wk-button", "Add filter");
  const feedback = element("p", "analytics-note");
  feedback.setAttribute("role", "status");
  input.required = true;
  input.type = "text";
  action.type = "submit";
  const selector = selectField("Keyword field", state.keywords, state.facets[0], () => { feedback.textContent = ""; });
  label.append(input);
  form.append(selector, label, action, feedback);
  details.append(form);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const field = state.byPath.get(selector.querySelector("select").value);
    let value = input.value;
    if (field.type === "boolean") {
      value = value.trim().toLowerCase();
      if (value !== "true" && value !== "false") {
        feedback.textContent = "Enter true or false for this field.";
        return;
      }
      value = value === "true";
    }
    updateTerm(field, value, false);
    input.value = "";
    feedback.textContent = "";
  });
  return details;
}

function facetSearchInput(path, list) {
  const input = element("input", "analytics-facet-search");
  input.type = "search";
  input.placeholder = "Search values";
  input.autocomplete = "off";
  input.setAttribute("aria-label", `Search values for ${path}`);
  input.value = state.facetSearch.get(path) ?? "";
  input.addEventListener("input", () => {
    const text = input.value.trim();
    if (text === (state.facetSearch.get(path) ?? "")) return;
    state.facetSearch.set(path, text);
    clearTimeout(facetSearchTimer);
    facetRun?.abort();
    list.setAttribute("aria-busy", "true");
    list.replaceChildren(element("li", "analytics-note", "Searching values…"));
    facetSearchTimer = setTimeout(refreshFacets, FACET_SEARCH_DELAY);
  });
  return input;
}

function facetJoinControl(path, index) {
  const group = element("div", "analytics-facet-join");
  group.dataset.facetJoin = path;
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", `Match selected values for ${path}`);
  group.append(element("span", "", "Match"));
  for (const [value, caption] of [["any", "Any (OR)"], ["all", "All (AND)"]]) {
    const label = element("label");
    const radio = element("input");
    radio.type = "radio";
    radio.name = `facet-join-${index}`;
    radio.value = value;
    radio.checked = facetJoin(path) === value;
    radio.addEventListener("change", () => {
      state.facetJoins.set(path, value);
      if ((state.keywordsSelected.get(path)?.values.length ?? 0) > 1) refresh();
    });
    label.append(radio, caption);
    group.append(label);
  }
  return group;
}

function renderFacetControls() {
  const container = byId("facet-list");
  container.replaceChildren();
  facetLists = state.facets.map((path, i) => {
    const group = element("section", "analytics-facet");
    const items = state.keywords.filter((field) => field.path === path || !state.facets.includes(field.path));
    const selector = selectField(`Facet ${i + 1}`, items, path, (value) => {
      state.facets[i] = value;
      renderFacetControls();
      byId("facet-list").querySelectorAll(".analytics-facet select")[i]?.focus();
      refreshFacets();
    });
    const list = element("ul");
    group.append(selector, facetJoinControl(path, i));
    if (state.byPath.get(path).type !== "ip") group.append(facetSearchInput(path, list));
    group.append(list);
    container.append(group);
    return list;
  });
  if (state.keywords.length) container.append(exactFilter());
}

function facetRows(field, list, values, local, baseline, matching, total, search) {
  const selected = state.keywordsSelected.get(field.path)?.values ?? [];
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.value : undefined;
  const rows = values.map((value, i) => ({ value, current: local[i], global: baseline[i] }));
  rows.sort((a, b) => Number(selected.includes(b.value)) - Number(selected.includes(a.value))
    || b.current - a.current || b.global - a.global || valueLabel(a.value).localeCompare(valueLabel(b.value), "en"));
  const largest = Math.max(1, ...local);
  list.removeAttribute("aria-busy");
  list.replaceChildren();
  for (const { value, current, global } of rows) {
    const localShare = matching ? current / matching : 0;
    const indexShare = total ? global / total : 0;
    const row = button("", "analytics-facet-row", () => updateTerm(field, value));
    row.title = `${valueLabel(value)} — ${count(current)} of ${count(matching)} in this facet (${share(localShare)}), ${count(global)} of ${count(total)} in the index (${share(indexShare)})`;
    row.dataset.value = String(value);
    row.setAttribute("aria-pressed", String(selected.includes(value)));
    row.toggleAttribute("data-lift", localShare > indexShare);
    row.style.setProperty("--row-share", `${localShare * 100}%`);
    row.style.setProperty("--row-height", `${1.65 + Math.sqrt(current / largest) * 0.85}rem`);
    row.append(element("span", "analytics-facet-name", valueLabel(value)), element("span", "analytics-facet-count", count(current)));
    const item = element("li");
    item.append(row);
    list.append(item);
    if (row.dataset.value === focused) row.focus({ preventScroll: true });
  }
  if (!rows.length) list.append(element("li", "analytics-note", search ? "No matching values." : "No values."));
}

async function refreshFacets() {
  clearTimeout(facetSearchTimer);
  facetRun?.abort();
  const run = new AbortController();
  facetRun = run;
  status("facet-status", "Updating facet counts…");
  const facets = state.facets.map((path) => ({
    field: state.byPath.get(path), query: currentQuery(path), search: state.facetSearch.get(path) ?? ""
  }));
  const candidateAggs = { selected: { filter: currentQuery() } };
  for (const [i, { field, query, search }] of facets.entries()) {
    const include = search && field.type !== "boolean" ? keywordContains(search) : undefined;
    const terms = termsAgg(field, search ? FACET_SEARCH_TERMS : FACET_TERMS, include);
    candidateAggs[`base${i}`] = terms;
    candidateAggs[`facet${i}`] = { filter: query, aggs: { t: terms } };
  }
  try {
    const { aggs, total } = await aggregate(state.index, "Selection and facet candidates", matchAll, candidateAggs, run.signal, true);
    const matches = aggs.selected?.doc_count ?? 0;
    byId("metric-matches").textContent = count(matches);
    byId("metric-share").textContent = share(total ? matches / total : NaN);

    const values = facets.map(({ field, search }, i) => {
      const selected = search ? [] : state.keywordsSelected.get(field.path)?.values ?? [];
      const candidates = [...new Set([
        ...selected,
        ...readTerms(field, aggs[`facet${i}`]?.t).map(({ key }) => key),
        ...readTerms(field, aggs[`base${i}`]).map(({ key }) => key)
      ])];
      return search && field.type === "boolean"
        ? candidates.filter((key) => String(key).includes(search.toLowerCase()))
        : candidates;
    });
    const exactAggs = {};
    for (const [i, { field, query }] of facets.entries()) {
      if (!values[i].length) continue;
      const filters = keyedFilters(values[i].map((value) => term(field, value)));
      exactAggs[`base${i}`] = filters;
      exactAggs[`facet${i}`] = { filter: query, aggs: { counts: filters } };
    }
    const exact = Object.keys(exactAggs).length
      ? (await aggregate(state.index, "Exact facet counts", matchAll, exactAggs, run.signal)).aggs : {};
    run.signal.throwIfAborted();
    for (const [i, { field, search }] of facets.entries()) {
      const local = exact[`facet${i}`];
      const length = values[i].length;
      facetRows(field, facetLists[i], values[i], bucketCounts(local?.counts, length), bucketCounts(exact[`base${i}`], length), local?.doc_count ?? 0, total, search);
    }
    status("facet-status", facets.length ? "" : "No keyword fields in this index.");
  } catch (error) {
    if (run.signal.aborted) return;
    for (const list of facetLists) {
      if (!list.hasAttribute("aria-busy")) continue;
      list.removeAttribute("aria-busy");
      list.replaceChildren(element("li", "analytics-note", "Search unavailable."));
    }
    status("facet-status", errorText(error), true);
  }
}

function cleanView() {
  viewRun?.abort();
  disposeChart?.();
  disposeChart = undefined;
  output.replaceChildren();
}

function viewContext() {
  return { ...state, controls, output, redraw: refreshView, toggleTerm: updateTerm, applyPair, applyRange };
}

async function refreshView() {
  cleanView();
  const run = new AbortController();
  viewRun = run;
  const query = currentQuery();
  const index = state.index;
  status("view-status", "Loading aggregates…");
  try {
    await views[state.view].load({
      ...viewContext(),
      query,
      signal: run.signal,
      request: (label, aggs, total) => aggregate(index, label, query, aggs, run.signal, total),
      mount: (dispose) => { disposeChart = dispose; }
    });
    if (!run.signal.aborted) status("view-status", "");
  } catch (error) {
    if (!run.signal.aborted) status("view-status", errorText(error), true);
  }
}

function refresh() {
  state.settings.hitsPage = 0;
  for (const group of byId("facet-list").querySelectorAll("[data-facet-join]")) {
    const join = facetJoin(group.dataset.facetJoin);
    for (const input of group.querySelectorAll("input")) input.checked = input.value === join;
  }
  resetInspector();
  renderChips();
  refreshFacets();
  refreshView();
}

function setView(name) {
  state.view = name;
  for (const tab of tabs) {
    const active = tab.dataset.view === name;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  byId("analytics-view").setAttribute("aria-labelledby", `tab-${name}`);
  if (dashboard.hidden) return;
  controls.replaceChildren();
  views[name].controls?.(viewContext());
  refreshView();
}

async function loadIndex() {
  clearTimeout(facetSearchTimer);
  mappingRun?.abort();
  facetRun?.abort();
  cleanView();
  resetInspector();
  const run = new AbortController();
  mappingRun = run;
  dashboard.hidden = true;
  state.index = PRODUCTION ? DEFAULT_INDEX : indexSelect.value;
  state.keywordsSelected.clear();
  state.ranges.clear();
  state.facetSearch.clear();
  state.facetJoins.clear();
  status("mapping-status", "Loading index mapping…");
  try {
    if (!/^https?:$/.test(window.location.protocol)) throw new Error("Open this page in the Workbench over HTTP or HTTPS.");
    const fields = await loadFields(state.index, run.signal);
    initializeFields(fields);
    byId("metric-fields").textContent = count(fields.length);
    byId("metric-matches").textContent = "—";
    byId("metric-share").textContent = "—";
    renderFacetControls();
    renderChips();
    status("mapping-status", "");
    dashboard.hidden = false;
    setView(state.view);
    refreshFacets();
  } catch (error) {
    if (!run.signal.aborted) status("mapping-status", errorText(error), true);
  }
}

document.documentElement.classList.toggle("scigma-production", PRODUCTION);
if (PRODUCTION) {
  indexSelect.closest(".index-field").remove();
} else {
  try {
    const stored = window.localStorage.getItem("ocrSearchIndex");
    if ([...indexSelect.options].some((option) => option.value === stored)) indexSelect.value = stored;
  } catch {
    // The Workbench's first index is also the default when storage is disabled.
  }
  indexSelect.addEventListener("change", loadIndex);
}
state.query = new URLSearchParams(window.location.search).get("q") ?? "";
queryInput.value = state.query;
byId("analytics-form").addEventListener("submit", (event) => {
  event.preventDefault();
  state.query = queryInput.value.trim();
  if (dashboard.hidden) loadIndex();
  else refresh();
});
byId("clear-filters").addEventListener("click", () => {
  state.query = "";
  queryInput.value = "";
  state.keywordsSelected.clear();
  state.ranges.clear();
  refresh();
});
for (const tab of tabs) {
  tab.addEventListener("click", () => setView(tab.dataset.view));
  tab.addEventListener("keydown", (event) => {
    const i = tabs.indexOf(tab);
    const positions = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
    if (!(event.key in positions)) return;
    event.preventDefault();
    const next = tabs[positions[event.key]];
    setView(next.dataset.view);
    next.focus();
  });
}
loadIndex();

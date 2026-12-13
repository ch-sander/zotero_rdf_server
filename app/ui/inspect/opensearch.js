const HOST = "/plugin/fts/proxy/search";
const KEYWORDS = new Set(["keyword", "constant_keyword", "boolean", "ip"]);
const NUMBERS = new Set(["byte", "short", "integer", "long", "unsigned_long", "half_float", "float", "double", "scaled_float"]);
const INTEGERS = new Set(["byte", "short", "integer", "long", "unsigned_long"]);
const DATES = new Set(["date", "date_nanos"]);
const SKIP = new Set(["context", "concepts.start", "concepts.end", "concepts_flat.start", "concepts_flat.end", "concepts.evidence", "concepts_flat.evidence"]);
const HIT_FIELDS = ["label", "page", "source", "viewer", "doc_id", "meta.file_label", "meta.file", "meta.library_label", "meta.library", "meta.date", "meta.year"];
const SINGLE_SEARCH_WINDOW = 10000;
const SCROLL_BATCH_SIZE = 1000;
const SCROLL_KEEP_ALIVE = "1m";
const workspace = typeof LibraryWorkspace === "undefined" ? null : LibraryWorkspace;
let recorded = [];

export const matchAll = { match_all: {} };

export function resetInspector() {
  recorded = [];
  workspace?.setCurrent([]);
}

function record(...args) {
  if (!workspace) return;
  const entry = workspace.record(...args);
  recorded = [...recorded.slice(-39), entry];
  workspace.setCurrent(recorded);
}

function errorReason(error) {
  return typeof error === "string" ? error : error?.root_cause?.[0]?.reason ?? error?.reason;
}

async function fetchJSON(path, options) {
  const response = await fetch(path, { credentials: "same-origin", ...options });
  const data = await response.json().catch(() => null);
  options.signal.throwIfAborted();
  if (!response.ok) {
    const reason = errorReason(data?.error) || response.statusText;
    const error = new Error(reason ? `OpenSearch (${response.status}): ${reason}` : `OpenSearch returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  if (!data || typeof data !== "object") throw new Error("Expected a JSON response from OpenSearch.");
  return data;
}

export async function loadFields(index, signal) {
  const path = `${HOST}/${encodeURIComponent(index)}/_mapping`;
  record("Index mapping", "GET", new URL(path, document.baseURI).href);
  const mapping = await fetchJSON(path, { method: "GET", headers: { Accept: "application/json" }, signal });
  return discoverFields(mapping);
}

async function msearch(index, label, request, signal, preference) {
  signal.throwIfAborted();
  const path = `${HOST}/_msearch`;
  const metadata = preference ? { index, preference } : { index };
  const wire = `${JSON.stringify(metadata)}\n${JSON.stringify(request)}\n`;
  record(label, `POST ${path}`, request);
  record(`${label} · NDJSON`, `POST ${path}`, () => wire);
  const data = await fetchJSON(path, {
    method: "POST",
    headers: { "Content-Type": "application/x-ndjson", Accept: "application/json" },
    body: wire,
    signal
  });
  return data.responses?.[0];
}

function checkSearch(search, operation) {
  if (search?.error) throw new Error(errorReason(search.error) ?? `OpenSearch could not run the ${operation}.`);
  if (search?.timed_out || search?._shards?.failed > 0) throw new Error("OpenSearch returned incomplete results.");
}

export async function aggregate(index, label, query, aggs, signal, trackTotal = false) {
  const request = { size: 0, _source: false, track_total_hits: trackTotal, query, aggs };
  const search = await msearch(index, label, request, signal);
  checkSearch(search, "aggregation");
  if (!search?.aggregations) throw new Error("Expected aggregation results from OpenSearch.");
  return { aggs: search.aggregations, total: search.hits?.total?.value ?? search.hits?.total ?? 0 };
}

function hitPage(search) {
  checkSearch(search, "search");
  if (!Array.isArray(search?.hits?.hits)) throw new Error("Expected search hits from OpenSearch.");
  const total = search.hits.total;
  const exact = typeof total === "number" ? total : total?.relation === "eq" ? total.value : null;
  return { hits: search.hits.hits, total: exact ?? null };
}

export async function loadHits(index, query, from, size, signal) {
  const request = { query, from, size, _source: HIT_FIELDS, track_total_hits: true };
  return hitPage(await msearch(index, "Matching documents", request, signal, "scigma-corpus-hits"));
}

function jsonOptions(method, request, signal) {
  return { method, headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(request), signal };
}

export async function exportIdHits(index, query, estimate, signal, receive) {
  if (Number.isSafeInteger(estimate) && estimate >= 0 && estimate <= SINGLE_SEARCH_WINDOW) {
    try {
      const request = { query, size: Math.max(1, estimate), _source: ["doc_id"], track_total_hits: true };
      const page = hitPage(await msearch(index, "Export matching IDs", request, signal));
      if (page.hits.length === page.total) {
        receive(page.hits, page.total);
        return page.total;
      }
    } catch (error) {
      if (!/result window/i.test(error.message)) throw error;
    }
  }

  signal.throwIfAborted();
  let scrollId;
  const scrollPath = `${HOST}/_search/scroll`;
  const path = `${HOST}/${encodeURIComponent(index)}/_search?scroll=${SCROLL_KEEP_ALIVE}`;
  const request = { query, size: SCROLL_BATCH_SIZE, sort: ["_doc"], _source: ["doc_id"], track_total_hits: true };
  record("Export matching IDs via Scroll", `POST ${path}`, request);
  try {
    let response = await fetchJSON(path, jsonOptions("POST", request, signal));
    let expected = null;
    let read = 0;
    for (;;) {
      scrollId = response._scroll_id || scrollId;
      const page = hitPage(response);
      expected ??= page.total;
      read += page.hits.length;
      if (expected !== null && read > expected) throw new Error("OpenSearch returned inconsistent ID counts.");
      receive(page.hits, expected);
      if (!page.hits.length || read === expected) break;
      if (!scrollId) throw new Error("OpenSearch did not return a cursor for the remaining IDs.");
      response = await fetchJSON(scrollPath, jsonOptions("POST", { scroll: SCROLL_KEEP_ALIVE, scroll_id: scrollId }, signal));
    }
    if (expected !== null && read !== expected) throw new Error("OpenSearch returned an incomplete ID export.");
    return read;
  } catch (error) {
    if (!signal.aborted && [403, 404, 405, 501].includes(error.status)) {
      throw new Error("The proxy needs Scroll access for an export of this size. Refine the filters to export a smaller selection.");
    }
    throw error;
  } finally {
    if (scrollId) {
      const options = jsonOptions("DELETE", { scroll_id: [scrollId] }, AbortSignal.timeout(3000));
      await fetch(scrollPath, { credentials: "same-origin", ...options }).catch(() => {});
    }
  }
}

function fieldKind(type) {
  if (KEYWORDS.has(type)) return "keyword";
  if (NUMBERS.has(type)) return "number";
  if (DATES.has(type)) return "date";
  return null;
}

export function discoverFields(mapping) {
  const paths = new Map();
  const conflicts = new Set();

  function walk(properties, prefix, nested) {
    for (const [name, field] of Object.entries(properties ?? {})) {
      const path = prefix ? `${prefix}.${name}` : name;
      if (SKIP.has(path) || path === "text" || path.startsWith("text.")) continue;
      const kind = fieldKind(field.type);
      if (field.type && field.type !== "nested" && field.type !== "object") {
        const info = { path, kind, type: field.type, nested, integer: INTEGERS.has(field.type) };
        const previous = paths.get(path);
        if (previous && (previous.type !== info.type || previous.nested.join("/") !== nested.join("/"))) {
          conflicts.add(path);
        }
        if (field.doc_values === false) conflicts.add(path);
        paths.set(path, info);
      }
      walk(field.properties, path, field.type === "nested" ? [...nested, path] : nested);
      walk(field.fields, path, nested);
    }
  }

  for (const { mappings } of Object.values(mapping)) walk(mappings?.properties, "", []);
  return [...paths.values()]
    .filter(({ path, kind }) => kind && !conflicts.has(path))
    .sort((a, b) => a.path.localeCompare(b.path, "en"));
}

export function allOf(clauses, query = matchAll) {
  if (!clauses.length) return query;
  const bool = { filter: clauses };
  if (!query.match_all) bool.must = [query];
  return { bool };
}

function nestedQuery(field, query) {
  return field.nested.reduceRight((inner, path) => ({
    nested: { path, query: inner, score_mode: "none", ignore_unmapped: true }
  }), query);
}

export function term(field, value) {
  return nestedQuery(field, { term: { [field.path]: value } });
}

export function termsFilter(field, values, join) {
  if (join === "all") return allOf(values.map((value) => term(field, value)));
  if (values.length === 1) return term(field, values[0]);
  return nestedQuery(field, { terms: { [field.path]: values } });
}

export function hasValue(field) {
  return nestedQuery(field, { exists: { field: field.path } });
}

export function rangeFilter(field, bounds) {
  return nestedQuery(field, { range: { [field.path]: bounds } });
}

export function withinField(field, agg) {
  return field.nested.reduceRight((child, path) => ({ nested: { path }, aggs: { values: child } }), agg);
}

export function fieldResult(field, result) {
  return field.nested.reduce((parent) => parent?.values, result);
}

export function keywordContains(text) {
  const pattern = Array.from(text, (character) => {
    if ('\\.?+*|{}[]()"@&~<>#'.includes(character)) return `\\${character}`;
    const variants = [...new Set([character, character.toLowerCase(), character.toUpperCase()])];
    if (variants.length > 1 && variants.every((variant) => Array.from(variant).length === 1)) {
      return `[${variants.join("")}]`;
    }
    return character;
  }).join("");
  return `.*${pattern}.*`;
}

export function termsAgg(field, size, include) {
  const agg = { terms: { field: field.path, size, shard_size: Math.max(100, size * 4) } };
  if (include) agg.terms.include = include;
  if (field.nested.length) {
    agg.terms.order = { documents: "desc" };
    agg.aggs = { documents: { reverse_nested: {} } };
  }
  return withinField(field, agg);
}

export function readTerms(field, result) {
  return (fieldResult(field, result)?.buckets ?? []).map((bucket) => {
    const key = field.type === "boolean" ? bucket.key_as_string === "true" || bucket.key === 1 || bucket.key === true : bucket.key;
    return { key, label: String(key), count: bucket.documents?.doc_count ?? bucket.doc_count };
  });
}

export function keyedFilters(clauses) {
  return { filters: { filters: Object.fromEntries(clauses.map((clause, i) => [`v${i}`, clause])) } };
}

export function bucketCounts(result, length) {
  return Array.from({ length }, (_, i) => result?.buckets?.[`v${i}`]?.doc_count ?? 0);
}

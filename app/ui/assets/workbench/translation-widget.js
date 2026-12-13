const HOST = "/plugin/fts/proxy/search";
const INDEX = "scigma-main-corpus";
const CLOUD_FIELD = "concepts.translation.keyword";
const TRANSLATION_TEXT = "concepts.translation";
const NORMALIZED_FIELD = "concepts.normalized.keyword";
const CLOUD_SIZE = 32;
const MERGE_CASE_VARIANTS = true;
const TITLE_CASE_LABELS = true;
const METADATA_FIELDS = ["meta.parent_tags", "meta.parent_creators"];
const TEXT_TYPES = new Set(["text", "match_only_text", "search_as_you_type"]);
const KEYWORD_TYPES = new Set(["keyword", "constant_keyword", "wildcard"]);

function configuredFields(mapping) {
  const mapped = new Map();
  const conflicts = new Set();

  function visit(properties, parent, nested) {
    for (const [name, definition] of Object.entries(properties ?? {})) {
      if (definition.enabled === false) continue;
      const path = parent ? `${parent}.${name}` : name;
      if (definition.type) {
        const previous = mapped.get(path);
        if (previous && (previous.type !== definition.type || previous.nested.join("\0") !== nested.join("\0"))) {
          conflicts.add(path);
        }
        mapped.set(path, {
          path, type: definition.type, nested,
          indexed: definition.index !== false && previous?.indexed !== false,
          docValues: definition.doc_values !== false && previous?.docValues !== false
        });
      }
      const ancestors = definition.type === "nested" ? [...nested, path] : nested;
      visit(definition.properties, path, ancestors);
      visit(definition.fields, path, ancestors);
    }
  }

  for (const { mappings } of Object.values(mapping)) visit(mappings?.properties, "", []);
  function keyword(path) {
    const field = mapped.get(path);
    if (field?.type !== "keyword" || !field.docValues || conflicts.has(path)) {
      throw new Error(`The index must map ${path} as a keyword with doc values.`);
    }
    return field;
  }

  const translation = keyword(CLOUD_FIELD);
  const normalized = keyword(NORMALIZED_FIELD);
  if (!translation.nested.length || translation.nested.join("\0") !== normalized.nested.join("\0")) {
    throw new Error("Translations and normalized concepts must be mapped in the same nested object.");
  }

  function searchable(path) {
    const field = mapped.get(path);
    if (field?.indexed && !conflicts.has(path) && (TEXT_TYPES.has(field.type) || KEYWORD_TYPES.has(field.type))) {
      return field;
    }
  }

  const fields = [
    searchable(TRANSLATION_TEXT) ?? searchable(CLOUD_FIELD),
    ...METADATA_FIELDS.map(searchable)
  ].filter(Boolean);
  return { translation, normalized, fields };
}

async function loadConfiguration() {
  const response = await fetch(`${HOST}/${encodeURIComponent(INDEX)}/_mapping`, {
    credentials: "same-origin", headers: { Accept: "application/json" }
  });
  if (!response.ok) throw new Error(`Could not load the index mapping (HTTP ${response.status}).`);
  return configuredFields(await response.json());
}

function oneOf(queries) {
  return queries.length === 1 ? queries[0] : { bool: { should: queries, minimum_should_match: 1 } };
}

function wordQuery(word, fields) {
  const literal = word.replace(/[\\.?+*|{}\[\]()"@&~<>]/gu, "\\$&");
  // A keyword can contain a whole name or tag. Match at the start of any word.
  const pattern = `(.*[- ,.;:/|()_'’–—])?${literal}.*`;
  return oneOf(fields.map(({ path, type, nested }) => {
    const query = TEXT_TYPES.has(type)
      ? { match_bool_prefix: { [path]: { query: word, operator: "and" } } }
      : { regexp: { [path]: { value: pattern, case_insensitive: true } } };
    return nested.reduceRight((child, path) => ({
      nested: { path, query: child, score_mode: "none", ignore_unmapped: true }
    }), query);
  }));
}

async function loadLibraries() {
  const [search, { wordCloud }] = await Promise.all([
    import("../../inspect/opensearch.js"),
    import("../../inspect/charts.js"),
    window.d3?.layout?.cloud ? null : import("../../inspect/vendor/d3.layout.cloud.js")
  ]);
  if (!window.d3?.layout?.cloud) throw new Error("The word cloud renderer could not be loaded.");
  return { search, wordCloud };
}

function translationBuckets(search, translation, normalized) {
  const wrapped = search.termsAgg(translation, CLOUD_SIZE);
  const buckets = translation.nested.reduce((level) => level.aggs.values, wrapped);
  buckets.terms.exclude = [""];
  buckets.aggs.normalized = {
    terms: {
      field: normalized.path, size: 1, shard_size: 100, exclude: [""],
      order: [{ documents: "desc" }, { _key: "asc" }]
    },
    aggs: { documents: { reverse_nested: {} } }
  };
  return wrapped;
}

async function loadRows(search, { translation, normalized, fields }, words, signal) {
  if (words.length && !fields.length) throw new Error("The index has no searchable translation, tag, or author fields.");
  const query = search.allOf(words.map((word) => wordQuery(word, fields)));
  const { aggs } = await search.aggregate(INDEX, "Translation cloud", query, {
    translations: translationBuckets(search, translation, normalized)
  }, signal);
  const buckets = search.fieldResult(translation, aggs.translations)?.buckets ?? [];
  const rows = buckets.map((bucket) => ({
    key: bucket.key, label: String(bucket.key), count: bucket.documents.doc_count,
    concept: bucket.normalized?.buckets?.[0]?.key
  })).filter((row) => row.label.trim() && row.count > 0)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "en"));
  if (!MERGE_CASE_VARIANTS) return rows;

  const byLabel = new Map();
  for (const row of rows) {
    const label = row.label.toLowerCase();
    const existing = byLabel.get(label);
    if (!existing) {
      // Rows are sorted by count, so this is the most frequent spelling.
      byLabel.set(label, { ...row, label });
    } else if (!existing.concept?.trim() && row.concept?.trim()) {
      existing.concept = row.concept;
    }
  }
  return [...byLabel.values()];
}

function titleCase(label) {
  const words = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
  return label.toLowerCase().replace(words, (word) =>
    word.replace(/^\p{L}/u, (initial) => initial.toUpperCase())
  );
}

function mount(widget, corpusQuery) {
  const form = widget.querySelector("form");
  const input = widget.querySelector("#translation-query");
  const status = widget.querySelector(".wk-translation-status");
  const cloud = widget.querySelector(".wk-translation-cloud");
  const preferenceKey = `workbench.translationWidget.open:${new URL("./", document.baseURI).pathname}`;
  let resources;
  let pending;
  let activeSearch;
  let disposeCloud;
  let frequentRows;

  function message(text, error = false) {
    status.textContent = text;
    status.toggleAttribute("data-error", error);
  }

  function registerSelection(key, rows) {
    const concept = rows.find((row) => row.key === key)?.concept?.trim();
    if (!concept) {
      message("This translation has no indexed normalized concept.", true);
      return;
    }
    const query = corpusQuery.value.trimEnd();
    const separator = query.endsWith(",") ? " " : ", ";
    corpusQuery.value = query ? `${query}${separator}${concept}` : concept;
    corpusQuery.dispatchEvent(new Event("input", { bubbles: true }));
    corpusQuery.focus();
    message("Added to full-text search.");
  }

  async function draw(words, signal) {
    try {
      resources ??= Promise.all([loadConfiguration(), loadLibraries()]).catch((error) => {
        resources = undefined;
        throw error;
      });
      const [configuration, { search, wordCloud }] = await resources;
      signal.throwIfAborted();
      search.resetInspector();
      const isDefault = !words.length;
      const rows = isDefault && frequentRows
        ? frequentRows
        : await loadRows(search, configuration, words, signal);
      signal.throwIfAborted();
      if (isDefault) frequentRows = rows;
      if (!rows.length) {
        message("No translations found.");
        return;
      }
      cloud.hidden = false;
      const displayedRows = rows.map((row) => {
        const label = TITLE_CASE_LABELS ? titleCase(row.label) : row.label;
        const concept = row.concept?.trim();
        return {
          ...row,
          label,
          tooltipLabel: concept ? `${label} (${concept})` : label
        };
      });
      disposeCloud = wordCloud(cloud, displayedRows, (key) => registerSelection(key, rows));
      const hint = "Select a translation to fill the full-text search field.";
      message(isDefault ? `Most frequent translations. ${hint}` : hint);
    } catch (error) {
      if (!signal.aborted) message(error.message, true);
    }
  }

  function reset() {
    clearTimeout(pending);
    activeSearch?.abort();
    disposeCloud?.();
    disposeCloud = undefined;
    cloud.replaceChildren();
    cloud.hidden = true;
    message("");
  }

  function schedule(delay) {
    reset();
    const words = [...new Set(input.value.trim().split(/\s+/u).map((word) => word.replace(/\*+$/u, "")).filter(Boolean))];
    if (!widget.open) return;
    const run = new AbortController();
    activeSearch = run;
    message(words.length ? "Searching…" : "Loading frequent translations…");
    pending = setTimeout(() => draw(words, run.signal), delay);
  }

  let open = true;
  try {
    open = localStorage.getItem(preferenceKey) !== "false";
  } catch {
    // The disclosure can still be opened if browser storage is unavailable.
  }
  widget.open = open;
  widget.hidden = false;
  widget.addEventListener("toggle", () => {
    if (widget.open === open) return;
    open = widget.open;
    try { localStorage.setItem(preferenceKey, String(open)); } catch { /* Use the current disclosure state. */ }
    if (open) schedule(0);
    else reset();
  });
  input.addEventListener("input", () => schedule(280));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    schedule(0);
  });
  if (open) schedule(0);
}

const widget = document.getElementById("translation-widget");
const corpusQuery = document.getElementById("corpus-query");
if (widget?.dataset.enabled === "true" && corpusQuery) mount(widget, corpusQuery);


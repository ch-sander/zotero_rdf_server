// The vocabulary comes from RDF. Following a lemma runs the regular text search.
(() => {
  const endpoint = "/sparql/query";
  const pageSize = 25;
  const panel = document.getElementById("lemma-lookup");
  const schemes = document.getElementById("lemma-scheme");
  const prefix = document.getElementById("lemma-prefix");
  const list = document.getElementById("lemma-list");
  const status = document.getElementById("lemma-status");
  const pages = document.getElementById("lemma-pages");
  const previous = document.getElementById("lemma-prev");
  const next = document.getElementById("lemma-next");
  const retry = document.getElementById("lemma-retry");
  const cache = new Map();
  let page = 0;
  let controller;
  let debounce;

  const prefixes = `PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dct: <http://purl.org/dc/terms/>`;
  const members = `?concept (skos:inScheme|skos:topConceptOf|^skos:hasTopConcept) ?scheme ;
             skos:prefLabel ?lemma .
    # FILTER(LCASE(LANG(?lemma)) = "la" && STRLEN(STR(?lemma)) > 0)`;
  const schemeQuery = `${prefixes}
SELECT ?scheme (MIN(STR(?title)) AS ?name) WHERE {
  { SELECT DISTINCT ?scheme WHERE {
    ${members}
    FILTER(isIRI(?scheme))
  } }
  OPTIONAL { ?scheme (skos:prefLabel|rdfs:label|dct:title) ?title . FILTER(isLiteral(?title)) }
} GROUP BY ?scheme`;

  function lemmaQuery(scheme, startsWith, offset) {
    // Both values are SPARQL string literals, including when a label contains quotes.
    const filter = startsWith
      ? `FILTER(STRSTARTS(LCASE(STR(?lemma)), LCASE(${JSON.stringify(startsWith)})))` : "";
    return `${prefixes}
SELECT DISTINCT ?concept ?lemma WHERE {
  BIND(IRI(${JSON.stringify(scheme)}) AS ?scheme)
  ${members}
  ${filter}
}
ORDER BY LCASE(STR(?lemma)) STR(?lemma) ?concept
LIMIT ${pageSize + 1} OFFSET ${offset}`;
  }

  async function select(query, label, signal) {
    if (cache.has(query)) return cache.get(query);
    LibraryWorkspace.record(label, "POST " + endpoint, query);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/sparql-query", Accept: "application/sparql-results+json" },
      body: query,
      signal
    });
    if (!response.ok) throw new Error(`SPARQL returned HTTP ${response.status}.`);
    const rows = (await response.json()).results?.bindings;
    if (!Array.isArray(rows)) throw new Error("Expected SPARQL result bindings.");
    signal.throwIfAborted();
    cache.set(query, rows);
    if (cache.size > 32) cache.delete(cache.keys().next().value);
    return rows;
  }

  function lemmaItem(row) {
    const label = row.lemma.value;
    const url = new URL(location.href);
    url.searchParams.delete("lucene");
    url.searchParams.set("q", label);
    const link = document.createElement("a");
    link.href = url.href;
    link.textContent = label;
    link.lang = "la";
    link.title = row.concept.value;
    const item = document.createElement("li");
    item.append(link);
    return item;
  }

  async function load(signal) {
    try {
      if (!schemes.options.length) {
        const rows = await select(schemeQuery, "Latin lemma schemes", signal);
        if (signal.aborted) return;
        const options = rows.map(({ scheme, name }) => new Option(name?.value || scheme.value, scheme.value));
        options.sort((a, b) => a.text.localeCompare(b.text) || a.value.localeCompare(b.value));
        schemes.replaceChildren(...options);
        if (!options.length) {
          status.textContent = "No concept schemes with Latin lemmas found.";
          return;
        }
        schemes.disabled = prefix.disabled = false;
      }

      const offset = page * pageSize;
      const query = lemmaQuery(schemes.value, prefix.value.trim(), offset);
      const rows = await select(query, "Latin lemmas", signal);
      if (signal.aborted) return;
      const visible = rows.slice(0, pageSize);
      list.replaceChildren(...visible.map(lemmaItem));
      status.textContent = visible.length
        ? `Lemmas ${offset + 1}–${offset + visible.length}` : "No matching Latin lemmas.";
      previous.disabled = page === 0;
      next.disabled = rows.length <= pageSize;
      pages.hidden = previous.disabled && next.disabled;
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = `Could not load Latin lemmas. ${error.message}`;
      retry.hidden = false;
    }
  }

  function refresh(delay = 0) {
    clearTimeout(debounce);
    controller?.abort();
    if (!panel.open) return;
    controller = new AbortController();
    list.replaceChildren();
    pages.hidden = retry.hidden = true;
    status.textContent = "Loading Latin lemmas…";
    const { signal } = controller;
    if (delay) debounce = setTimeout(() => load(signal), delay);
    else load(signal);
  }

  panel.addEventListener("toggle", () => refresh());
  schemes.addEventListener("change", () => { page = 0; refresh(); });
  prefix.addEventListener("input", () => { page = 0; refresh(250); });
  previous.addEventListener("click", () => { page--; refresh(); });
  next.addEventListener("click", () => { page++; refresh(); });
  retry.addEventListener("click", () => refresh());
})();

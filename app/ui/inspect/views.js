import { allOf, bucketCounts, fieldResult, hasValue, keyedFilters, matchAll, readTerms, term, termsAgg, withinField } from "./opensearch.js";
import { bars, heatmap, histogram, wordCloud } from "./charts.js";
import { hitsView } from "./hits.js";
import { button, count, dataDetails, dataTable, element, note, number, selectField, share, summary, valueLabel } from "./ui.js";

const CORRELATION_LIMIT = 8;
const COLUMN_LIMIT = 8;
const COVERAGE_PAGE = 16;
const correlationPalette = ["#ce7864", "#f4f3ea", "#469b8d"];
const frequencyPalette = ["#f0f7f5", "#b0d7cc", "#4e9b90"];
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function control(ctx, label, key, fields) {
  return selectField(label, fields, ctx.settings[key], (value) => {
    ctx.settings[key] = value;
    ctx.redraw();
  });
}

function empty(ctx, message) {
  ctx.output.append(note(message));
}

function numericMeasures(field) {
  return withinField(field, {
    filter: matchAll,
    aggs: {
      stats: { stats: { field: field.path } },
      median: { percentiles: { field: field.path, percents: [50] } }
    }
  });
}

function median(result) {
  return result?.median?.values?.["50.0"] ?? result?.median?.values?.["50"];
}

function numericInterval(min, max, integer) {
  const ideal = Math.abs(max / 20 - min / 20);
  if (!ideal) return integer ? 1 : Math.max(0.01, Math.abs(min) * 0.01);
  const scale = 10 ** Math.floor(Math.log10(ideal));
  if (!scale) return integer ? 1 : ideal;
  const step = ([1, 2, 5, 10].find((candidate) => ideal / scale <= candidate) ?? 10) * scale;
  return integer ? Math.max(1, step) : step;
}

function withParentCounts(field, agg) {
  if (field.nested.length) agg.aggs = { documents: { reverse_nested: {} } };
  return withinField(field, agg);
}

function dateEnd(start, interval) {
  const match = interval.match(/^(\d+)([smhdwMy])$/);
  if (!match) return new Date(start + 1);
  const amount = Number(match[1]);
  const unit = match[2];
  const date = new Date(start);
  if (unit === "y") date.setUTCFullYear(date.getUTCFullYear() + amount);
  else if (unit === "M") date.setUTCMonth(date.getUTCMonth() + amount);
  else date.setTime(start + amount * { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[unit]);
  return date;
}

function dateLabel(date, interval, detailed = false) {
  const iso = date.toISOString();
  if (/[smh]$/.test(interval)) return iso.slice(0, interval.endsWith("s") ? 19 : 16).replace("T", " ") + (detailed ? " UTC" : "");
  if (/y$/.test(interval) && !detailed) return String(date.getUTCFullYear());
  if (/M$/.test(interval) && !detailed) return iso.split("T")[0].replace(/-\d\d$/, "");
  return iso.split("T")[0];
}

function showBins(ctx, field, bins) {
  if (!bins.length) return empty(ctx, "No values in this selection.");
  const apply = (bin) => ctx.applyRange(field, bin.bounds, bin.label);
  ctx.mount(histogram(ctx.output, `Distribution of ${field.path}`, bins, (index) => apply(bins[index])));
  ctx.output.append(note("Select a bin to filter the other views. A document can appear in several bins when the field has multiple values."));
  ctx.output.append(dataDetails(dataTable(["Range", "Documents"], bins.map((bin) => [
    button(bin.label, "analytics-table-button", () => apply(bin)), count(bin.count)
  ]))));
}

async function distribution(ctx) {
  const field = ctx.byPath.get(ctx.settings.distribution);
  if (!field) return empty(ctx, "This index has no mapped numeric or date fields.");

  if (field.kind === "date") {
    const data = await ctx.request(`Date distribution · ${field.path}`, {
      present: { filter: hasValue(field) },
      h: withParentCounts(field, { auto_date_histogram: { field: field.path, buckets: 24 } })
    });
    const record = fieldResult(field, data.aggs.h);
    const interval = record?.interval ?? "1d";
    const bins = (record?.buckets ?? []).map((bucket) => {
      const start = new Date(bucket.key);
      const end = dateEnd(bucket.key, interval);
      return {
        tick: dateLabel(start, interval),
        label: `${dateLabel(start, interval, true)} to before ${dateLabel(end, interval, true)}`,
        count: bucket.documents?.doc_count ?? bucket.doc_count,
        bounds: { gte: start.toISOString(), lt: end.toISOString() }
      };
    });
    ctx.output.append(summary([["Documents with a date", count(data.aggs.present?.doc_count)], ["Bin interval", interval]]));
    return showBins(ctx, field, bins);
  }

  const statsData = await ctx.request(`Numeric summary · ${field.path}`, {
    present: { filter: hasValue(field) }, metrics: numericMeasures(field)
  });
  const metrics = fieldResult(field, statsData.aggs.metrics);
  const stats = metrics?.stats;
  if (!stats?.count) return empty(ctx, "No values in this selection.");
  const interval = numericInterval(stats.min, stats.max, field.integer);
  const { aggs } = await ctx.request(`Histogram · ${field.path}`, {
    h: withParentCounts(field, { histogram: { field: field.path, interval, min_doc_count: 0 } })
  });
  const bins = (fieldResult(field, aggs.h)?.buckets ?? []).map((bucket) => ({
    tick: number(bucket.key), label: `${number(bucket.key)} to < ${number(bucket.key + interval)}`,
    count: bucket.documents?.doc_count ?? bucket.doc_count,
    bounds: { gte: bucket.key, lt: bucket.key + interval }
  }));
  ctx.output.append(summary([
    ["Documents with a value", count(statsData.aggs.present?.doc_count)], ["Min", number(stats.min)],
    ["Median (approx.)", number(median(metrics))], ["Mean", number(stats.avg)], ["Max", number(stats.max)]
  ]));
  showBins(ctx, field, bins);
}

async function keywordCloud(ctx) {
  const field = ctx.byPath.get(ctx.settings.cloud);
  if (!field) return empty(ctx, "This index has no mapped keyword fields.");
  const first = await ctx.request(`Cloud candidates · ${field.path}`, { t: termsAgg(field, 55) });
  const terms = readTerms(field, first.aggs.t);
  if (!terms.length) return empty(ctx, "No keywords in this selection.");
  const exact = await ctx.request(`Cloud document counts · ${field.path}`, {
    t: keyedFilters(terms.map(({ key }) => term(field, key)))
  });
  const counts = bucketCounts(exact.aggs.t, terms.length);
  const rows = terms.map(({ key }, i) => ({ key, label: valueLabel(key), count: counts[i] }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  if (!rows.length) return empty(ctx, "No keywords in this selection.");
  const apply = (key) => ctx.toggleTerm(field, key);
  ctx.mount(wordCloud(ctx.output, rows, apply));
  ctx.output.append(note("Each label is a complete indexed value. Select one to filter the other views."));
  ctx.output.append(dataDetails(dataTable(["Keyword", "Documents"], rows.map((row) => [
    button(row.label, "analytics-table-button", () => apply(row.key)), count(row.count)
  ])), "View keyword counts"));
}

function correlationControls(ctx) {
  const fields = ctx.docNumbers;
  if (!fields.length) return;
  const group = element("fieldset", "analytics-field-checks");
  group.append(element("legend", "", "Numeric fields (select 2–8)"));
  const choices = fields.map((field) => {
    const label = element("label");
    const input = element("input");
    input.type = "checkbox";
    input.value = field.path;
    input.checked = ctx.settings.correlation.includes(field.path);
    label.append(input, field.path);
    group.append(label);
    input.addEventListener("change", () => {
      ctx.settings.correlation = choices.filter((choice) => choice.checked).map((choice) => choice.value);
      updateChoices();
      ctx.redraw();
    });
    return input;
  });
  function updateChoices() {
    const full = ctx.settings.correlation.length >= CORRELATION_LIMIT;
    for (const choice of choices) choice.disabled = full && !choice.checked;
  }
  updateChoices();
  ctx.controls.append(group);
}

async function correlations(ctx) {
  const fields = ctx.settings.correlation.map((path) => ctx.byPath.get(path));
  if (fields.length < 2) return empty(ctx, "Select at least two document-level numeric fields.");
  const aggs = {};
  for (const [i, field] of fields.entries()) {
    aggs[`d${i}`] = { filter: hasValue(field), aggs: { stats: { stats: { field: field.path } } } };
    for (let j = i + 1; j < fields.length; j++) {
      aggs[`p${i}_${j}`] = {
        filter: allOf([hasValue(field), hasValue(fields[j])]),
        aggs: { matrix: { matrix_stats: { fields: [field.path, fields[j].path], mode: "avg" } } }
      };
    }
  }
  const data = await ctx.request("Pairwise Pearson correlations", aggs);
  const labels = fields.map((field) => field.path);
  const cells = labels.flatMap((row, y) => labels.map((column, x) => {
    const diagonal = x === y;
    const result = data.aggs[diagonal ? `d${x}` : `p${Math.min(x, y)}_${Math.max(x, y)}`];
    const n = result?.matrix?.doc_count ?? result?.doc_count ?? 0;
    const statistic = result?.matrix?.fields?.find((item) => item.name === row);
    const r = diagonal ? (result?.stats?.min < result?.stats?.max ? 1 : null) : statistic?.correlation?.[column];
    const value = n > 1 && Number.isFinite(r) ? Math.min(1, Math.max(-1, r)) : null;
    const short = value === null ? "—" : value.toFixed(2);
    return { x, y, value, short, n, row, column, tooltip: `${row} × ${column}\nPearson r ${short}\n${count(n)} paired documents` };
  }));
  ctx.mount(heatmap(ctx.output, { label: "Pearson correlation heatmap", x: labels, y: labels, cells, min: -1, max: 1, palette: correlationPalette }));
  ctx.output.append(note("Each cell uses documents with both values and averages multiple values within a document. Hover for the paired count. Empty cells indicate insufficient variation or fewer than two paired documents."));
  ctx.output.append(dataDetails(dataTable(["Field", "Compared with", "Pearson r", "Paired documents"], cells.filter(({ x, y }) => x >= y).map((cell) => [
    cell.row, cell.column, cell.short, count(cell.n)
  ]))));
}

async function cooccurrence(ctx) {
  const x = ctx.byPath.get(ctx.settings.coX);
  const y = ctx.byPath.get(ctx.settings.coY);
  if (!x || !y) return empty(ctx, "Choose keyword fields for the two axes.");
  const first = await ctx.request("Co-occurrence candidates", { x: termsAgg(x, COLUMN_LIMIT), y: termsAgg(y, COLUMN_LIMIT) });
  const columns = readTerms(x, first.aggs.x);
  const rows = readTerms(y, first.aggs.y);
  if (!columns.length || !rows.length) return empty(ctx, "No keywords on one or both axes in this selection.");

  const a = columns.map(({ key }) => term(x, key));
  const b = rows.map(({ key }) => term(y, key));
  const pairs = b.flatMap((right) => a.map((left) => allOf([left, right])));
  const { aggs, total } = await ctx.request("Co-occurrence counts and marginals", {
    x: keyedFilters(a), y: keyedFilters(b), pairs: keyedFilters(pairs)
  }, true);
  const leftCounts = bucketCounts(aggs.x, a.length);
  const rightCounts = bucketCounts(aggs.y, b.length);
  const counts = bucketCounts(aggs.pairs, pairs.length);
  const liftMode = ctx.settings.coMetric === "lift";
  const cells = rows.flatMap((row, yi) => columns.map((col, xi) => {
    const n = counts[yi * a.length + xi];
    const expected = leftCounts[xi] * rightCounts[yi];
    const lift = expected > 0 ? n * total / expected : null;
    const liftLabel = lift === null ? "—" : `${lift.toFixed(2)}×`;
    return { x: xi, y: yi, n, liftLabel, value: liftMode ? lift : n,
      short: liftMode ? liftLabel : compact.format(n),
      tooltip: `${valueLabel(col.key)} × ${valueLabel(row.key)}\n${count(n)} documents with both\nLift ${liftLabel}` };
  }));
  const apply = (cell) => ctx.applyPair(x, columns[cell.x].key, y, rows[cell.y].key);
  ctx.mount(heatmap(ctx.output, {
    label: liftMode ? "Keyword co-occurrence lift heatmap" : "Keyword co-occurrence count heatmap",
    x: columns.map(({ key }) => valueLabel(key)), y: rows.map(({ key }) => valueLabel(key)), cells,
    min: 0, max: Math.max(liftMode ? 2 : 1, ...cells.map((cell) => cell.value ?? 0)), palette: frequencyPalette,
    onSelect: (index) => apply(cells[index])
  }));
  ctx.output.append(note("Lift compares the observed count to the count expected from the two individual frequencies. A value of 1× means they occur together as often as expected. Select a cell to filter by both values."));
  ctx.output.append(dataDetails(dataTable([y.path, x.path, "Documents with both", "Lift"], cells.map((cell) => [
    valueLabel(rows[cell.y].key), button(valueLabel(columns[cell.x].key), "analytics-table-button", () => apply(cell)), count(cell.n), cell.liftLabel
  ]))));
}

async function groups(ctx) {
  const category = ctx.byPath.get(ctx.settings.groupField);
  const metric = ctx.byPath.get(ctx.settings.groupMetric);
  if (!category || !metric) return empty(ctx, "Choose one keyword field and one numeric field.");
  const first = await ctx.request(`Group candidates · ${category.path}`, { t: termsAgg(category, 12) });
  const terms = readTerms(category, first.aggs.t);
  if (!terms.length) return empty(ctx, "No category values in this selection.");
  const groupAggs = Object.fromEntries(terms.map(({ key }, i) => [`g${i}`, {
    filter: term(category, key), aggs: { metric: numericMeasures(metric), present: { filter: hasValue(metric) } }
  }]));
  const { aggs } = await ctx.request(`Compare ${metric.path} by ${category.path}`, groupAggs);
  const stat = ctx.settings.groupStatistic;
  const rows = terms.map(({ key }, i) => {
    const bucket = aggs[`g${i}`];
    const values = fieldResult(metric, bucket?.metric);
    const label = valueLabel(key);
    const value = stat === "median" ? median(values) : values?.stats?.avg;
    return { key, label, value, documents: bucket?.doc_count ?? 0, present: bucket?.present?.doc_count ?? 0,
      tooltip: `${label}\n${stat === "median" ? "Median (approx.)" : "Mean"} ${number(value)}\n${count(bucket?.present?.doc_count)} documents with a value` };
  }).sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  const displayed = rows.filter((row) => Number.isFinite(row.value));
  if (!displayed.length) return empty(ctx, "No numeric values in these groups.");
  const apply = (row) => ctx.toggleTerm(category, row.key);
  ctx.mount(bars(ctx.output, `${stat} of ${metric.path} by ${category.path}`, displayed, (index) => apply(displayed[index])));
  ctx.output.append(note("Each indexed numeric value contributes to the statistic. Select a group to filter the other views."));
  ctx.output.append(dataDetails(dataTable(["Group", stat === "median" ? "Median (approx.)" : "Mean", "Documents with a value", "Documents in group"], rows.map((row) => [
    button(row.label, "analytics-table-button", () => apply(row)), number(row.value), count(row.present), count(row.documents)
  ]))));
}

function coverageControls(ctx) {
  const label = element("label", "wk-field", "Find a field");
  const input = element("input");
  input.type = "search";
  input.value = ctx.settings.coverageFilter;
  input.placeholder = "e.g. meta.";
  input.addEventListener("input", () => {
    ctx.settings.coverageFilter = input.value;
    ctx.settings.coveragePage = 0;
    ctx.redraw();
  });
  label.append(input);
  ctx.controls.append(label);
}

async function coverage(ctx) {
  const search = ctx.settings.coverageFilter.trim().toLowerCase();
  const filtered = ctx.fields.filter((field) => field.path.toLowerCase().includes(search));
  if (!filtered.length) return empty(ctx, "No mapped fields match.");
  const pages = Math.ceil(filtered.length / COVERAGE_PAGE);
  const page = Math.min(ctx.settings.coveragePage, pages - 1);
  const fields = filtered.slice(page * COVERAGE_PAGE, (page + 1) * COVERAGE_PAGE);
  const { aggs, total } = await ctx.request("Mapped field coverage", { c: keyedFilters(fields.map(hasValue)) }, true);
  const counts = bucketCounts(aggs.c, fields.length);
  ctx.output.append(dataTable(["Field", "Mapping type", "Documents with value", "Coverage"], fields.map((field, i) => [
    field.path, `${field.type}${field.nested.length ? " (nested)" : ""}`, count(counts[i]), share(total ? counts[i] / total : NaN)
  ])));
  if (pages <= 1) return;
  const pager = element("div", "analytics-pager");
  const shift = (distance) => { ctx.settings.coveragePage = page + distance; ctx.redraw(); };
  const previous = button("Previous", "wk-button", () => shift(-1));
  const next = button("Next", "wk-button", () => shift(1));
  previous.disabled = page === 0;
  next.disabled = page + 1 === pages;
  pager.append(previous, element("span", "", `Page ${page + 1} of ${pages}`), next);
  ctx.output.append(pager);
}

export const views = {
  distribution: {
    controls: (ctx) => ctx.controls.append(control(ctx, "Numeric or date field", "distribution", ctx.measured)),
    load: distribution
  },
  cloud: {
    controls: (ctx) => ctx.controls.append(control(ctx, "Keyword field", "cloud", ctx.keywords)),
    load: keywordCloud
  },
  correlation: { controls: correlationControls, load: correlations },
  cooccurrence: {
    controls: (ctx) => ctx.controls.append(
      control(ctx, "Horizontal axis", "coX", ctx.keywords),
      control(ctx, "Vertical axis", "coY", ctx.keywords),
      control(ctx, "Measure", "coMetric", [{ path: "count", label: "Document count" }, { path: "lift", label: "Lift" }])
    ),
    load: cooccurrence
  },
  groups: {
    controls: (ctx) => ctx.controls.append(
      control(ctx, "Group by", "groupField", ctx.keywords),
      control(ctx, "Numeric field", "groupMetric", ctx.numbers),
      control(ctx, "Show", "groupStatistic", [{ path: "mean", label: "Mean" }, { path: "median", label: "Median" }])
    ),
    load: groups
  },
  coverage: { controls: coverageControls, load: coverage },
  hits: { load: hitsView }
};

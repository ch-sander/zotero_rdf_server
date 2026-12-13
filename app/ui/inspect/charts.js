import { count, element, number } from "./ui.js";

const ACCENT = "#4a86e8";
const INK = "#ff9900";
const LINE = "#dbe6e4";
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function chart(host, label, option, onSelect, height) {
  const frame = element("div", "analytics-chart");
  frame.setAttribute("role", "img");
  frame.setAttribute("aria-label", label);
  if (height) frame.style.setProperty("--chart-height", height);
  host.append(frame);
  const instance = window.echarts.init(frame, null, { renderer: "canvas" });
  instance.setOption({
    animationDuration: 220,
    textStyle: { fontFamily: getComputedStyle(frame).fontFamily, color: INK },
    ...option
  });
  if (onSelect) instance.on("click", "series", ({ dataIndex }) => onSelect(dataIndex));
  const observer = new ResizeObserver(() => instance.resize());
  observer.observe(frame);
  return () => {
    observer.disconnect();
    instance.dispose();
  };
}

const axis = { axisLine: { lineStyle: { color: LINE } }, axisTick: { show: false } };
const numericAxis = {
  type: "value", axisLabel: { formatter: (value) => compact.format(value) },
  splitLine: { lineStyle: { color: LINE } }, minInterval: 0
};

export function histogram(host, label, bins, onSelect) {
  return chart(host, label, {
    grid: { top: 16, left: 48, right: 12, bottom: 56 },
    xAxis: { ...axis, type: "category", data: bins.map((bin) => bin.tick), axisLabel: { hideOverlap: true, rotate: 28 } },
    yAxis: { ...numericAxis, minInterval: 1 },
    tooltip: { renderMode: "richText", confine: true, formatter: ({ dataIndex }) => `${bins[dataIndex].label}\n${count(bins[dataIndex].count)} documents` },
    series: [{ type: "bar", data: bins.map((bin) => bin.count), barMaxWidth: 48, itemStyle: { color: ACCENT, borderRadius: [3, 3, 0, 0] } }]
  }, onSelect);
}

export function bars(host, label, rows, onSelect) {
  return chart(host, label, {
    grid: { top: 15, left: "33%", right: 22, bottom: 27 },
    xAxis: numericAxis,
    yAxis: { ...axis, type: "category", inverse: true, data: rows.map((row) => row.label), axisLabel: { width: 126, overflow: "truncate" } },
    tooltip: { renderMode: "richText", confine: true, formatter: ({ dataIndex }) => rows[dataIndex].tooltip },
    series: [{ type: "bar", data: rows.map((row) => row.value), barMaxWidth: 28, itemStyle: { color: ACCENT, borderRadius: [0, 3, 3, 0] } }]
  }, onSelect, `${Math.max(14, rows.length * 1.65 + 3.5)}rem`);
}

export function heatmap(host, { label, x, y, cells, min, max, palette, onSelect }) {
  return chart(host, label, {
    grid: { top: 16, left: "28%", right: 14, bottom: 110 },
    xAxis: { ...axis, type: "category", data: x, axisLabel: { rotate: 34, hideOverlap: true, width: 93, overflow: "truncate" } },
    yAxis: { ...axis, type: "category", data: y, inverse: true, axisLabel: { width: 105, overflow: "truncate" } },
    visualMap: { min, max, dimension: 2, orient: "horizontal", left: "center", bottom: 3, itemWidth: 10, itemHeight: 116, inRange: { color: palette }, text: [number(max), number(min)], textGap: 6, precision: 2 },
    tooltip: { renderMode: "richText", confine: true, formatter: ({ dataIndex }) => cells[dataIndex].tooltip },
    series: [{
      type: "heatmap", data: cells.map((cell) => ({
        value: [cell.x, cell.y, cell.value ?? min],
        itemStyle: cell.value === null ? { color: "#edf1f0" } : undefined
      })),
      label: { show: true, color: "#102b29", fontSize: 10, formatter: ({ dataIndex }) => cells[dataIndex].short },
      itemStyle: { borderWidth: 1, borderColor: "#fff" },
      emphasis: { itemStyle: { borderColor: INK, borderWidth: 2 } }
    }]
  }, onSelect, `${Math.max(17, y.length * 1.55 + 7)}rem`);
}

function seededRandom() {
  let seed = 42;
  return () => {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  };
}

export function wordCloud(host, rows, onSelect) {
  const frame = element("div", "analytics-chart");
  const canvas = element("canvas", "analytics-word-canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Keyword cloud sized by document count");
  frame.append(canvas);
  host.append(frame);
  const ctx = canvas.getContext("2d");
  let running = null;
  let regions = [];

  function draw() {
    running?.stop();
    regions = [];
    const width = frame.clientWidth;
    const height = frame.clientHeight;
    const w = Math.floor((width - 16) / 32) * 32;
    const h = height - 16;
    if (!ctx || w < 32 || h < 32) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const font = getComputedStyle(frame).fontFamily;
    const largest = Math.min(82, w / 5.2, h / 3.5);
    const least = rows.at(-1).count;
    const span = Math.log(rows[0].count / least);
    const entries = rows.map((row, i) => ({
      ...row, i, text: row.label.length > 32 ? `${row.label.slice(0, 31)}…` : row.label
    }));

    const layout = window.d3.layout.cloud()
      .size([w, h]).words(entries).font(font).fontWeight(660).padding(3)
      .fontSize(({ text, count }) => {
        const weight = span ? Math.log(count / least) / span : 0.3;
        const size = 12 + weight * (largest - 12);
        ctx.font = `660 ${size}px ${font}`;
        return Math.max(8, Math.floor(size * Math.min(1, (w - 8) / Math.max(1, ctx.measureText(text).width))));
      })
      .rotate(({ text }, i) => i % 10 === 5 && text.length < 10 ? 90 : 0)
      .random(seededRandom()).timeInterval(12)
      .on("end", (words, bounds) => {
        if (running !== layout || !bounds) return;
        const dx = width / 2 + (w >> 1) - (bounds[0].x + bounds[1].x) / 2;
        const dy = height / 2 + (h >> 1) - (bounds[0].y + bounds[1].y) / 2;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        for (const word of words) {
          const x = dx + word.x;
          const y = dy + word.y;
          const angle = word.rotate * Math.PI / 180;
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(angle);
          ctx.fillStyle = [INK, ACCENT, "#889fcd", "#41454a"][word.i % 4];
          ctx.font = `660 ${word.size}px ${font}`;
          const metrics = ctx.measureText(word.text);
          ctx.fillText(word.text, -metrics.width / 2, 0);
          ctx.restore();
          regions.push({ x, y, angle, metrics, word });
        }
      });
    running = layout;
    layout.start();
  }

  function hit(event) {
    return regions.find(({ x, y, angle, metrics }) => {
      const dx = event.offsetX - x;
      const dy = event.offsetY - y;
      const localX = dx * Math.cos(angle) + dy * Math.sin(angle);
      const localY = dy * Math.cos(angle) - dx * Math.sin(angle);
      return Math.abs(localX) <= metrics.width / 2
        && localY >= -metrics.actualBoundingBoxAscent && localY <= metrics.actualBoundingBoxDescent;
    });
  }

  canvas.addEventListener("pointermove", (event) => {
    const region = hit(event);
    canvas.style.cursor = region ? "pointer" : "default";
    canvas.title = region ? `${region.word.tooltipLabel ?? region.word.label} · ${count(region.word.count)} documents` : "";
  });
  canvas.addEventListener("click", (event) => {
    const region = hit(event);
    if (region) onSelect(region.word.key);
  });
  const observer = new ResizeObserver(draw);
  observer.observe(frame);
  return () => {
    running?.stop();
    observer.disconnect();
  };
}

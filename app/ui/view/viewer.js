document.addEventListener("DOMContentLoaded", () => {
  const root = document.getElementById("viewer-root");
  if (!root) return;

  const pageSelect = document.getElementById("page-select");
  if (pageSelect) {
    pageSelect.addEventListener("change", () => {
      if (pageSelect.value) {
        window.location.href = pageSelect.value;
      }
    });
  }

  const configEl = document.getElementById("viewer-config");
  let config = {};
  if (configEl) {
    try {
      config = JSON.parse(configEl.textContent || "{}");
    } catch (err) {
      console.error("Invalid viewer config JSON", err);
    }
  }

  const imageUrl = config.imageUrl || "";
  const ocrUrl = config.ocrUrl || "";
  const currentFramework = config.currentFramework || "kraken";
  const editable = !!config.editable;
  const osdConfig = config.osdConfig || {};

  const frameworkEl = document.getElementById("ocr-framework");
  const statusEl = document.getElementById("ocr-status");
  const btnEl = document.getElementById("rerun-ocr-btn");
  const textarea = document.getElementById("page-text");
  const display = document.getElementById("page-text-display");
  const taskSelect = document.getElementById("llm-task");
  const runTaskBtn = document.getElementById("run-llm-btn");
  const llmResponse = document.getElementById("llm-response");
  const copyTextBtn = document.getElementById("copy-text-btn");
  const copyLlmBtn = document.getElementById("copy-llm-btn");

  function pageText() {
    return textarea?.value ?? display?.textContent ?? "";
  }

  function updateTextActions() {
    const hasText = Boolean(pageText().trim());
    if (copyTextBtn) copyTextBtn.disabled = !hasText;
    if (runTaskBtn) runTaskBtn.disabled = !hasText || taskSelect.disabled;
  }

  textarea?.addEventListener("input", updateTextActions);
  updateTextActions();

  if (frameworkEl && currentFramework) {
    frameworkEl.value = currentFramework;
  }

  const pageInput = document.getElementById("page-input");
  const pageGoBtn = document.getElementById("page-go-btn");


  function navigate(docId, page) {
    const base = config.pageUrlBase;
    window.location.href = `${base}/${docId}:${page}`;
  }

  function goToPage() {
    if (!pageInput) return;

    const input = pageInput.value.trim();
    if (!input) return;

    const currentDocId = config.currentDocId;
    const prefix = config.docPrefix;

    if (/^\d+$/.test(input)) {
      navigate(currentDocId, input);
      return;
    }

    // 4929619:26WV4HVJ:22
    if (/^.+:.+:\d+$/.test(input)) {
      const i = input.lastIndexOf(":");
      const docId = input.slice(0, i);
      const page = input.slice(i + 1);
      navigate(docId, page);
      return;
    }

    // 26WV4HVJ:22
    const rel = input.match(/^([^:]+):(\d+)$/);
    if (rel) {
      const [, suffix, page] = rel;
      navigate(`${prefix}:${suffix}`, page);
      return;
    }

    // 4929619:26WV4HVJ
    if (input.includes(":")) {
      navigate(input, "1");
      return;
    }

    // 26WV4HVJ
    navigate(`${prefix}:${input}`, "1");
  }

  const form = document.getElementById("page-jump-form");

  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      goToPage();
    });
  }


  if (imageUrl) {
    if (!window.OpenSeadragon) {
      console.error("OpenSeadragon is not available");
    } else {
      const defaultConfig = {
        id: "osd",
        prefixUrl: "https://cdn.jsdelivr.net/npm/openseadragon@5.0.1/build/openseadragon/images/",
        tileSources: {
          type: "image",
          url: imageUrl,
        },
        showNavigator: true,
        maxZoomPixelRatio: 2,
        visibilityRatio: 1,
        constrainDuringPan: true,
      };

      const finalConfig = { ...defaultConfig, ...osdConfig };
      finalConfig.id = "osd";
      finalConfig.tileSources = {
        type: "image",
        url: imageUrl,
      };

      window.OpenSeadragon(finalConfig);
    }
  }

  async function fetchResult(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const detail = typeof error?.detail === "string" ? error.detail : `Request failed (HTTP ${response.status}).`;
      throw new Error(detail);
    }
    try {
      return await response.json();
    } catch {
      throw new Error("Server returned a non-JSON response.");
    }
  }

  async function rerunOcr() {
    if (!ocrUrl || !btnEl || !statusEl) return;

    const framework = frameworkEl ? frameworkEl.value : currentFramework;

    statusEl.textContent = "Receiving OCR...";
    btnEl.disabled = true;

    try {
      const url = `${ocrUrl}?framework=${encodeURIComponent(framework)}`;
      const data = await fetchResult(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
      });

      const newText = data.text || "";

      if (editable && textarea) {
        textarea.value = newText;
      } else if (display) {
        display.textContent = newText;
      }
      updateTextActions();
      statusEl.textContent = "OCR loaded, not saved yet!";
    } catch (err) {
      statusEl.textContent = err?.message || "OCR failed";
    } finally {
      btnEl.disabled = false;
    }
  }

  if (btnEl) {
    btnEl.addEventListener("click", rerunOcr);
  }

  runTaskBtn?.addEventListener("click", async () => {
    const option = taskSelect.selectedOptions[0];
    const status = document.getElementById("llm-status");
    const output = document.getElementById("llm-output");
    taskSelect.disabled = true;
    updateTextActions();
    status.textContent = "Running task…";
    output.hidden = true;
    llmResponse.value = "";
    copyLlmBtn.disabled = true;

    try {
      const { result } = await fetchResult(config.llmUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ framework: option.dataset.framework, task: option.value, text: pageText() }),
      });
      llmResponse.value = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      document.getElementById("llm-response-label").textContent = `LLM response · ${option.text}`;
      output.hidden = !llmResponse.value;
      copyLlmBtn.disabled = output.hidden;
      status.textContent = output.hidden ? "The task returned an empty response." : "Task complete.";
    } catch (err) {
      status.textContent = err.message || "LLM task failed.";
    } finally {
      taskSelect.disabled = false;
      updateTextActions();
    }
  });

  async function copyText(element) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(element.value ?? element.textContent);
        return;
      } catch {
        // Fall back to copying the selection.
      }
    }
    if (element.select) {
      element.focus();
      element.select();
    } else {
      window.getSelection().selectAllChildren(element);
    }
    if (!document.execCommand("copy")) {
      throw new Error("Text selected. Press Ctrl+C or ⌘C to copy.");
    }
  }

  async function pageImagePng() {
    const source = new Image();
    source.src = imageUrl;
    await source.decode();
    const canvas = document.createElement("canvas");
    canvas.width = source.naturalWidth;
    canvas.height = source.naturalHeight;
    canvas.getContext("2d").drawImage(source, 0, 0);
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob) resolve(blob);
        else reject(new Error("Could not copy the page image."));
      }, "image/png");
    });
  }

  function copyImage() {
    if (!navigator.clipboard?.write || !window.ClipboardItem) {
      throw new Error("Copying images requires clipboard support and HTTPS or localhost.");
    }
    // Keep the clipboard write in the click gesture while the full image decodes.
    return navigator.clipboard.write([new ClipboardItem({ "image/png": pageImagePng() })]);
  }

  function onCopy(button, copy) {
    button?.addEventListener("click", async () => {
      const status = document.getElementById("copy-status");
      status.textContent = "Copying…";
      try {
        await copy();
        status.textContent = "Copied.";
      } catch (err) {
        status.textContent = err.message || "Could not copy to the clipboard.";
      }
    });
  }

  onCopy(copyTextBtn, () => copyText(textarea || display));
  onCopy(copyLlmBtn, () => copyText(llmResponse));
  onCopy(document.getElementById("copy-image-btn"), copyImage);
});
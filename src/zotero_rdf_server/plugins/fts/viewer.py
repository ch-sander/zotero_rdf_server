from functools import lru_cache
from html import escape
from pathlib import Path
from typing import Any
import os
from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.routing import Mount
from zotero_rdf_server.config import STATIC_UI_PREFIX
from .helpers import plugin_logger, resolve_config_path, safe_doc_id
from zotero_rdf_server.main import app
logger = plugin_logger()

@lru_cache(maxsize=8)
def get_viewer_config(config_path: Path) -> dict[str, Any]:
    from zotero_rdf_server.utils import load_dict_like
    cfg = load_dict_like(config_path, label="Viewer Config", verbose=False)
    if not isinstance(cfg, dict):
        logger.warning("Viewer config is not a dict, using empty config")
        return {}

    viewer_cfg = cfg.get("viewer")
    if isinstance(viewer_cfg, dict):
        return viewer_cfg

    return cfg

cfg_path = resolve_config_path()
logger.debug(f"Loading config from {cfg_path}")
cfg = get_viewer_config(cfg_path)
logger.debug(f"Viewer config: {cfg}")

IMAGE_ROOT_STR = cfg.get("image_root") or ""
TEXT_ROOT_STR = cfg.get("text_root") or ""
IMAGE_EXT = str(cfg.get("image_ext") or "jpg").lstrip(".")
TEXT_EXT = str(cfg.get("text_ext") or "txt").lstrip(".")
DASHBOARD_URL = cfg.get("dashboard_url") or None
# VIEW_URLS = cfg.get("viewer_urls") or {
#               'view': app.url_path_for("view", os_doc_id="doc_id") or "/plugin/fts/view",
#               # 'edit-view': router.url_path_for("edit-view"),
#               # 'save-view': router.url_path_for("save-view"),
#               # 'ocr-view': open_router.url_path_for("ocr-view"),
#               # 'text': open_router.url_path_for("save-view"),
#               # 'image': open_router.url_path_for("save-view"),
#              } 
# BASE_URL = str(cfg.get("base_url", "/plugin/fts")).rstrip("/")
# BASE_URL = f"{ROOT_PATH}/{BASE_URL.lstrip(str(ROOT_PATH))}"
STATIC_URL = str(cfg.get("static_url", f"{(STATIC_UI_PREFIX or '').rstrip('/')}/view")).rstrip("/")
ATLAS_URL = str(cfg.get("atlas_url", "/ui/atlas")).rstrip("/")
MODE = os.getenv("FTS_MOUNT_MODE") or cfg.get("mode", "dynamic")
OSD_CONFIG = cfg.get("OpenSeadragon") or {}
OCR_FRAMEWORKS = cfg.get("ocr_frameworks") or []

STATIC_MOUNT_URL = "/viewer-static"
STATIC_VIEWER_ROOT = Path(
    cfg.get("static_viewer_root")
)

IMAGE_MOUNT_URL = "/image-files"

if not IMAGE_ROOT_STR:
    logger.warning("viewer.image_root is not configured")
if not TEXT_ROOT_STR:
    logger.warning("viewer.text_root is not configured")

image_root = Path(IMAGE_ROOT_STR) if IMAGE_ROOT_STR else Path(".")
text_root = Path(TEXT_ROOT_STR) if TEXT_ROOT_STR else Path(".")


def ensure_static_mount(
    app: Any,
    *,
    mount_path: str,
    directory: Path,
    name: str,
    html: bool = False,
) -> None:
    """Mount a directory unless its URL path is already mounted."""

    mount_path = "/" + mount_path.strip("/")

    for route in getattr(app, "routes", []):
        if getattr(route, "path", None) == mount_path:
            logger.debug("Mount already registered: %s", mount_path)
            return

    mount = Mount(
        mount_path,
        app=StaticFiles(
            directory=str(directory),
            check_dir=False,
            html=html,
        ),
        name=name,
    )
    # A UI mounted at "/" would otherwise handle requests for the viewer files.
    for index, route in enumerate(app.routes):
        if isinstance(route, Mount) and not route.path:
            app.routes.insert(index, mount)
            break
    else:
        app.routes.append(mount)

    logger.info(
        "Mounted static path %s -> %s",
        mount_path,
        directory,
    )

if STATIC_VIEWER_ROOT and MODE == "static":
    ensure_static_mount(
        app,
        mount_path=STATIC_MOUNT_URL,
        directory=STATIC_VIEWER_ROOT,
        name="static-viewer",
        html=True,
    )
    
elif MODE == "dynamic" and IMAGE_MOUNT_URL:
    ensure_static_mount(
        app,
        mount_path=IMAGE_MOUNT_URL,
        directory=image_root,
        name="image-files",
    )

for route in app.routes:
    logger.info(f"name={getattr(route, 'name', None)} path={getattr(route, 'path', None)}")

def add_viewer_url(hits: list, request: Request = None) -> list:
    for h in hits:
        _id = h.get("_id")
        src = h.get("_source")
        if _id and src:
            src['viewer'] = app.url_path_for("view", os_doc_id=_id) if not request else str(request.url_for("view", os_doc_id=_id))
    return hits

def split_doc_id_deprecated(os_doc_id: str) -> tuple[str, str]:
    """
    Input format: <doc_id>:<page>
    Only the last colon separates the page.
    """
    raw = (os_doc_id or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Missing document ID")

    if ":" not in raw:
        raise HTTPException(
            status_code=400,
            detail="Invalid document ID, expected '<doc_id>:<page>'",
        )

    doc_key_raw, page_raw = raw.rsplit(":", 1)

    doc_key = safe_doc_id(doc_key_raw)
    page_digits = "".join(ch for ch in page_raw if ch.isdigit())

    if not doc_key:
        raise HTTPException(status_code=400, detail="Invalid document key")

    if not page_digits:
        raise HTTPException(status_code=400, detail="Invalid page number")

    return doc_key, page_digits.zfill(4)

def split_doc_id(os_doc_id: str) -> tuple[str, str | None]:
    """
    Input formats:
      <doc_id>
      <doc_id>:<page>
    """
    raw = (os_doc_id or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Missing document ID")

    doc_key_raw = raw
    page_digits = None

    if ":" in raw:
        possible_doc_key, possible_page = raw.rsplit(":", 1)

        if possible_page.isdigit():
            doc_key_raw = possible_doc_key
            page_digits = possible_page.zfill(4)

    doc_key = safe_doc_id(doc_key_raw)

    if not doc_key:
        raise HTTPException(status_code=400, detail="Invalid document key")

    return doc_key, page_digits

def image_file(doc_key: str, page: str) -> Path:
    return image_root / doc_key / f"{page}.{IMAGE_EXT}"


def text_file(doc_key: str, page: str) -> Path:
    return text_root / doc_key / f"{page}.{TEXT_EXT}"


def list_pages(doc_key: str) -> list[str]:
    pages: set[str] = set()

    img_dir = image_root / doc_key
    txt_dir = text_root / doc_key

    if img_dir.is_dir():
        pattern = f"*.{IMAGE_EXT}"
        for p in img_dir.glob(pattern):
            stem = p.stem
            if stem.isdigit() and len(stem) == 4:
                pages.add(stem)

    if txt_dir.is_dir():
        pattern = f"*.{TEXT_EXT}"
        for p in txt_dir.glob(pattern):
            stem = p.stem
            if stem.isdigit() and len(stem) == 4:
                pages.add(stem)

    return sorted(pages)

def discover_doc_url(original_os_doc_id: str) -> str | None:
    if not DASHBOARD_URL:
        return None
    from urllib.parse import quote
    encoded_doc_id = quote(original_os_doc_id, safe="")
    return f"{DASHBOARD_URL}{encoded_doc_id}"

def render_page(
    os_doc_id: str,
    page: str,
    pages: list[str],
    image_url: str | None,
    text: str,
    prev_page: str | None,
    next_page: str | None,
    discover_url: str | None,
    editable: bool = False,
    save_url: str | None = None,
    page_url_base: str | None = None,
    edit_url: str | None = None,
    ocr_url: str | None = None,
    current_framework: str = "kraken",
    root_path: str = "",
    llm_url: str | None = None,
    text_placeholder: str = "[no text on this page]",
) -> str:
    import json

    safe_os_doc_id = escape(os_doc_id)
    safe_page = escape(page.lstrip("0") or "0")
    safe_text = escape(text or "")
    safe_placeholder = escape(text_placeholder)
    safe_save_url = escape(save_url or "")
    safe_page_url_base = escape((page_url_base or "").rstrip("/"))
    safe_edit_url = escape(edit_url or "")
    safe_discover_url = escape(discover_url or "")
    safe_static_url = f"{root_path.rstrip('/')}/{STATIC_URL.lstrip('/')}" if STATIC_URL and root_path else STATIC_URL

    options = []
    for p in pages:
        selected = " selected" if p == page else ""
        label = str(int(p)) if p.isdigit() else p
        options.append(
            f'<option value="{safe_page_url_base}/{safe_os_doc_id}:{escape(p)}"{selected}>{escape(label)}</option>'
        )
    options_html = "\n".join(options)

    nav_parts = []
    if prev_page:
        nav_parts.append(
            f'<a href="{safe_page_url_base}/{safe_os_doc_id}:{escape(prev_page)}">Previous</a>'
        )
    if next_page:
        nav_parts.append(
            f'<a href="{safe_page_url_base}/{safe_os_doc_id}:{escape(next_page)}">Next</a>'
        )
    if (not editable) and edit_url:
        nav_parts.append(f'<a href="{safe_edit_url}">Edit</a>')
    nav_html = "\n".join(nav_parts)

    discover_html = ""
    if discover_url:
        discover_html = (
            f'<a href="{safe_discover_url}" target="_blank" '
            f'rel="noopener noreferrer">Open in Discover</a>'
        )

    ocr_controls_html = ""
    if image_url and ocr_url:
        frameworks = OCR_FRAMEWORKS or [
            {"value": "kraken", "label": "Kraken"},
            {"value": "tesseract", "label": "Tesseract"},
            {"value": "transformer", "label": "Transformer"},
            {"value": "source", "label": "From Source"},
        ]
        framework_options = []
        for fw in frameworks:
            value = str(fw.get("value", "")).strip()
            label = str(fw.get("label", value)).strip()
            if not value:
                continue
            selected = " selected" if value == current_framework else ""
            framework_options.append(
                f'<option value="{escape(value)}"{selected}>{escape(label)}</option>'
            )
        framework_options_html = "\n".join(framework_options)

        ocr_controls_html = f"""
        <div class="ocr-tools">
          <label for="ocr-framework">OCR</label>
          <select id="ocr-framework">
            {framework_options_html}
          </select>
          <button type="button" id="rerun-ocr-btn">OCR</button>
          <span id="ocr-status" class="ocr-status"></span>
        </div>
        """

    llm_controls_html = ""
    if llm_url:
        from .analysis.llm import get_llm_tasks

        labels = {"chat": "Chat", "langextract": "LangExtract"}
        task_options_html = "\n".join(
            f'<option value="{escape(task)}" data-framework="{framework}">'
            f'{escape(task)} ({labels[framework]})</option>'
            for framework, task in get_llm_tasks()
        )
        if task_options_html:
            llm_controls_html = f"""
            <div class="ocr-tools">
              <label for="llm-task">LLM task</label>
              <select id="llm-task">{task_options_html}</select>
              <button type="button" id="run-llm-btn" disabled>Run task</button>
              <span id="llm-status" class="ocr-status" role="status"></span>
            </div>
            <div id="llm-output" hidden>
              <label for="llm-response" id="llm-response-label">LLM response</label>
              <textarea id="llm-response" rows="7" readonly></textarea>
            </div>
            """

    if editable and save_url:
        text_html = f"""
          <form method="post" action="{safe_save_url}" class="text-form">
            <textarea id="page-text" name="text" class="editor" placeholder="{safe_placeholder}">
{safe_text}</textarea>
            <div class="editor-actions">
              <button type="submit">Save</button>
            </div>
          </form>
        """
    else:
        text_html = f'<div id="page-text-display" class="text" data-placeholder="{safe_placeholder}">{safe_text}</div>'

    if image_url:
        viewer_html = '<div id="osd"></div>'
    else:
        viewer_html = '<div class="viewer-empty">No image available.</div>'

    osd_config = dict(OSD_CONFIG or {})
    osd_script_src = osd_config.pop(
        "src",
        "https://cdn.jsdelivr.net/npm/openseadragon@5.0.1/build/openseadragon/openseadragon.min.js",
    )
    parts = os_doc_id.split(":", 1)
    doc_prefix = parts[0]

    viewer_config = {
        "editable": editable,
        "imageUrl": image_url or "",
        "ocrUrl": ocr_url or "",
        "llmUrl": llm_url or "",
        "currentFramework": current_framework,
        "osdConfig": osd_config,
        "pageUrlBase": safe_page_url_base,
        "currentDocId": os_doc_id,
        "currentPage": page,
        "docPrefix": doc_prefix,
    }
    
    viewer_config_json = json.dumps(viewer_config).replace("<", "\\u003c")
    safe_osd_script_src = escape(osd_script_src)

    viewer_open_attr = " open" if image_url else ""
    title = f"{safe_os_doc_id}:{safe_page}" if safe_os_doc_id and safe_page else "Viewer"

    return f"""<!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>{title}</title>
      <link rel="stylesheet" href="{safe_static_url}/viewer.css">
      <script src="{safe_osd_script_src}"></script>
      <script id="viewer-config" type="application/json">{viewer_config_json}</script>
      <script src="{safe_static_url}/viewer.js" defer></script>
    </head>
    <body>
      <div id="viewer-root">
        <header>
          <div><strong>{title}</strong></div>
          <nav>
            <form id="page-jump-form" class="jump-to-page">
            <input
              type="text"
              id="page-input"
              placeholder="Enter page or doc ID"
              title="Enter:
          - page (e.g. 22)
          - suffix (e.g. 26WV4HVJ)
          - suffix:page (e.g. 26WV4HVJ:22)
          - full doc (e.g. 4929619:26WV4HVJ)
          - full doc:page (e.g. 4929619:26WV4HVJ:22)"
            />
            <button type="submit" id="page-go-btn">Go</button>
          </form>
            {"<label for='page-select'>Page</label>" if pages else ""}
            {"<select id='page-select'>" + options_html + "</select>" if pages else ""}
            {nav_html}
            {discover_html}
            {'<button type="button" id="copy-image-btn">Copy image</button>' if image_url else ''}
            {'<button type="button" id="copy-text-btn" disabled>Copy text</button>' if os_doc_id else ''}
            {'<button type="button" id="copy-llm-btn" disabled>Copy LLM response</button>' if llm_controls_html else ''}
            <span id="copy-status" class="ocr-status" role="status"></span>
          </nav>
        </header>

        <div class="layout">
          <details class="panel viewer-panel"{viewer_open_attr}>
            <summary>Viewer</summary>
            {viewer_html}
          </details>

          <details class="panel text-panel" open>
            <summary>Text</summary>
            <div class="text-content">
              {ocr_controls_html}
              {llm_controls_html}
              {text_html}
            </div>
          </details>
        </div>
      </div>
    </body>
    </html>
    """

from zotero_rdf_server.config import STATIC_UI_DIRECTORY

def export_atlas_folder(
    inputs,
    output_dir: str = STATIC_UI_DIRECTORY / "atlas" ,
    *,
    text: str | None = "text",
    x_column: str | None = "projection_x",
    y_column: str | None = "projection_y",
    neighbors_column: str | None = "neighbors",
    point_size: float | None = None,
    stop_words: str | None = None,    
    export_metadata: dict | None = None,
):
    try:
        import embedding_atlas
        logger.info("Imported embedding_atlas")
    except ImportError:
        from .helpers import ensure_import
        ensure_import("embedding-atlas==0.21.0", requirements=None) # Not tested TODO
        import embedding_atlas

    from embedding_atlas import __version__
    from embedding_atlas.data_source import DataSource
    from embedding_atlas.cli import find_column_name
    from embedding_atlas.options import make_embedding_atlas_props
    from embedding_atlas.utils import load_pandas_data
    from embedding_atlas.cache import sha256_hexdigest    
    import pandas as pd

    logger.info("Creating Embedding Atlas")

    def make_labels_from_clusters(
        df: pd.DataFrame,
        cluster_col: str = "cluster_id",
        x_col: str = "projection_x",
        y_col: str = "projection_y",
        terms_col: str = "cluster_label_terms",
    ) -> list[dict]:
        labels = []

        for cluster_id, group in df.groupby(cluster_col, sort=False):
            terms = group.iloc[0][terms_col]
            if not isinstance(terms, list):
                terms = [str(terms)] if terms is not None else []

            labels.append({
                "x": float(group[x_col].mean()),
                "y": float(group[y_col].mean()),
                "text": ", ".join(str(t) for t in terms if t) or f"Cluster {cluster_id}",
                "content": ", ".join(str(t) for t in terms if t) or f"Cluster {cluster_id}",
                "priority": int(len(group)),
            })

        return labels
    
    df = pd.DataFrame(inputs)
    logger.info(
        "before atlas id assignment: %r",
        df[["__row_index__", "neighbors", "meta_parent"]].head(10).to_dict(orient="records")
    )
    id_column = "__row_index__"
    if id_column not in df.columns:
        df[id_column] = range(df.shape[0])
    logger.info(
        "after atlas id assignment: %r",
        df[["__row_index__", "neighbors", "meta_parent"]].head(10).to_dict(orient="records")
    )
    stop_words_resolved = None
    if stop_words is not None:
        stop_words_df = pd.DataFrame(stop_words)
        stop_words_resolved = stop_words_df["word"].to_list()

    props = make_embedding_atlas_props(
        row_id=id_column,
        x=x_column,
        y=y_column,
        neighbors=neighbors_column,
        text=text,
        point_size=point_size,
        stop_words=["est","non","ut"],
        labels=make_labels_from_clusters(df),
    )

    metadata = {"props": props}

    identifier = sha256_hexdigest([__version__, inputs, metadata], scope="DataSource")
    
    try:
        logger.info("atlas: creating DataSource")
        dataset = DataSource(identifier, df, metadata)
    except Exception:
        logger.exception("atlas: DataSource failed")
        raise

    static = Path(embedding_atlas.__file__).resolve().parent / "static"
    dataset.export_to_folder(str(static), str(output_dir), export_metadata)

#  end
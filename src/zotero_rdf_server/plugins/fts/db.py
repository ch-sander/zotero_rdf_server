from .helpers import ensure_import, resolve_config_path, plugin_logger, safe_doc_id
ensure_import("opensearchpy")
import uuid
import json
from datetime import datetime, timezone
from typing import Dict, Iterator, Tuple, Any, Iterable, Callable, Optional
from opensearchpy import OpenSearch
from opensearchpy.helpers import streaming_bulk
from opensearchpy.exceptions import NotFoundError
from functools import lru_cache
from pathlib import Path
from collections import Counter
import logging
try:
    import fcntl
except ImportError:
    fcntl = None

logger=plugin_logger()

@lru_cache(maxsize=8)
def get_os_config(config_path: Path) -> dict[str, Any]:
    # import yaml
    from zotero_rdf_server.utils import load_dict_like
    cfg = load_dict_like(config_path,label="Open Search Config",verbose=False)
    # path = Path(config_path).expanduser().resolve()
    # with path.open("r", encoding="utf-8") as f:
    #     cfg = yaml.safe_load(f) or {}
    # cfg = load_dict_like(path, "Open Search YAML")
    return cfg.get("open-search") or cfg


@lru_cache(maxsize=1)
def get_os_client():
    cfg_path = resolve_config_path()
    oscfg = get_os_config(cfg_path)
    return make_client(oscfg)

def make_client(cfg: dict) -> OpenSearch:
    if "client" not in cfg:
        raise ValueError("Missing 'client' configuration")
    try:
        cli = OpenSearch(**cfg["client"])
        logger.info("OS client created")
        return cli
    except Exception:
        logger.exception("Failed to create OpenSearch client")
        raise

def ensure_ingest_pipeline(client: OpenSearch, *, name: str, body: dict) -> None:
    logger.debug("putting ingest_pipeline")
    client.ingest.put_pipeline(id=name, body=body)

def ensure_component_template(client: OpenSearch, *, name: str, body: dict) -> None:
    """
    PUT _component_template/<name>
    body should be the component template body (e.g. {"template": {...}, ...})
    """
    template = body.get("template")

    if not isinstance(template, dict):
        logger.warning(f"{name}: missing template object")

    if "settings" not in template:
        logger.warning(f"{name}: missing template.settings")

    if "mappings" not in template:
        logger.warning(f"{name}: missing template.mappings")
    
    # opensearchpy has indices.put_component_template in newer versions; fallback to perform_request for compatibility
    logger.debug("putting component_template")
    try:
        client.cluster.put_component_template(name=name, body=body)
    except AttributeError:
        client.transport.perform_request(
            method="PUT",
            url=f"/_component_template/{name}",
            body=body,
        )

def ensure_index_template(client: OpenSearch, *, name: str, body: dict) -> None:
    """
    PUT _index_template/<name>
    body should be the composable index template body
    """
    logger.debug("putting index_template")
    try:
        client.indices.put_index_template(name=name, body=body)
    except AttributeError:
        client.transport.perform_request(
            method="PUT",
            url=f"/_index_template/{name}",
            body=body,
        )

def ensure_aliases(client: OpenSearch, *, aliases_cfg: dict) -> None:
    actions = []

    for _, alias_def in aliases_cfg.items():
        actions.extend(alias_def.get("actions", []))

    if not actions:
        return

    try:
        client.indices.update_aliases(body={"actions": actions})
    except NotFoundError as e:
        logger.info("Skipping aliases: target index does not exist yet: %s", e)

def ensure_index_from_schema(client: OpenSearch, *, index: str, index_def: dict) -> None:
    """
    Create a concrete index with a small body (aliases/settings overrides),
    while mappings/settings/analysis come from templates matched by index name.
    """
    if client.indices.exists(index=index):
        return

    # Accept your YAML "indices.<index_name>" structure directly.
    # Only pass through fields OpenSearch accepts for index creation.
    body: dict = {}

    if "settings" in index_def:
        body["settings"] = index_def["settings"]

    if "aliases" in index_def:
        body["aliases"] = index_def["aliases"]

    if "mappings" in index_def:
        # Rarely needed with templates, but allow it
        body["mappings"] = index_def["mappings"]

    # If body ends up empty, create index with no body; template still applies.
    if body:
        client.indices.create(index=index, body=body)
    else:
        client.indices.create(index=index)
    logger.debug("ensured index from schema")

def provision_from_cfg(client: OpenSearch, cfg: dict) -> None:
    """
    Provision resources described in the YAML schema:
    - component_templates
    - ingest_pipelines
    - index_templates
    - indices (concrete indices)
    If cfg contains 'plan', follow it; otherwise do a best-effort default order.
    """

    component_templates: dict = cfg.get("component_templates", {}) or {}
    ingest_pipelines: dict = cfg.get("ingest_pipelines", {}) or {}
    index_templates: dict = cfg.get("index_templates", {}) or {}
    indices: dict = cfg.get("indices", {}) or {}
    aliases: dict = cfg.get("aliases", {}) or {}
    
    plan = cfg.get("plan")

    def put_component_templates(names: Iterable[str]) -> None:
        for name in names:
            ensure_component_template(client, name=name, body=component_templates[name])

    def put_ingest_pipelines(names: Iterable[str]) -> None:
        for name in names:
            ensure_ingest_pipeline(client, name=name, body=ingest_pipelines[name])

    def put_index_templates(names: Iterable[str]) -> None:
        for name in names:
            ensure_index_template(client, name=name, body=index_templates[name])

    def create_indices(names: Iterable[str]) -> None:
        for name in names:
            ensure_index_from_schema(client, index=name, index_def=indices[name])

    if plan:
        for step in plan:
            logger.info("starting step: %s", step)

            if "put_component_templates" in step:
                for name in step["put_component_templates"]:
                    logger.info("PUT component_template %s", name)
                    ensure_component_template(client, name=name, body=component_templates[name])
                    logger.debug("DONE component_template %s", name)

            elif "put_ingest_pipelines" in step:
                for name in step["put_ingest_pipelines"]:
                    logger.info("PUT ingest_pipeline %s", name)
                    ensure_ingest_pipeline(client, name=name, body=ingest_pipelines[name])
                    logger.debug("DONE ingest_pipeline %s", name)

            elif "put_index_templates" in step:
                for name in step["put_index_templates"]:
                    logger.info("PUT index_template %s", name)
                    ensure_index_template(client, name=name, body=index_templates[name])
                    logger.debug("DONE index_template %s", name)

            elif "create_indices" in step:
                for name in step["create_indices"]:
                    logger.info("CREATE index %s", name)
                    ensure_index_from_schema(client, index=name, index_def=indices[name])
                    logger.debug("DONE index %s", name)

            elif "put_aliases" in step:
                logger.info("PUT aliases")
                ensure_aliases(client, aliases_cfg=aliases)
                logger.debug("DONE aliases")

        return

    # Fallback: best-effort default order (safe for most cases)
    if component_templates:
        put_component_templates(component_templates.keys())
    if ingest_pipelines:
        put_ingest_pipelines(ingest_pipelines.keys())
    if index_templates:
        put_index_templates(index_templates.keys())
    if indices:
        create_indices(indices.keys())
    if aliases:
        ensure_aliases(client, aliases_cfg=aliases)

def apply_ingest_tuning(client: OpenSearch, *, index: str, refresh_interval: str, replicas: int) -> None:
    client.indices.put_settings(
        index=index,
        body={"index": {"refresh_interval": refresh_interval, "number_of_replicas": replicas}},
    )

try:
    from zotero_rdf_server.config import EXPORT_DIRECTORY
    EXPORT_DIRECTORY = Path(EXPORT_DIRECTORY)
except Exception:    
    EXPORT_DIRECTORY = Path().resolve()

def _llm_cache_key(record: dict):
    cfg = record.get("config") or {}
    source = record.get("input") or {}
    return (
        source.get("doc_id"), source["sequence"],
        str(cfg.get("framework", "ollama")).lower().strip(),
        cfg.get("task", "task"),
    )


def _read_llm_jsonl(path: Path) -> dict:
    records = {}
    if not path.exists():
        return records
    with path.open(encoding="utf-8") as stream:
        if fcntl is not None:
            fcntl.flock(stream.fileno(), fcntl.LOCK_SH)
        for line_no, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                record = json.loads(line)
                if record["response"] is None:
                    continue
                records[_llm_cache_key(record)] = record
            except (ValueError, KeyError, TypeError, AttributeError):
                logger.warning("Ignoring invalid LLM cache record %s:%s", path, line_no)
    return records


def _append_llm_jsonl(path: Path, record: dict) -> None:
    """Append revisions; the last record for an item/page/framework/task wins."""
    path.parent.mkdir(parents=True, exist_ok=True)
    line = (json.dumps(record, ensure_ascii=False, default=str) + "\n").encode("utf-8")
    with path.open("a+b") as stream:
        if fcntl is not None:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        # Recover cleanly after an interrupted final write.
        if stream.seek(0, 2):
            stream.seek(-1, 2)
            if stream.read(1) != b"\n":
                stream.write(b"\n")
        stream.write(line)


def iter_cached_llm_pages(*, doc_id: str, llm_kwargs: dict):
    """Replay all cached pages of an item, without OCR or a model import."""
    pages = {}
    item_id = safe_doc_id(doc_id)
    for task in llm_kwargs.get("tasks") or []:
        output = (task.get("file_kwargs") or {}).get("llm_out")
        if not output:
            continue
        root = (EXPORT_DIRECTORY / output).resolve()
        if Path(output).is_absolute():
            raise ValueError(f"Absolute paths are not allowed: {output}")
        root.relative_to(EXPORT_DIRECTORY.resolve())
        records = _read_llm_jsonl(root / f"{item_id}.jsonl")
        # Keep old per-page caches usable during the transition.
        for legacy_file in sorted((root / item_id).glob("*.json")):
            try:
                record = json.loads(legacy_file.read_text(encoding="utf-8"))
                records.setdefault(_llm_cache_key(record), record)
            except (ValueError, KeyError, TypeError, AttributeError):
                logger.warning("Ignoring invalid legacy LLM cache %s", legacy_file)
        framework = str(task.get("framework", "ollama")).lower().strip()
        for (item, sequence, backend, name), record in records.items():
            if item == doc_id and backend == framework and name == task.get("task", "task"):
                pages.setdefault(sequence, record["input"].get("text", ""))
    yield from sorted(pages.items())


def run_llm_tasks(
    *,
    text: str,
    doc_id: str | None,
    sequence: int,
    llm_kwargs: dict,
    cache_state: dict | None = None,
) -> dict:
    from .helpers import clean_ocr, make_json_safe
    from zotero_rdf_server.utils import load_dict_like
    import json

    cache_state = cache_state if cache_state is not None else {}

    _doc_id = safe_doc_id(doc_id)
    def _resolve_out(p: Optional[str], doc_dir:str|None = _doc_id) -> Optional[Path]:

        if not p:
            return None
        pp = Path(p)
        if pp.is_absolute():
            raise ValueError(f"Absolute paths are not allowed: {pp}")
        result_path = (EXPORT_DIRECTORY / pp / doc_dir).resolve() if doc_dir else (EXPORT_DIRECTORY / pp ).resolve()
        result_path.relative_to(EXPORT_DIRECTORY.resolve())
        logger.debug(f"Export path set: {result_path}")
        return result_path

    llm_dict = {}
    llm_tasks = llm_kwargs.get("tasks") or []

    for llm_task in llm_tasks:        
        llm_meta = dict(llm_task or {})
        llm_task_kwargs = dict(llm_task or {"task": "task"})
        llm_task_kwargs.setdefault("task", "task")
        enabled = (
            llm_task_kwargs.pop("enabled", True) is not False
            and llm_kwargs.get("enabled", True) is not False
        )
        
        llm_datatype = str(llm_task_kwargs.pop("datatype", "json")).lower().strip()
        llm_task_kwargs["config_path"] = (
            llm_task_kwargs.get("config_path") or llm_kwargs.get("config_path")
        )
        llm_mapping_key = llm_task_kwargs.pop("mapping_key", "llm")
        llm_mapping_keys = llm_task_kwargs.pop('mapping_keys', None) or [llm_mapping_key]
        llm_file_kwargs = llm_task_kwargs.pop("file_kwargs", {}) or {}
        llm_out = llm_file_kwargs.get("llm_out")
        save_llm = str(llm_file_kwargs.get("save_llm", "skip")).lower().strip()
        framework = str(llm_meta.get("framework", "ollama")).lower().strip()
        wadm_out = llm_file_kwargs.get("wadm_out")

        wadm_file = None    
        llm_file = None
        llm_response = None
        used_cache = False
        legacy_record = None
        records = {}
        key = (doc_id, sequence, framework, llm_task_kwargs["task"])

        if llm_out:
            llm_file = _resolve_out(llm_out, None) / f"{_doc_id}.jsonl"
            if llm_file not in cache_state:
                cache_state[llm_file] = _read_llm_jsonl(llm_file)
            records = cache_state[llm_file]

        should_read_cache = (
            llm_file is not None
            and (save_llm in {"skip", "active"} or not enabled)
        )

        if should_read_cache:
            try:
                record = records.get(key)
                if record is None:
                    legacy_file = _resolve_out(llm_out, _doc_id) / f"{sequence:04d}.json"
                    if legacy_file.exists():
                        candidate = json.loads(legacy_file.read_text(encoding="utf-8"))
                        if _llm_cache_key(candidate) == key:
                            record = legacy_record = candidate
                if record is not None:
                    llm_response = record.get("response")
                    used_cache = llm_response is not None
                    logger.debug("Used LLM cache for task=%s document=%s:%s", key[3], doc_id, sequence)
            except (ValueError, KeyError, TypeError, AttributeError):
                llm_response = None
                used_cache = False

        if not used_cache:
            if not enabled or not text:
                continue
            try:
                # Cache-only indexing must work without importing any model SDK.
                from .analysis.llm import llm, get_llm_config
                get_llm_config.cache_clear()
                llm_call_id = uuid.uuid4().hex[:12]
                logger.debug(
                    "LLM START id=%s doc=%s page=%s task=%s",
                    llm_call_id, doc_id, sequence, llm_task_kwargs["task"],
                )
                try:
                    llm_response = llm(clean_ocr(text), llm_task_kwargs)
                finally:
                    logger.info("LLM END id=%s", llm_call_id)
                # llm_response = llm(clean_ocr(text), llm_task_kwargs)
                logger.debug(
                    "Raw LLM response\nTask %s\nDocument %s:%s\n%s",
                    llm_task.get("task", "n/a"),
                    doc_id,
                    sequence,
                    repr(llm_response[:500] if isinstance(llm_response, str) else llm_response),
                )
            except Exception as e:
                logger.exception(
                    "LLM task failed\nTask %s\nDocument %s:%s",
                    llm_task.get("task", "n/a"),
                    doc_id,
                    sequence,
                )
                # Failed calls must not become permanent empty cache entries.
                continue
            logger.info(f"LLM Processing\nTask {str(llm_task.get('task', 'n/a')).upper()}\nDocument {doc_id}:{sequence}\nModel {llm_task_kwargs.get('model', 'n/a')}\nFramework {framework}")

        if llm_datatype == "json":
            llm_result = llm_response if isinstance(llm_response, (list, dict)) else load_dict_like(
                llm_response,
                label=f"LLM page response for {doc_id}:{sequence}",
                default=None,
                verbose=not used_cache or framework!="langextract",
            )
            if not isinstance(llm_result, (list, dict)):
                logger.error("Invalid LLM JSON for task=%s document=%s:%s", key[3], doc_id, sequence)
                continue
        else:
            llm_result = llm_response or []

        for mapping_key in llm_mapping_keys:
            llm_dict[mapping_key] = llm_result

        should_write_cache = (
            llm_file is not None
            and (
                (save_llm == "overwrite" and not used_cache)
                or (save_llm == "active" and (not used_cache or legacy_record is not None))
            )
        )

        if should_write_cache:
            llm_result_file = legacy_record or {"config": llm_meta, "response": llm_result, 'generated':datetime.now(timezone.utc).isoformat(), 'input':{'text':text, 'doc_id':doc_id,'sequence':sequence}}
            llm_safe = make_json_safe(llm_result_file)
            _append_llm_jsonl(llm_file, llm_safe)
            records[key] = llm_safe
            logger.info(f"Stored {llm_file}...")

        if framework == "langextract" and wadm_out:
            from .helpers import le_output_to_wadm            
            source_uri = f"urn:{_doc_id}:{sequence}"

            wadm_result = le_output_to_wadm(
                llm_result if isinstance(llm_result, list) else [],
                source_uri=source_uri,
                annotation_id_base=None,
                creator=framework
            )

            if wadm_out:
                wadm_file = _resolve_out(wadm_out, _doc_id) / f"{sequence:04d}.json"

            if wadm_file is not None:
                full = {
                    "config": llm_meta,
                    "response": wadm_result,
                    "generated": datetime.now(timezone.utc).isoformat(),
                    "input": {
                        "text": text,
                        "doc_id": doc_id,
                        "sequence": sequence,
                    },
                }
                wadm_file.parent.mkdir(parents=True, exist_ok=True)
                wadm_file.write_text(
                    json.dumps(full, indent=4, default=str),
                    encoding="utf-8",
                )   
                logger.info(f"Stored WADM sidecar {wadm_file}...")
    
    return llm_dict

PageCallback = Callable[[int, str, dict], None]


def page_docs(
    *,
    targets: Iterable[str],
    input: str,
    doc_id: str | None,
    label: str | None,
    pages: Iterator[Tuple[int, str]],
    meta: dict = {}, 
    vector_kwargs: dict | None = None,
    llm_kwargs: dict | None = None,
    on_page: PageCallback | None = None,
    # config_path: str | None = None,
) -> Iterator[Dict[str, Any]]:

    now = datetime.now(timezone.utc).isoformat()
    vector = isinstance(vector_kwargs, dict) and vector_kwargs.get('framework')
    use_llm = bool(isinstance(llm_kwargs, dict) and llm_kwargs.get('tasks'))
    llm_cache_state = {}

    if vector:
        from .analysis.vector import embed
        from .helpers import clean_ocr
        vector_doc = None   

    for sequence, text in pages:
        label_s = f"{label.rstrip(',.:')}: {sequence}"
        
        if vector:
            vector_doc = embed(clean_ocr(text),**vector_kwargs)

        llm_dict = {}
        if use_llm:
            llm_dict = run_llm_tasks(
                text=text,
                doc_id=doc_id,
                llm_kwargs=llm_kwargs,
                sequence=sequence,
                cache_state=llm_cache_state,
            )

        if on_page is not None:
            on_page(sequence, text, llm_dict)

        for index_name in targets:            
            source = {
                "source": input,
                "doc_id": doc_id,
                "label": label_s,
                "page": sequence,
                "text": text,
                "ingest_ts": now,
                "meta": meta,
            }
            if vector:
                source["vector"] = vector_doc

            if use_llm and llm_dict and isinstance(llm_dict,dict):
                source.update(llm_dict)

            action = {
                "_op_type": "index",
                "_index": index_name,
                "_source": source,
            }
            if doc_id is not None:
                action["_id"] = f"{doc_id}:{sequence}"
            logger.debug(f"yielded action for page={sequence} index={index_name}")
            yield action

def doc_action(
    *,
    targets: Iterable[str],
    doc_id: str | None,
    doc: Any,
) -> Iterator[Dict[str, Any]]:
    
    if isinstance(doc, list):
        for i, item in enumerate(doc):
            for index_name in targets:
                action = {
                    "_op_type": "index",
                    "_index": index_name,
                    "_source": item,
                }
                if doc_id is not None:
                    action["_id"] = f"{doc_id}:{i}"
                yield action
        return
    if isinstance(doc, dict):
        for index_name in targets:
            action = {
                "_op_type": "index",
                "_index": index_name,
                "_source": doc,
            }
            if doc_id is not None:
                action["_id"] = doc_id
            logger.debug(f"yielded action for index={index_name}")
            yield action

def ingest_streaming_bulk(
    client: OpenSearch,
    *,
    actions: Iterable[dict],
    index: str | None,
    bulk_cfg: dict,
    run_id: str | None = None
) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    run_id = run_id or uuid.uuid4().hex

    logging.getLogger("opensearchpy").setLevel(logging.ERROR)
    logging.getLogger("urllib3").setLevel(logging.ERROR)

    digest = {
        "run_id": run_id,
        "total": 0,
        "ok": 0,
        "failed": 0,
        "status_counts": Counter(),
        "errors": [],
        "doc_ids": []
    }
    # from rdflogger import LogEvent, log_event_via_trig_template
    # event = LogEvent(
    #     run_id=run_id,
    #     level="ERROR",
    #     message="OpenSearch bulk item failed",
    #     ts=now,
    #     doc_id=doc_id,
    #     page=str(page_no),
    #     target=index or "",
    # )
    try:
        bulk_kwargs = dict(
            chunk_size=int(bulk_cfg.get("chunk_size", 250)),
            max_chunk_bytes=int(bulk_cfg.get("max_chunk_bytes", 5 * 1024 * 1024)),
            max_retries=int(bulk_cfg.get("max_retries", 3)),
            initial_backoff=int(bulk_cfg.get("initial_backoff", 1)),
            max_backoff=int(bulk_cfg.get("max_backoff", 32)),
            raise_on_error=False,
            raise_on_exception=False,
        )
        logger.debug(f"bulk ingest with cfg: {bulk_kwargs}")
        # IMPORTANT: only pass a fixed index if you really want a single target
        if index is not None:
            bulk_kwargs["index"] = index
        ids = []
        for ok, item in streaming_bulk(client, actions, **bulk_kwargs):
            digest["total"] += 1
            op_key = next(iter(item.keys()))
            result = item[op_key]
            status = result.get("status")
            err = result.get("error")
            # logger.debug(f"ingest_streaming_bulk result: {result}")
            
            _id = result.get("_id", "")
            ids.append(_id)
            
            digest["bulk_kwargs"] = bulk_kwargs
            # doc_id, page = (_id.split(":", 1) + ["-1"])[:2] # TODO
            # page_no = int(page) if page.isdigit() else -1
            logger.debug(f"OS Ingesting {_id} with status {status}: {err if err else 'no errors'}")
            if status is not None:
                digest["status_counts"][str(status)] += 1
            if ok:
                digest["ok"] += 1
            else:
                digest["failed"] += 1
                logger.error(
                    "OS bulk item failed run=%s id=%s status=%s error=%r",
                    run_id, _id, status, err
                )
                if len(digest["errors"]) < 50:
                    digest["errors"].append({"_id": _id, "status": status, "error": err})

            # TODO logger in RDF
            # log_event_via_trig_template(
            #     store,
            #     template_path="log_events.trig",
            #     event=event
            # )
        digest["doc_ids"] = ids
        return digest # run_id
    except Exception as e:
        logger.exception(f"ingest_streaming_bulk failed: {e}")
        return {'run_id': run_id,'error':str(e)}


PagesFn = Callable[[str], Iterator[Tuple[int, str]]]

def index_stream(
    *,
    client,
    oscfg: dict,
    input: str | None = None,
    doc_id: str | None = None,
    label: str | None = None,
    url_to_text_pages_fn: PagesFn | None = None,
    targets: str | Iterable[str],
    source_kwargs: dict | None = None,
    meta: dict | None = None,
    doc: Any | None = None,
    vector_kwargs: dict | None = None,
    llm_kwargs: dict | None = None,
    on_page: PageCallback | None = None,
) -> dict:
    logger.debug(f"OS index_stream started for {targets}...")
    # cfg_path = resolve_config_path(config_path)
    # oscfg = get_os_config(cfg_path)
    # client = make_client(oscfg)

    # Normalize targets
    if isinstance(targets, str):
        targets_list = [targets]
    else:
        targets_list = list(targets)
    if not targets_list:
        raise ValueError("targets must not be empty")

    if doc is not None:
        # Doc mode (agnostic)
        actions = doc_action(
            targets=targets_list,
            doc_id=doc_id,
            doc=doc,
        )
    else:
        # Pages mode
        if input is None:
            raise ValueError("input is required when doc is None")
        if url_to_text_pages_fn is None:
            raise ValueError("url_to_text_pages_fn is required when doc is None")

        pages_iter = url_to_text_pages_fn(input, **(source_kwargs or {}))

        actions = page_docs(
            targets=targets_list,
            input=input,
            doc_id=doc_id,
            label=label,
            pages=pages_iter,
            meta=meta or {},
            vector_kwargs=vector_kwargs,
            llm_kwargs=llm_kwargs,
            on_page=on_page,
        )

    # IMPORTANT: index=None so per-action _index is respected
    try:
        run = ingest_streaming_bulk(
            client,
            actions=actions,
            index=None,
            bulk_cfg=oscfg.get("bulk", {}),
        )
    except Exception as e:
        logger.error(f"Ingest Error: {e}")
        run = {"run_id": None, "error": f"ingest failed: {str(e)}"}

    for t in targets_list:
        try:
            client.indices.refresh(index=t)
        except Exception:
            pass
    
    run_id = run.get("run_id") or run.get("error") or "no id/error"

    logger.info(
        "from OCOS index_stream for run %s completed for %s to %s...",
        run_id,
        doc_id,
        targets
    )
    return run

# END

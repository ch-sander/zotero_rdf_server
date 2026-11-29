from pyoxigraph import Store, Quad, NamedNode, Literal, RdfFormat, BlankNode, DefaultGraph
import os, shutil, requests, tempfile, time, gc, threading
from pathlib import Path

from .logging_config import logger
from .config import *
from .models import ZoteroLibrary
from .utils import *
from .rdf import *
from .schema import zotero_schema
from importlib.util import find_spec

store = None
_store_lock = threading.RLock()


def close_store():
    global store
    old = store
    store = None
    if old is not None:
        try:
            old.flush()
        except Exception:
            pass
        del old
    gc.collect()

def open_store_rw():
    global store
    STORE_DIRECTORY.mkdir(parents=True, exist_ok=True)
    store = Store(path=str(STORE_DIRECTORY))
    return store

def get_store(force: bool = False):
    global store

    with _store_lock:
        if store is None or force:
            initialize_store(force=force)

        return store
        
def get_graph(graph: str | NamedNode):
    s = get_store(force=False)

    if graph and isinstance(graph, str):
        graph = safeNamedNode(graph.strip().strip('<>').strip())

    graphs = [str(g) for g in s.named_graphs()]

    if graph and isinstance(graph, NamedNode) and s.contains_named_graph(graph):
        return graph, graphs

    return None, graphs

def initialize_store(force: bool = False):
    global store

    with _store_lock:

        if store is not None and not force:
            return store

        if force:
            close_store()

        old_store = store

        if STORE_MODE == "memory":
            new_store = Store()
            logger.warning(f"Store re-opened in memory. {len(new_store)} triples.")


        elif STORE_MODE == "directory_ro":
            new_store = Store.read_only(path=str(STORE_DIRECTORY))
            logger.warning(f"Store re-opened read-only. {len(new_store)} triples.")

        elif STORE_MODE == "directory_rw":
            try:
                STORE_DIRECTORY.mkdir(parents=True, exist_ok=True)
                new_store = Store(path=str(STORE_DIRECTORY))
                logger.warning(f"Store re-opened read-write. {len(new_store)} triples.")
            except Exception as e:
                logger.exception(f"Failed to load store: {e}")
                raise

        else:
            raise ValueError(f"Invalid store_mode: {STORE_MODE}")

        store = new_store

    if old_store is not None:
        del old_store
        gc.collect()

    return store

def clear_directory(directory_path):
    directory = safe_path(directory_path)
    if directory.exists():
        for item in directory.iterdir():
            try:
                if item.is_file() or item.is_symlink():
                    item.unlink()
                elif item.is_dir():
                    shutil.rmtree(item)                
            except Exception as e:
                logger.error(f"Failed to delete {item}. Reason: {e}")
        logger.warning(f"Removed Store directory!")
    else:
        logger.error(f"{directory} does not exist!")

def ensure_store(store):
    if STORE_MODE != "directory_rw":
        return

    try:
        with _store_lock:
            store.flush()
        logger.info("Store flushed to disk.")
    except Exception as e:
        logger.warning(f"Flush failed: {e}")

    try:
        with _store_lock:
            store.optimize()
        logger.info("Store optimized after bulk load.")
    except Exception as e:
        logger.warning(f"Optimize failed: {e}")

def refresh_store(force_reload:bool = False, remove_store:bool=True, lib_names:list=None):
    global store

    with _store_lock:

        if STORE_MODE == "directory_ro":
            while True:
                try:
                    close_store()
                except Exception:
                    pass
                try:
                    store = Store.read_only(path=str(STORE_DIRECTORY))
                    logger.info(f"RO store reopened. {len(store)} triples.")
                except Exception as e:
                    logger.warning(f"RO reopen failed: {e}")

                if REFRESH_INTERVAL >= 30:
                    time.sleep(REFRESH_INTERVAL)
                else:
                    break
            return
        else:
            if ZOT_ONTOLOGY_SOURCE and STATIC_ONTODOC_DIRECTORY:
                # from .rdf import generate_ontospy_doc
                generate_ontospy_doc()

        if REFRESH == False and not force_reload:
            try:
                close_store()
                store = Store(path=STORE_DIRECTORY)
                logger.info(f"Zotero data loaded (not refreshed) successfully. {len(store)} triples, graphs: {list(store.named_graphs())}")
            except Exception as e:
                logger.exception(f"Failed to load store: {e}")
                raise

        else:
            import importlib
            from . import config
            importlib.reload(config)
            logger.warning("CONFIG reloaded!")
            while True:
                try:
                    logger.info("Refreshing Zotero data...")
                    close_store()

                    if config.STORE_MODE == "memory":
                        store = Store()                    
                    else:
                        if config.STORE_DIRECTORY.exists() and remove_store:
                            clear_directory(config.STORE_DIRECTORY)
                        # else:
                        #     STORE_DIRECTORY.mkdir(parents=True,exist_ok=True)
                        try:
                            store = Store(path=config.STORE_DIRECTORY)
                        except Exception as e:
                            logger.exception(f"Failed to load store: {e}")
                            raise

                    if ZOT_SCHEMA:
                        try:
                            schema = requests.get(config.ZOT_SCHEMA).json()
                            zotero_schema(store,schema,ZOT_NS)
                            logger.info(f"Schema loaded from {config.ZOT_SCHEMA} for {ZOT_NS}")
                        except Exception as e:
                            logger.error(f"Schema could not be loaded: {e}")

                    limit_libs = lib_names and isinstance(lib_names,list)
                    if limit_libs:
                        logger.warning(f"Skipping all libraries but {lib_names}!")
                    for lib_cfg in config.ZOTERO_LIBRARIES_CONFIGS:                        
                        lib = ZoteroLibrary(lib_cfg)
                        if limit_libs and lib.name not in lib_names:
                            logger.warning(f"Skipping {lib} as in {lib_names}!")
                            continue
                        ensure_store(store)
                        logger.warning(f"load_mode '{lib.load_mode}' for '{lib.name}' — start.")
                        if lib.library_type == "excluded":
                            logger.warning(f"{lib.name} excluded")
                            continue
                        elif lib.load_mode == "rdf":
                            try:
                                logger.info(f"Fetching RDF export for '{lib.name}'")
                                rdf_data = lib.fetch_rdf_export()
                                with tempfile.NamedTemporaryFile(delete=False, suffix=".rdf") as tmp:
                                    tmp.write(rdf_data)
                                    tmp_path = Path(tmp.name)
                                try:
                                    before = len(store)
                                    store.bulk_load(
                                        path=tmp_path,
                                        format=RdfFormat.RDF_XML,
                                        base_iri=f"{lib.base_uri}/items/", # TODO why items?
                                        to_graph=safeNamedNode(lib.base_uri)
                                    )
                                    after = len(store)
                                    logger.info(f"Loaded {after - before} triples from RDF export for '{lib.name}'")
                                finally:
                                    tmp_path.unlink(missing_ok=True)
                            except Exception as e:
                                logger.error(f"Error loading RDF from API for {lib.library_id}: {e}")
                        elif lib.load_mode == "manual_import":
                            try:
                                logger.warning(f"Importing from local RDF")
                                import_rdf(lib, store)
                            except Exception as e:
                                logger.error(f"Error loading from file import for {lib.name}: {e}")
                        elif lib.load_mode == "json":
                            logger.warning(f"Importing from local Zotero JSON")
                            if lib.library_type not in ["knowledge base","mapping", "dataset", "query", "update", "citation", "index"]:
                                try:
                                    build_graph_for_library(lib, store)
                                except Exception as e:
                                    logger.error(f"Error loading JSON from API for {lib.library_id}: {e}")
                            else:
                                logger.warning(f"{lib.name} excluded, because is a {lib.library_type}")
                        else:
                            logger.warning(f"Unknown load_mode '{lib.load_mode}' for '{lib.name}' — skipping.")

                        parser_cfgs = (lib.plugin or {}).get("notes_parser") or []
                        if isinstance(parser_cfgs, dict):
                            parser_cfgs = [parser_cfgs]
                        elif not isinstance(parser_cfgs, list):
                            raise TypeError("notes_parser must be a dictionary or a list of dictionaries")

                        valid_parser_cfgs = []
                        for parser_cfg in parser_cfgs:
                            if isinstance(parser_cfg, dict):
                                valid_parser_cfgs.append(parser_cfg)
                            else:
                                logger.warning(f"Invalid notes_parser entry for {lib.name}: {parser_cfg!r}")

                        if not valid_parser_cfgs:
                            logger.info(f"No notes parsing for {lib.name}")

                        if any(cfg.get("auto") is True for cfg in valid_parser_cfgs):
                            try:
                                from .plugins.parser.parse_note import parse_all_notes

                                ensure_store(store)
                                time.sleep(2)
                                logger.info(f"Start Parser Plugin for {lib.name}")
                                parse_all_notes(lib, store, delete=False, auto_only=True)
                            except Exception:
                                logger.exception(f"Error parsing notes for {lib.name}")

                        for parser_cfg in valid_parser_cfgs:
                            if not parser_cfg.get("qlever_text_index"):
                                continue
                            try:
                                from copy import copy
                                from .plugins.parser.qlever_helpers import create_qlever_text_index

                                index_lib = copy(lib)
                                index_lib.plugin = {**(lib.plugin or {}), "notes_parser": parser_cfg}
                                create_qlever_text_index(index_lib, store)
                            except Exception:
                                logger.exception(f"Error creating QLever text index for {lib.name}")

                        run_update_queries(lib, store)
                        index_citation_sources(lib, store)

                    logger.info(f"Zotero data refreshed successfully. {len(store)} triples, graphs: {list(store.named_graphs())}")
                    ensure_store(store)

                except Exception as e:
                    logger.error(f"Error refreshing data: {e}")

                if config.REFRESH_INTERVAL >= 30:
                    logger.info(f"Next refresh in {config.REFRESH_INTERVAL} seconds")
                    time.sleep(config.REFRESH_INTERVAL)
                else:
                    logger.info("Refresh interval less than 30 seconds — exiting after initial load.")
                    break

# END

from ..helpers import ensure_import, resolve_config_path, plugin_logger
from zotero_rdf_server.utils import load_dict_like
from typing import Dict, Iterator, Tuple, Any, Iterable, Callable
from functools import lru_cache
from pathlib import Path
import json
import os
from copy import deepcopy

logger=plugin_logger()

@lru_cache(maxsize=8)
def get_llm_config(config_path: Path | str | None = None) -> dict[str, Any]:
    if isinstance(config_path, Path):
        config_path = str(config_path)
    cfg_path = resolve_config_path(config_path)
    cfg = load_dict_like(cfg_path, label="LLM Config", verbose=False)
    return cfg.get("llm") or cfg


def get_llm_tasks() -> list[tuple[str, str]]:
    """Return selectable (framework, task) pairs from the active FTS config."""
    config = get_llm_config()
    if not isinstance(config, dict):
        return []
    tasks = []
    for framework, section in (("chat", "chats"), ("langextract", "langextract")):
        presets = config.get(section)
        if isinstance(presets, dict):
            tasks.extend(
                (framework, name) for name, preset in presets.items()
                if isinstance(name, str) and isinstance(preset, dict) and preset.get("enabled", True)
            )
    return tasks
    
class LLMResponseError(Exception):
    def __init__(self, status_code: int, error: str):
        super().__init__(error)
        self.status_code = status_code
        self.error = error


def get_llm_provider(config: dict) -> str:
    provider = str((config.get("client") or {}).get("provider", "ollama")).lower()
    if provider not in {"ollama", "openai"}:
        raise ValueError(f"Unknown LLM provider: {provider}")
    return provider


def make_llm_client(config: dict):
    client_cfg = dict(config.get("client") or {})
    provider = get_llm_provider(config)
    client_cfg.pop("provider", None)
    logger.debug("LLM provider: %s", provider)

    if provider == "openai":
        ensure_import("openai==3.60.0", requirements=None)
        from openai import OpenAI

        host = client_cfg.pop("host", None)
        if host:
            client_cfg.setdefault("base_url", host)
        if client_cfg.get("api_key"):
            client_cfg["api_key"] = os.path.expandvars(client_cfg["api_key"])
        return OpenAI(**client_cfg)

    ensure_import("ollama==0.6.1", requirements=None)
    from ollama import Client

    client_cfg.setdefault("host", "http://ollama:11434")
    api_key = client_cfg.pop("api_key", None)
    if api_key:
        client_cfg["headers"] = {
            **(client_cfg.get("headers") or {}),
            "Authorization": f"Bearer {os.path.expandvars(api_key)}",
        }
    return Client(**client_cfg)


def chat(config: dict, payload: dict) -> dict:
    """Non-streaming chat; preserve the existing Ollama response shape."""
    payload = deepcopy(payload)
    if payload.get("stream", False) is not False:
        raise ValueError("This endpoint only supports stream=false.")
    payload["stream"] = False
    client = make_llm_client(config)

    if get_llm_provider(config) == "openai":
        from openai import APIConnectionError, APIStatusError

        for key, value in (payload.pop("options", None) or {}).items():
            target = {"num_predict": "max_tokens"}.get(key, key)
            if target not in {"temperature", "top_p", "max_tokens", "seed", "stop"}:
                raise ValueError(f"Unsupported OpenAI option: {key}")
            payload.setdefault(target, value)
        try:
            response = client.chat.completions.create(**payload)
        except APIConnectionError as exc:
            raise ConnectionError("LLM server is unreachable.") from exc
        except APIStatusError as exc:
            raise LLMResponseError(exc.status_code, str(exc)) from exc
        if not response.choices:
            raise LLMResponseError(502, "Model returned no choices.")
        choice = response.choices[0]
        result = {
            "model": response.model,
            "message": choice.message.model_dump(mode="json", exclude_none=True),
            "done": True,
            "done_reason": choice.finish_reason,
        }
        if response.usage:
            result["prompt_eval_count"] = response.usage.prompt_tokens
            result["eval_count"] = response.usage.completion_tokens
        return result

    from ollama import ResponseError

    try:
        response = client.chat(**payload)
    except ResponseError as exc:
        raise LLMResponseError(exc.status_code, exc.error) from exc
    return response.model_dump(mode="json", exclude_none=True)

DEFAULT_CHAT = {
    "model": "qwen2.5:7b",
    "messages": [
        {"role": "system", "content": "Definition"},
    ],
}


def build_chat_config(llmcfg: dict[str, Any] | None, task: str = "chat") -> dict[str, Any]:
    # task = llmcfg.pop('task', 'chat')
    # chats = llmcfg.get("chats") or {}

    # if task not in chats:
    #     logger.warning(f"task {task} not found")
    #     chats[task] = chats
    
    # cfg = deepcopy(chats[task])
    chats = llmcfg.get("chats") or {}

    if task not in chats:
        raise ValueError(f"Chat task not found: {task}")
    cfg = deepcopy(chats[task])


    if not isinstance(cfg, dict):
        raise ValueError("llmcfg['chat'] must be Dictionary.")

    model = cfg.get("model")
    if not isinstance(model, str) or not model.strip():
        cfg["model"] = DEFAULT_CHAT["model"]

    messages = cfg.get("messages")
    if not isinstance(messages, list):
        cfg["messages"] = deepcopy(DEFAULT_CHAT["messages"])
    else:
        cleaned_messages = []
        for msg in messages:
            if (
                isinstance(msg, dict)
                and isinstance(msg.get("role"), str)
                and isinstance(msg.get("content"), str)
            ):
                cleaned_messages.append(
                    {"role": msg["role"], "content": msg["content"]}
                )

        if not cleaned_messages:
            cleaned_messages = deepcopy(DEFAULT_CHAT["messages"])

        cfg["messages"] = cleaned_messages

    return cfg

def build_langextract_examples(examples_cfg: list[dict[str, Any]]):
    import langextract as lx

    return [
        lx.data.ExampleData(
            text=ex["text"],
            extractions=[
                lx.data.Extraction(
                    extraction_class=e["extraction_class"],
                    extraction_text=e["extraction_text"],
                    attributes=e.get("attributes", {}),
                )
                for e in ex.get("extractions", [])
            ],
        )
        for ex in examples_cfg
    ]


def _task_client_config(llm_config: dict, task_cfg: dict) -> dict:
    client_cfg = {**(llm_config.get("client") or {}), **(task_cfg.get("client") or {})}
    if task_cfg.get("provider"):
        client_cfg["provider"] = task_cfg["provider"]
    return {**llm_config, "client": client_cfg}


def run_langextract(
    user_input: str,
    llm_config: dict[str, Any],
    task: str,
    overrides: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    overrides = overrides or {}
    le_tasks = llm_config.get("langextract") or {}

    if task not in le_tasks:
        raise ValueError(f"LangExtract task not found: {task}")

    cfg = deepcopy(le_tasks[task])
    cfg.update({k: v for k, v in overrides.items() if v is not None})

    if cfg.get("enabled", True) is False:
        return []

    ensure_import("langextract==1.3.0", requirements=None)
    import langextract as lx

    effective_config = _task_client_config(llm_config, cfg)
    provider = get_llm_provider(effective_config)
    client_cfg = effective_config["client"]
    # LangExtract 1.3.0 needs temperature in provider_kwargs when using config=.
    provider_kwargs = {
        "temperature": cfg.get("temperature", 0.0),
    }
    if provider == "openai":
        ensure_import("openai==1.50.0", requirements=None)
        provider_kwargs.update({
            "max_workers": cfg.get("max_workers", 1),
            "api_key": os.path.expandvars(
                cfg.get("api_key") or client_cfg.get("api_key")
                or os.getenv("OPENAI_API_KEY", "")
            ),
            "base_url": cfg.get("model_url") or client_cfg.get("base_url")
                or client_cfg.get("host") or os.getenv("OPENAI_BASE_URL"),
            "organization": client_cfg.get("organization"),
        })
    else:
        provider_kwargs.update({
            "model_url": cfg.get("model_url") or client_cfg.get("host", "http://ollama:11434"),
            "timeout": cfg.get("timeout", client_cfg.get("timeout", 300)),
            "api_key": os.path.expandvars(cfg.get("api_key") or client_cfg.get("api_key") or "") or None,
        })

    model = cfg.get("model", "gpt-4o-mini" if provider == "openai" else "qwen2.5:7b-instruct")

    examples = build_langextract_examples(cfg.get("examples", []))

    model_config = lx.factory.ModelConfig(
        model_id=model,
        provider="OpenAILanguageModel" if provider == "openai" else "OllamaLanguageModel",
        provider_kwargs=provider_kwargs,
    )

    language_model = lx.factory.create_model(
        config=model_config,
        use_schema_constraints=False,
    )

    if provider == "openai":
        language_model._client = language_model._client.with_options(
            timeout=float(cfg.get("timeout", client_cfg.get("timeout", 300))),
            max_retries=int(
                cfg.get("max_retries", client_cfg.get("max_retries", 0))
            ),
        )
        
    result = lx.extract(
        text_or_documents=user_input,
        prompt_description=cfg["prompt_description"],
        examples=examples,
        model=language_model,
        use_schema_constraints=False,
        temperature=cfg.get("temperature", 0.0),
        max_char_buffer=cfg.get("max_char_buffer", 1200),
        extraction_passes=cfg.get("extraction_passes", 1),
        max_workers=cfg.get("max_workers", 1),
        # Debug
        # resolver_params={"suppress_parse_errors": False},
        # debug=True,
        # show_progress=False,
    )

    logger.debug(
        "LangExtract before Filter: %r",
        result.extractions,
    )

    items = []

    for e in result.extractions:
        interval = getattr(e, "char_interval", None)

        if interval is None:
            continue

        start = interval.start_pos
        end = interval.end_pos

        items.append({
            "concept": e.extraction_text,
            "normalized": (e.attributes or {}).get("normalized"),
            "translation": (e.attributes or {}).get("translation"),
            "start": start,
            "end": end,
            "evidence": user_input[start:end],
        })

    return items

def llm(user_input: str, llm_kwargs: dict | None = None) -> Any:
    llm_kwargs = dict(llm_kwargs or {})
    config_path = llm_kwargs.pop("config_path", None)
    framework = llm_kwargs.pop("framework", "ollama")
    task = llm_kwargs.pop("task", "chat")

    config = get_llm_config(config_path)

    if framework == "langextract":
        return run_langextract(user_input, config, task, llm_kwargs)

    if framework in {"ollama", "openai", "chat"}:
        if framework == "openai":
            llm_kwargs.setdefault("provider", "openai")
        return run_ollama_chat(user_input, config, task, llm_kwargs)

    raise ValueError(f"Unknown LLM framework: {framework}")

def run_ollama_chat_legacy(user_input: str, llm_kwargs: dict | None = None) -> str:
    import requests
    llm_kwargs = dict(llm_kwargs or {})
    config_path = llm_kwargs.pop('config_path')
    if not isinstance(user_input, str):
        raise TypeError("input must be string.")
    
    llm_config = get_llm_config(config_path)
    
    llmcfg = llm_kwargs | llm_config
    task = llmcfg.get('task', 'n/a')
    
    CHAT = build_chat_config(llmcfg)
    host = llmcfg.get("client", {}).get('host')
    
    user_input = user_input.strip()
    if not user_input:
        return ""
    
    payload = {
        "model": CHAT["model"],
        "messages": deepcopy(CHAT["messages"]) + [
            {"role": "user", "content": user_input}
        ],
    }

    logger.debug(json.dumps(payload, indent=4))

    try:
        r = requests.get(f"{host}/api/tags", timeout=2)
        r.raise_for_status()
        logger.debug("Ollama reachable.")
    except Exception as e:
        logger.error(f"Ollama not reachable at {host}: {e}")
    
    try:
        logger.debug(f"Using Ollama host: {host}, model: {payload.get('model', 'n/a')}, task: {task}")
        response = chat(llm_config, payload)
        content = response.get("message", {}).get("content")
        if not isinstance(content, str):
            raise ValueError("Response invalid.")
        # content_dict = load_dict_like(content.strip(),default={'response':''})
        return content.strip() # content_dict

    except Exception as e:
        logger.exception("Ollama request failed: %s", e)
        return '' # {'response': ''}
    
def run_ollama_chat(
    user_input: str,
    llm_config: dict[str, Any],
    task: str,
    overrides: dict[str, Any] | None = None,
) -> str:
    overrides = overrides or {}

    chat_cfg = build_chat_config(llm_config, task=task)
    chat_cfg.update({k: v for k, v in overrides.items() if v is not None})
    effective_config = _task_client_config(llm_config, chat_cfg)

    payload = {
        "model": chat_cfg["model"],
        "messages": deepcopy(chat_cfg["messages"]) + [
            {"role": "user", "content": user_input.strip()}
        ],
        "options": {
            "temperature": chat_cfg.get("temperature", 0.1),
            "top_p": chat_cfg.get("top_p", 0.8),
            "num_predict": chat_cfg.get("max_tokens", 500),
        },
    }

    response = chat(effective_config, payload)
    content = response.get("message", {}).get("content")

    if not isinstance(content, str):
        raise ValueError("Invalid LLM response.")

    return content.strip()

"""Server-side model provider adapters for IGRIS.

Credentials are read only from environment variables. No credential or provider
response is sent to the browser in configuration endpoints.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Iterable, Iterator
from urllib.parse import urlparse


class ProviderError(RuntimeError):
    pass


@dataclass(frozen=True)
class ProviderConfig:
    provider: str
    api_key: str
    model: str
    api_url: str


def _clean_url(value: str) -> str:
    value = value.strip()
    if not value:
        return ""
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return ""
    if parsed.username or parsed.password or parsed.fragment:
        return ""
    if parsed.scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1"):
        return ""
    return value


def provider_config() -> ProviderConfig:
    provider = os.environ.get("IGRIS_AI_PROVIDER", "").strip().lower()
    api_key = os.environ.get("IGRIS_AI_API_KEY", "").strip()
    model = os.environ.get("IGRIS_AI_MODEL", "").strip()
    api_url = os.environ.get("IGRIS_AI_API_URL", "").strip()

    if not provider and os.environ.get("IGRIS_N8N_CHAT_URL") and os.environ.get("IGRIS_N8N_API_KEY"):
        provider = "n8n"
    if provider in ("openai", "openai-compatible", "openai_compatible"):
        provider = "openai"
        api_url = api_url or "https://api.openai.com/v1/chat/completions"
        model = model or "gpt-4o-mini"
    elif provider in ("gemini", "google"):
        provider = "gemini"
        model = model or "gemini-2.0-flash"
    elif provider == "n8n":
        api_url = api_url or os.environ.get("IGRIS_N8N_CHAT_URL", "")
        api_key = api_key or os.environ.get("IGRIS_N8N_API_KEY", "")
    elif provider:
        provider = "unknown"

    return ProviderConfig(provider=provider, api_key=api_key, model=model, api_url=_clean_url(api_url))


def provider_status() -> dict:
    config = provider_config()
    if not config.provider:
        return {"configured": False, "provider": None,
                "message": "Set IGRIS_AI_PROVIDER and IGRIS_AI_API_KEY, or configure the n8n provider."}
    if config.provider == "unknown":
        return {"configured": False, "provider": config.provider,
                "message": "The configured IGRIS_AI_PROVIDER is not supported."}
    if not config.api_key:
        return {"configured": False, "provider": config.provider,
                "message": "The AI provider API key is not configured."}
    if not config.api_url and config.provider == "gemini":
        return {"configured": True, "provider": config.provider, "model": config.model,
                "streaming": True}
    if not config.api_url:
        return {"configured": False, "provider": config.provider,
                "message": "The AI provider API URL is not configured."}
    return {"configured": True, "provider": config.provider, "model": config.model,
            "streaming": config.provider != "n8n"}


def _messages(system: str, history: list[dict], message: str) -> list[dict]:
    result = [{"role": "system", "content": system}]
    for item in history[-40:]:
        role = "assistant" if item["role"] == "assistant" else "user"
        result.append({"role": role, "content": item["content"]})
    result.append({"role": "user", "content": message})
    return result


def _open_error(response_error: BaseException) -> ProviderError:
    if isinstance(response_error, urllib.error.HTTPError):
        detail = "The model provider returned HTTP %s." % response_error.code
    elif isinstance(response_error, TimeoutError):
        detail = "The model provider timed out."
    elif isinstance(response_error, urllib.error.URLError):
        detail = "The model provider could not be reached."
    else:
        detail = "The model provider request failed."
    return ProviderError(detail)


def stream_openai(config: ProviderConfig, system: str, history: list[dict],
                  message: str, timeout: int = 90) -> tuple[Iterator[str], bool]:
    payload = {
        "model": config.model,
        "messages": _messages(system, history, message),
        "stream": True,
        "temperature": 0.4,
    }
    request = urllib.request.Request(
        config.api_url,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + config.api_key,
                 "Accept": "text/event-stream"},
        method="POST",
    )
    try:
        response = urllib.request.urlopen(request, timeout=timeout)
        status = getattr(response, "status", 200)
        if status >= 400:
            raise ProviderError("The model provider returned HTTP %s." % status)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise _open_error(exc)

    def chunks() -> Iterator[str]:
        try:
            for raw in response:
                if not raw:
                    continue
                for line in raw.decode("utf-8", errors="replace").splitlines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        return
                    try:
                        event = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    choices = event.get("choices") if isinstance(event, dict) else None
                    if not choices:
                        continue
                    delta = choices[0].get("delta", {})
                    text = delta.get("content")
                    if text:
                        yield text
        except (OSError, urllib.error.URLError, TimeoutError) as exc:
            raise _open_error(exc)
        finally:
            response.close()

    return chunks(), True


def stream_gemini(config: ProviderConfig, system: str, history: list[dict],
                  message: str, timeout: int = 90) -> tuple[Iterator[str], bool]:
    base_url = config.api_url or (
        "https://generativelanguage.googleapis.com/v1beta/models/"
        + config.model + ":streamGenerateContent?alt=sse"
    )
    contents = []
    for item in history[-40:]:
        contents.append({"role": "model" if item["role"] == "assistant" else "user",
                         "parts": [{"text": item["content"]}]})
    contents.append({"role": "user", "parts": [{"text": message}]})
    payload = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": contents,
        "generationConfig": {"temperature": 0.4},
    }
    request = urllib.request.Request(
        base_url,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "x-goog-api-key": config.api_key,
                 "Accept": "text/event-stream"},
        method="POST",
    )
    try:
        response = urllib.request.urlopen(request, timeout=timeout)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise _open_error(exc)

    def chunks() -> Iterator[str]:
        try:
            for raw in response:
                for line in raw.decode("utf-8", errors="replace").splitlines():
                    if not line.startswith("data:"):
                        continue
                    try:
                        event = json.loads(line[5:].strip())
                    except json.JSONDecodeError:
                        continue
                    candidates = event.get("candidates", []) if isinstance(event, dict) else []
                    if not candidates:
                        continue
                    parts = candidates[0].get("content", {}).get("parts", [])
                    for part in parts:
                        text = part.get("text")
                        if text:
                            yield text
        except (OSError, urllib.error.URLError, TimeoutError) as exc:
            raise _open_error(exc)
        finally:
            response.close()

    return chunks(), True


def stream_n8n(config: ProviderConfig, system: str, history: list[dict],
               message: str, timeout: int = 90,
               account_id: str = "") -> tuple[Iterator[str], bool]:
    payload = {"message": message, "system": system,
               "account_id": account_id, "session_id": account_id,
               "history": [{"role": item["role"], "content": item["content"]}
                           for item in history[-40:]]}
    request = urllib.request.Request(
        config.api_url,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "X-IGRIS-KEY": config.api_key},
        method="POST",
    )
    try:
        response = urllib.request.urlopen(request, timeout=timeout)
        data = json.loads(response.read(1_048_577))
        response.close()
        if not isinstance(data, dict) or data.get("ok") is not True:
            raise ProviderError("The n8n provider returned an invalid response.")
        reply = data.get("reply")
        if not isinstance(reply, str):
            raise ProviderError("The n8n provider did not return text.")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError, json.JSONDecodeError) as exc:
        if isinstance(exc, ProviderError):
            raise
        raise _open_error(exc)

    def chunks() -> Iterator[str]:
        if reply:
            yield reply

    return chunks(), False


def stream_provider(config: ProviderConfig, system: str, history: list[dict],
                    message: str, timeout: int = 90,
                    account_id: str = "") -> tuple[Iterator[str], bool]:
    if config.provider == "openai":
        return stream_openai(config, system, history, message, timeout)
    if config.provider == "gemini":
        return stream_gemini(config, system, history, message, timeout)
    if config.provider == "n8n":
        return stream_n8n(config, system, history, message, timeout, account_id)
    raise ProviderError("The AI provider is not configured.")

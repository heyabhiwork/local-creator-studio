"""Provider registry for Local Creator Studio generation jobs.

Hosted model adapters can implement this interface and register themselves without
changing the job endpoints. The built-in provider renders from browser canvas and
never requires an API key or sends prompt/image data off this machine.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


class GenerationProvider(Protocol):
    provider_id: str
    display_name: str
    requires_api_key: bool

    def supports(self, mode: str) -> bool: ...


@dataclass(frozen=True)
class LocalBrowserProvider:
    provider_id: str = "local"
    display_name: str = "Local motion renderer"
    requires_api_key: bool = False

    def supports(self, mode: str) -> bool:
        return mode in {"text", "image"}


PROVIDERS: dict[str, GenerationProvider] = {"local": LocalBrowserProvider()}


def get_provider(provider_id: object = "local") -> GenerationProvider:
    if not isinstance(provider_id, str) or provider_id not in PROVIDERS:
        raise ValueError("The selected video provider is not available.")
    return PROVIDERS[provider_id]

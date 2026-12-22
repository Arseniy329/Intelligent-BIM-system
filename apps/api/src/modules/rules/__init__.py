"""Каталог правил.

`router` надаємо ліниво (PEP 562): імпорт підмодулів без FastAPI (напр.
`import_service`, `load_catalog` у bootstrap/CI) не має тягнути fastapi через
пакетний __init__.
"""

from typing import TYPE_CHECKING

__all__ = ["router"]

if TYPE_CHECKING:
    from src.modules.rules.router import router


def __getattr__(name: str):
    if name == "router":
        from src.modules.rules.router import router

        return router
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AnyUrl
from supabase import Client

from src.contracts.generated import (
    Device,
    Drawing,
    DrawingResult,
    DrawingStatus,
    DrawingUnits,
    Point,
    Room,
    Type,
)
from src.core.auth import CurrentUser, get_current_user
from src.core.config import get_settings
from src.core.exceptions import (
    BIMException,
    CADParsingError,
    LayerNotFoundError,
    NoValidContoursError,
)
from src.infrastructure.storage import cleanup_file, download_dxf_to_tmp
from src.infrastructure.supabase import get_supabase_client
from src.modules.cad.exits import find_door_points, find_exit_points
from src.modules.cad.parser import parse_dxf_rooms_with_scale, read_dxf_document
from src.modules.cad.writer import MCP_LAYER_NAME, SOUNDER_LAYER_NAME
from src.modules.drawings.access import all_rows
from src.modules.drawings.schemas import (
    MAX_UPLOAD_FILE_SIZE_BYTES,
    CompleteDrawingUploadRequest,
    CompleteDrawingUploadResponse,
    CreateDrawingRequest,
    CreateDrawingResponse,
    DrawingDetailResponse,
    DrawingListItem,
    DrawingRecord,
    DrawingResultWithReport,
)
from src.modules.drawings.service import (
    generate_and_upload_result_dxf,
    get_unit_scale_m,
    is_missing_schema_error,
    list_drawings_for_user,
    stored_unit_scale_m,
)
from src.modules.findings.service import evaluate_and_persist_findings
from src.modules.placement.manual_call_points import (
    describe_call_point_outcome,
    exits_from_rows,
    passage_room_pair,
    passages_from_rows,
    place_manual_call_points,
    room_id_near_exit,
    rooms_from_rows,
)
from src.modules.placement.service import (
    NEEDS_REVIEW,
    PLACED,
    RuleRecord,
    build_placement_targets,
    describe_outcome,
    detector_device_type_for_room,
    is_room_type_unset,
    place_detector_targets,
    place_targets,
    select_rule_for_room,
    summarize_outcomes,
)
from src.modules.rooms.service import room_from_row, row_points

router = APIRouter(prefix="/drawings", tags=["drawings"])
logger = logging.getLogger(__name__)
settings = get_settings()


_is_missing_schema_error = is_missing_schema_error


def _select_drawing_rows_strict(
    supabase: Client, table_name: str, drawing_id: str
) -> list[dict[str, Any]]:
    """Select rows for drawing_id, raising 503 if Sprint 4 schema is missing."""
    try:
        response = (
            supabase.table(table_name)
            .select("*")
            .eq("drawing_id", drawing_id)
            .execute()
        )
    except Exception as exc:
        if _is_missing_schema_error(exc):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=(
                    f"Database table '{table_name}' is unavailable "
                    "(apply Sprint 4 migrations)."
                ),
            ) from exc
        raise
    return (
        [row for row in response.data if isinstance(row, dict)]
        if isinstance(response.data, list)
        else []
    )


def _is_undefined_column_error(exc: Exception) -> bool:
    """Return True if exc carries PostgreSQL SQLSTATE 42703 (undefined_column)."""
    parts = [str(exc)]
    for attr in ("code", "message", "details", "hint"):
        val = getattr(exc, attr, None)
        if val is not None:
            parts.append(str(val))
    for arg in getattr(exc, "args", ()):
        parts.append(str(arg))
    return "42703" in " ".join(parts)


def _ensure_column_exists(
    supabase: Client, table_name: str, column_name: str, drawing_id: str
) -> None:
    """Verify a migrated column exists before mutating devices or result DXF."""
    try:
        supabase.table(table_name).select(column_name).eq("id", drawing_id).limit(
            1
        ).execute()
    except Exception as exc:
        if _is_missing_schema_error(exc) or _is_undefined_column_error(exc):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=(
                    f"Database column '{table_name}.{column_name}' is unavailable "
                    "(apply Sprint 4 migrations)."
                ),
            ) from exc
        raise


def _update_processing_drawing_status(
    supabase: Client,
    drawing_id: str,
    unit_scale_m: float,
    placement_report: dict[str, Any] | None,
    *,
    clear_error_message: bool = False,
) -> None:
    """Persist processing status, preserving unit_scale_m when possible."""
    payload: dict[str, Any] = {
        "status": "processing",
        "unit_scale_m": unit_scale_m,
        "placement_report": placement_report,
    }
    if clear_error_message:
        payload["error_message"] = None
    try:
        supabase.table("drawings").update(payload).eq("id", drawing_id).execute()
        return
    except Exception as exc:
        if not _is_missing_schema_error(exc):
            raise
        logger.warning(
            "Drawing %s update retrying without placement_report: %s",
            drawing_id,
            exc,
        )

    try:
        supabase.table("drawings").update(
            {"status": "processing", "unit_scale_m": unit_scale_m}
        ).eq("id", drawing_id).execute()
        return
    except Exception as exc:
        if not _is_missing_schema_error(exc):
            raise
        logger.warning(
            "Drawing %s update falling back to status=processing (missing schema): %s",
            drawing_id,
            exc,
        )

    supabase.table("drawings").update({"status": "processing"}).eq(
        "id", drawing_id
    ).execute()


def _map_db_to_drawing(drawing_data: dict[str, Any]) -> Drawing:
    units_raw = drawing_data.get("resolved_units") or drawing_data.get("units")
    resolved_units = None
    if units_raw == "mm":
        resolved_units = DrawingUnits.mm
    elif units_raw == "m":
        resolved_units = DrawingUnits.m

    status_raw = str(drawing_data.get("status", "error"))
    try:
        drawing_status = DrawingStatus(status_raw)
    except ValueError:
        drawing_status = DrawingStatus.error

    created_at_val = drawing_data["created_at"]
    if isinstance(created_at_val, str):
        dt = datetime.fromisoformat(created_at_val.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
    elif isinstance(created_at_val, datetime):
        dt = created_at_val
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
    else:
        dt = datetime.now(UTC)

    return Drawing(
        id=UUID(str(drawing_data["id"])),
        ownerId=UUID(str(drawing_data["owner_id"])),
        originalFileName=str(drawing_data["original_file_name"]),
        storagePath=str(drawing_data["storage_path"]),
        resolvedUnits=resolved_units,
        status=drawing_status,
        errorMessage=drawing_data.get("error_message"),
        createdAt=dt,
    )


SIGNED_UPLOAD_URL_TTL_SECONDS = 3600


def _public_processing_error_code(exc: Exception) -> str | None:
    """Return a stable public error code for /process failures, never raw details."""
    if isinstance(exc, MemoryError):
        return "MemoryError"
    if isinstance(exc, TimeoutError):
        return "TimeoutError"
    if isinstance(exc, LayerNotFoundError):
        return "LayerNotFoundError"
    if isinstance(exc, NoValidContoursError):
        return "NoValidContoursError"
    if isinstance(exc, CADParsingError):
        return "CADParsingError"
    return None


def _persist_processing_error(
    supabase: Client, drawing_id: str, error_code: str | None
) -> None:
    """Mark drawing status='error' and persist only a whitelisted public error code."""
    try:
        supabase.table("drawings").update(
            {"status": "error", "error_message": error_code}
        ).eq("id", drawing_id).execute()
        return
    except Exception as exc:
        if not (_is_missing_schema_error(exc) or _is_undefined_column_error(exc)):
            return
    try:
        supabase.table("drawings").update({"status": "error"}).eq(
            "id", drawing_id
        ).execute()
    except Exception:
        pass


def _is_unique_violation(exc: Exception) -> bool:
    parts = [str(exc)]
    for attr in ("code", "message", "details", "hint"):
        val = getattr(exc, attr, None)
        if val is not None:
            parts.append(str(val))
    haystack = " ".join(parts).lower()
    return "23505" in haystack or "duplicate key" in haystack or "unique" in haystack


def _create_signed_upload_url(supabase: Client, storage_path: str) -> str:
    """Create a write-once (non-upsert) signed upload URL for immutable originals."""
    bucket = supabase.storage.from_(settings.SUPABASE_STORAGE_BUCKET)
    try:
        upload_response = bucket.create_signed_upload_url(storage_path)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate signed upload URL",
        ) from exc

    signed_url = None
    if isinstance(upload_response, dict):
        signed_url = upload_response.get("signedUrl") or upload_response.get("url")
    elif hasattr(upload_response, "signedUrl") or hasattr(upload_response, "url"):
        signed_url = getattr(upload_response, "signedUrl", None) or getattr(
            upload_response, "url", None
        )

    if not signed_url or not isinstance(signed_url, str):
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate signed upload URL",
        )
    return signed_url


@dataclass(frozen=True)
class _StorageObjectProbe:
    state: Literal["exists", "missing", "unknown"]
    size: int | None = None


def _is_storage_not_found(exc: Exception) -> bool:
    if isinstance(exc, FileNotFoundError):
        return True
    parts = [str(exc)]
    for attr in ("status", "status_code", "statusCode", "code", "error", "message"):
        val = getattr(exc, attr, None)
        if val is not None:
            parts.append(str(val))
    haystack = " ".join(parts).lower()
    return (
        "404" in haystack
        or "not_found" in haystack
        or "not found" in haystack
        or "no such" in haystack
    )


def _extract_object_size(info: Any) -> int | None:
    if not isinstance(info, dict):
        return None
    metadata = info.get("metadata")
    candidates = [
        info.get("size"),
        metadata.get("size") if isinstance(metadata, dict) else None,
        metadata.get("contentLength") if isinstance(metadata, dict) else None,
    ]
    for candidate in candidates:
        if isinstance(candidate, (int, float)) and not isinstance(candidate, bool):
            return int(candidate)
        if isinstance(candidate, str) and candidate.isdigit():
            return int(candidate)
    return None


def _probe_storage_object(supabase: Client, storage_path: str) -> _StorageObjectProbe:
    """Probe Storage for an object without downloading its bytes.

    Distinguishes:
    - ``exists``: Storage confirmed object presence and returned its byte size.
    - ``missing``: Storage definitively confirmed the object does not exist.
    - ``unknown``: Storage could not be queried (or test double lacks info/list).
    """
    bucket = supabase.storage.from_(settings.SUPABASE_STORAGE_BUCKET)
    cleaned = storage_path.lstrip("/")
    if cleaned.startswith(f"{settings.SUPABASE_STORAGE_BUCKET}/"):
        cleaned = cleaned[len(settings.SUPABASE_STORAGE_BUCKET) + 1 :]
    if not cleaned:
        return _StorageObjectProbe("missing", None)

    info_not_found = False
    info_fn = getattr(bucket, "info", None)
    if callable(info_fn):
        try:
            info = info_fn(cleaned)
            size = _extract_object_size(info)
            if size is not None:
                return _StorageObjectProbe("exists", size)
        except Exception as exc:
            if _is_storage_not_found(exc):
                info_not_found = True

    list_fn = getattr(bucket, "list", None)
    if callable(list_fn):
        folder, _, filename = cleaned.rpartition("/")
        entries: Any = None
        try:
            entries = list_fn(folder, {"search": filename})
        except TypeError:
            try:
                entries = list_fn(folder)
            except Exception:
                entries = None
        except Exception:
            entries = None
        if isinstance(entries, list):
            for entry in entries:
                if isinstance(entry, dict) and entry.get("name") == filename:
                    size = _extract_object_size(entry)
                    if size is not None:
                        return _StorageObjectProbe("exists", size)
            return _StorageObjectProbe("missing", None)

    if info_not_found:
        return _StorageObjectProbe("missing", None)
    return _StorageObjectProbe("unknown", None)


def _cas_transition_drawing_status(
    supabase: Client,
    drawing_id: str,
    expected_status: str,
    target_status: str,
) -> dict[str, Any]:
    """Atomically transition drawing status using a single CAS UPDATE.

    Never issues an unconditional fallback UPDATE and never fabricates a row
    when the DB update fails or returns 0 rows. On 0 rows, re-selects the
    actual DB row so concurrent transitions (e.g. to processing/processed)
    are preserved. On DB error, raises 503 Service Unavailable.
    """
    try:
        updated = (
            supabase.table("drawings")
            .update({"status": target_status})
            .eq("id", drawing_id)
            .eq("status", expected_status)
            .execute()
        )
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Failed to persist drawing status update",
        ) from exc

    if (
        isinstance(updated.data, list)
        and len(updated.data) == 1
        and isinstance(updated.data[0], dict)
    ):
        return updated.data[0]

    # 0 rows affected: re-select actual persisted state from DB.
    try:
        fresh_resp = (
            supabase.table("drawings")
            .select("*")
            .eq("id", drawing_id)
            .single()
            .execute()
        )
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Failed to verify drawing status",
        ) from exc

    fresh = fresh_resp.data
    if not isinstance(fresh, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )
    return fresh


def _reconcile_pending_upload(
    supabase: Client, drawing_data: dict[str, Any]
) -> dict[str, Any]:
    """Promote a pending drawing to uploaded once valid bytes are verified in Storage.

    Supports backward-compatible rollout (old web clients that PUT bytes directly
    without calling /complete-upload) while never reporting uploaded unless the
    DB CAS transition is persisted (or a concurrent request already advanced it).
    """
    if str(drawing_data.get("status") or "") != "pending":
        return drawing_data
    storage_path = str(drawing_data.get("storage_path") or "")
    if not storage_path:
        return drawing_data

    probe = _probe_storage_object(supabase, storage_path)
    if (
        probe.state == "exists"
        and probe.size is not None
        and 0 < probe.size <= MAX_UPLOAD_FILE_SIZE_BYTES
    ):
        persisted = _cas_transition_drawing_status(
            supabase, str(drawing_data["id"]), "pending", "uploaded"
        )
        if str(persisted.get("status") or "") == "pending":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Failed to persist drawing status update",
            )
        return persisted
    return drawing_data


def _verify_legacy_uploaded_object(
    supabase: Client, drawing_data: dict[str, Any]
) -> dict[str, Any]:
    """Demote a legacy status='uploaded' row to 'pending' when Storage has no object."""
    if str(drawing_data.get("status") or "") != "uploaded":
        return drawing_data
    storage_path = str(drawing_data.get("storage_path") or "")
    if not storage_path:
        return drawing_data

    probe = _probe_storage_object(supabase, storage_path)
    if probe.state == "missing":
        persisted = _cas_transition_drawing_status(
            supabase, str(drawing_data["id"]), "uploaded", "pending"
        )
        if str(persisted.get("status") or "") == "uploaded":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Failed to persist drawing status update",
            )
        return persisted
    return drawing_data


def _find_existing_drawing_by_storage_path(
    supabase: Client, owner_id: str, storage_path: str
) -> dict[str, Any] | None:
    response = (
        supabase.table("drawings")
        .select("*")
        .eq("owner_id", owner_id)
        .eq("storage_path", storage_path)
        .execute()
    )
    rows = response.data
    if isinstance(rows, list) and rows and isinstance(rows[0], dict):
        return rows[0]
    if isinstance(rows, dict):
        return rows
    return None


@router.post("", response_model=CreateDrawingResponse)
async def create_drawing(
    payload: CreateDrawingRequest,
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
):
    if supabase is None:
        supabase = get_supabase_client(settings)

    attempt_id = payload.client_upload_id or uuid4()
    storage_path = f"{current_user.id}/{attempt_id}/{payload.original_file_name}"

    drawing_data: dict[str, Any] | None = None
    reused_existing = False

    if payload.client_upload_id is not None:
        drawing_data = _find_existing_drawing_by_storage_path(
            supabase, current_user.id, storage_path
        )
        reused_existing = drawing_data is not None

    if drawing_data is None:
        # BIM-297: пишемо лише storage_path. Легасі-колонку drawings.file_path (копію
        # storage_path) більше не заповнюємо — її робить необов'язковою міграція 021 і
        # видалить міграція 022 після викатки цього коду на всі інстанси.
        # BIM-300: запис створюється зі статусом 'pending' і переходить у 'uploaded'
        # лише після підтвердження наявності байтів у сховищі (complete-upload).
        insert_payload = {
            "owner_id": current_user.id,
            "original_file_name": payload.original_file_name,
            "storage_path": storage_path,
            "units": payload.units,
            "status": "pending",
        }
        try:
            inserted = supabase.table("drawings").insert(insert_payload).execute()
        except Exception as exc:
            if payload.client_upload_id is not None and _is_unique_violation(exc):
                drawing_data = _find_existing_drawing_by_storage_path(
                    supabase, current_user.id, storage_path
                )
                reused_existing = drawing_data is not None
                if drawing_data is None:
                    raise
            else:
                raise
        else:
            if not inserted.data:
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="Failed to create drawing record",
                )
            first_inserted = inserted.data[0]
            if not isinstance(first_inserted, dict):
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail="Unexpected response shape from database",
                )
            drawing_data = first_inserted

    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Unexpected response shape from database",
        )

    if reused_existing:
        drawing_data = _reconcile_pending_upload(supabase, drawing_data)

    try:
        drawing = DrawingRecord.model_validate(drawing_data)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to parse created drawing record",
        ) from exc

    # Never mint write capability for an already-accepted drawing or occupied path.
    if drawing.status != "pending":
        return {"drawing": drawing, "upload": None}
    if reused_existing:
        probe = _probe_storage_object(supabase, drawing.storage_path)
        if probe.state == "exists":
            return {"drawing": drawing, "upload": None}

    signed_url = _create_signed_upload_url(supabase, drawing.storage_path)

    return {
        "drawing": drawing,
        "upload": {
            "url": signed_url,
            "path": drawing.storage_path,
            "expires_in_seconds": SIGNED_UPLOAD_URL_TTL_SECONDS,
        },
    }


@router.post("/{drawing_id}/upload-url", response_model=CreateDrawingResponse)
async def refresh_drawing_upload_url(
    drawing_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
):
    """Issue a write-once signed upload URL for a pending drawing without bytes."""
    if supabase is None:
        supabase = get_supabase_client(settings)

    drawing_response = (
        supabase.table("drawings").select("*").eq("id", drawing_id).single().execute()
    )
    drawing_data = drawing_response.data
    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )
    if drawing_data.get("owner_id") != current_user.id and current_user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden",
        )

    drawing_data = _reconcile_pending_upload(supabase, drawing_data)
    if str(drawing_data.get("status") or "") != "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Drawing upload is already completed",
        )

    drawing = DrawingRecord.model_validate(drawing_data)
    probe = _probe_storage_object(supabase, drawing.storage_path)
    if probe.state == "exists":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Uploaded file already exists in storage",
        )

    signed_url = _create_signed_upload_url(supabase, drawing.storage_path)
    return {
        "drawing": drawing,
        "upload": {
            "url": signed_url,
            "path": drawing.storage_path,
            "expires_in_seconds": SIGNED_UPLOAD_URL_TTL_SECONDS,
        },
    }


@router.post(
    "/{drawing_id}/complete-upload", response_model=CompleteDrawingUploadResponse
)
async def complete_drawing_upload(
    drawing_id: str,
    payload: CompleteDrawingUploadRequest | None = None,
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
):
    """Verify bytes exist in Storage for a pending drawing and mark it uploaded."""
    if supabase is None:
        supabase = get_supabase_client(settings)

    drawing_response = (
        supabase.table("drawings").select("*").eq("id", drawing_id).single().execute()
    )
    drawing_data = drawing_response.data
    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )
    if drawing_data.get("owner_id") != current_user.id and current_user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden",
        )

    storage_path = str(drawing_data.get("storage_path") or "")
    if not storage_path:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Drawing is missing storage_path",
        )

    current_status = str(drawing_data.get("status") or "")
    probe = _probe_storage_object(supabase, storage_path)

    if current_status in {"uploaded", "processing", "processed"}:
        if probe.state == "missing":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Uploaded file not found in storage",
            )
        if (
            payload is not None
            and payload.expected_size_bytes is not None
            and probe.size is not None
            and probe.size != payload.expected_size_bytes
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Uploaded file size mismatch",
            )
        return {"drawing": DrawingRecord.model_validate(drawing_data)}

    if current_status != "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Drawing cannot complete upload in its current state",
        )

    if probe.state != "exists" or probe.size is None or probe.size <= 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Uploaded file not found in storage",
        )
    if probe.size > MAX_UPLOAD_FILE_SIZE_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail="Uploaded file exceeds the 50 MiB size limit",
        )
    if (
        payload is not None
        and payload.expected_size_bytes is not None
        and probe.size != payload.expected_size_bytes
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Uploaded file size mismatch",
        )

    persisted = _cas_transition_drawing_status(
        supabase, drawing_id, "pending", "uploaded"
    )
    persisted_status = str(persisted.get("status") or "")
    if persisted_status not in {"uploaded", "processing", "processed"}:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Failed to persist drawing upload completion",
        )
    return {"drawing": DrawingRecord.model_validate(persisted)}


@router.get("", response_model=list[DrawingListItem])
async def list_drawings(
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
):
    return await list_drawings_for_user(current_user.id, supabase)


EXIT_DETECTION_OK = "ok"
EXIT_DETECTION_FAILED = "failed"
WARNING_EXIT_DETECTION_FAILED = (
    "Не вдалося оновити евакуаційні виходи й проходи з креслення. Раніше збережені "
    "виходи й проходи лишено без змін; обробіть креслення ще раз"
)


def _save_dxf_layout(
    supabase: Client,
    drawing_id: str,
    dxf_path: Path,
    unit_scale_m: float,
    room_rows: list[dict[str, Any]],
) -> dict[str, Any]:
    """BIM-75: зберегти виходи й проходи (двері), знайдені в DXF.

    Виходи й проходи з source = dxf замінюються ОДНИМ викликом функції БД
    ``replace_dxf_layout`` (одна транзакція): або замінено все, або при будь-якій
    помилці лишається попередній набір. Позначені вручну лишаються; оновлюється
    лише їхній зв'язок із приміщенням, бо приміщення при обробці створюються заново.

    Кожні двері зберігаються разом із парою приміщень, які вони з'єднують (з
    геометрії; без однозначної пари — без пари). Приміщення при обробці створюються
    заново, тож проходи зі старої обробки втрачають пару (``on delete set null``) і
    не підтверджують маршрути для нових контурів, навіть якщо цей запис не вдався.

    Пошук виходів не повинен ламати розпізнавання приміщень, тому збій не
    піднімається, а повертається станом кроку (``exit_detection`` у відповіді
    /process) із попередженням, а не лише в логах. Збій також зберігається разом зі
    звітом креслення (див. ``process_drawing``), щоб попередження не зникло після
    перезавантаження.
    """
    try:
        document = read_dxf_document(dxf_path)
        modelspace = document.modelspace()
        detected = find_exit_points(modelspace, unit_scale_m)
        doors = find_door_points(modelspace, unit_scale_m, detected)
        rooms = rooms_from_rows(room_rows)

        exit_rows = [
            {
                "id": str(uuid4()),
                "room_id": room_id_near_exit((item.x, item.y), rooms, unit_scale_m),
                "name": item.name,
                "x": item.x,
                "y": item.y,
            }
            for item in detected
        ]
        passage_rows = []
        for door in doors:
            pair = passage_room_pair((door.x, door.y), rooms, unit_scale_m)
            passage_rows.append(
                {
                    "id": str(uuid4()),
                    "name": None,
                    "x": door.x,
                    "y": door.y,
                    "room_a_id": pair[0] if pair else None,
                    "room_b_id": pair[1] if pair else None,
                }
            )

        manual = (
            supabase.table("exits")
            .select("*")
            .eq("drawing_id", drawing_id)
            .eq("source", "manual")
            .execute()
        )
        manual_links: list[dict[str, Any]] = []
        for row in manual.data if isinstance(manual.data, list) else []:
            if not isinstance(row, dict):
                continue
            room_id = room_id_near_exit(
                (float(row["x"]), float(row["y"])), rooms, unit_scale_m
            )
            if room_id != row.get("room_id"):
                manual_links.append({"id": str(row["id"]), "room_id": room_id})

        # Позначені вручну проходи лишаються, але пару приміщень для нових контурів
        # визначаємо знову: однозначна — прив'язуємо, ні — прохід чекає підтвердження.
        manual_passages = (
            supabase.table("passages")
            .select("*")
            .eq("drawing_id", drawing_id)
            .eq("source", "manual")
            .execute()
        )
        manual_passage_links: list[dict[str, Any]] = []
        for row in (
            manual_passages.data if isinstance(manual_passages.data, list) else []
        ):
            if not isinstance(row, dict):
                continue
            pair = passage_room_pair(
                (float(row["x"]), float(row["y"])), rooms, unit_scale_m
            )
            manual_passage_links.append(
                {
                    "id": str(row["id"]),
                    "room_a_id": pair[0] if pair else None,
                    "room_b_id": pair[1] if pair else None,
                }
            )

        supabase.rpc(
            "replace_dxf_layout",
            {
                "p_drawing_id": drawing_id,
                "p_exits": exit_rows,
                "p_passages": passage_rows,
                "p_manual_exit_rooms": manual_links,
                "p_manual_passage_rooms": manual_passage_links,
            },
        ).execute()
    except Exception:
        logger.warning(
            "Exit detection failed for drawing %s", drawing_id, exc_info=True
        )
        return {
            "status": EXIT_DETECTION_FAILED,
            "exits": None,
            "passages": None,
            "warning": WARNING_EXIT_DETECTION_FAILED,
        }
    return {
        "status": EXIT_DETECTION_OK,
        "exits": len(exit_rows),
        "passages": len(passage_rows),
        "warning": None,
    }


def _stale_layout_report(drawing_data: dict[str, Any]) -> dict[str, Any] | None:
    """Збій оновлення виходів і проходів після останньої обробки, якщо він був.

    Доки обробку не виконано успішно, DXF-виходи й проходи в БД можуть бути зі старої
    обробки. Проходи без пари приміщень маршрути не підтверджують, але інженер має
    бачити причину й у звіті розміщення.
    """
    report = drawing_data.get("placement_report")
    if not isinstance(report, dict):
        return None
    layout = report.get("exit_detection")
    if isinstance(layout, dict) and layout.get("status") == EXIT_DETECTION_FAILED:
        return layout
    return None


@router.post("/{drawing_id}/process")
async def process_drawing(
    drawing_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
):
    if supabase is None:
        supabase = get_supabase_client(settings)

    drawing_response = (
        supabase.table("drawings").select("*").eq("id", drawing_id).single().execute()
    )

    drawing_data = drawing_response.data
    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )

    if drawing_data.get("owner_id") != current_user.id and current_user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden",
        )

    if str(drawing_data.get("status") or "") == "pending":
        drawing_data = _reconcile_pending_upload(supabase, drawing_data)
    elif str(drawing_data.get("status") or "") == "uploaded":
        drawing_data = _verify_legacy_uploaded_object(supabase, drawing_data)

    if str(drawing_data.get("status") or "") == "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Drawing file upload is not completed",
        )

    input_tmp_path: Path | None = None
    try:
        storage_path = drawing_data.get("storage_path")
        if not storage_path or not isinstance(storage_path, str):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Drawing is missing storage_path",
            )

        input_tmp_path = download_dxf_to_tmp(storage_path, client=supabase)

        resolved_drawing_id: UUID | None = None
        try:
            resolved_drawing_id = UUID(drawing_id)
        except (ValueError, TypeError):
            pass

        rooms, unit_scale_m = parse_dxf_rooms_with_scale(
            input_tmp_path, drawing_id=resolved_drawing_id
        )

        supabase.table("rooms").delete().eq("drawing_id", drawing_id).execute()

        default_source = getattr(rooms, "source", "auto")
        room_rows = [
            {
                "id": str(r.id),
                "drawing_id": drawing_id,
                "name": r.name,
                "type": r.type,
                "height": r.height,
                "area": float(r.area),
                "polygon": [{"x": p.x, "y": p.y} for p in r.polygon],
                "source": r.source.value if r.source is not None else default_source,
                "confirmed": bool(getattr(r, "confirmed", False)),
            }
            for r in rooms
        ]
        if room_rows:
            supabase.table("rooms").insert(room_rows).execute()

        exit_detection = _save_dxf_layout(
            supabase, drawing_id, input_tmp_path, unit_scale_m, room_rows
        )

        # unit_scale_m (migration 007) lets manual room edits compute areas
        # even after every parsed room has been deleted.
        # Приміщення створено заново, тож звіт попереднього розміщення втратив
        # чинність. Замість нього лишається лише збій кроку «виходи й проходи»:
        # він не повинен зникнути після перезавантаження, і /place переносить його
        # у свій звіт, доки обробку не виконано успішно.
        _update_processing_drawing_status(
            supabase,
            drawing_id,
            unit_scale_m,
            (
                None
                if exit_detection["status"] == EXIT_DETECTION_OK
                else {"exit_detection": exit_detection}
            ),
            clear_error_message=bool(drawing_data.get("error_message")),
        )

        return {
            "drawing_id": drawing_id,
            "status": "processing",
            # Окремий стан кроку «виходи й проходи»: збій тут не ламає розпізнавання
            # приміщень, але не лишається непомітним.
            "exit_detection": exit_detection,
        }
    except Exception as exc:
        if not (
            isinstance(exc, HTTPException)
            and exc.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
        ):
            _persist_processing_error(
                supabase, drawing_id, _public_processing_error_code(exc)
            )

        if isinstance(exc, (HTTPException, BIMException)):
            raise
        if isinstance(exc, MemoryError):
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="MemoryError",
            ) from exc
        if isinstance(exc, TimeoutError):
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail="TimeoutError",
            ) from exc
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Drawing processing failed",
        ) from exc
    finally:
        cleanup_file(input_tmp_path)


@router.post("/{drawing_id}/place")
async def place_drawing_devices(
    drawing_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
):
    if supabase is None:
        supabase = get_supabase_client(settings)

    drawing_response = (
        supabase.table("drawings").select("*").eq("id", drawing_id).single().execute()
    )

    drawing_data = drawing_response.data
    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )

    if drawing_data.get("owner_id") != current_user.id and current_user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden",
        )

    drawing_status = str(drawing_data.get("status") or "")
    if drawing_status in {"error", "failed"}:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Drawing processing failed; reprocess before placement",
        )
    if drawing_status == "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Drawing file upload is not completed",
        )

    try:
        rooms_response = (
            supabase.table("rooms").select("*").eq("drawing_id", drawing_id).execute()
        )
        rooms_data = rooms_response.data
        if not isinstance(rooms_data, list) or len(rooms_data) == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No rooms found for this drawing",
            )

        rules_response = supabase.table("rules").select("*").execute()
        rule_rows = (
            [row for row in rules_response.data if isinstance(row, dict)]
            if isinstance(rules_response.data, list)
            else []
        )
        if not rule_rows:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No fire safety rules available",
            )

        zone_rows = _select_drawing_rows_strict(supabase, "room_zones", drawing_id)
        exit_rows = _select_drawing_rows_strict(supabase, "exits", drawing_id)
        passage_rows = _select_drawing_rows_strict(supabase, "passages", drawing_id)
        _ensure_column_exists(supabase, "drawings", "placement_report", drawing_id)

        # BIM-73: правило береться за висотою приміщення або його зони. Немає
        # висоти чи правила — приладів немає, статус «недостатньо даних».
        unit_scale_m = stored_unit_scale_m(drawing_data)
        if unit_scale_m is None:
            unit_scale_m = get_unit_scale_m(drawing_data, supabase)
        placement_targets = build_placement_targets(
            [room for room in rooms_data if isinstance(room, dict)], zone_rows
        )
        # BIM-221: тип детектора (димовий / тепловий) обирається за типом
        # приміщення; приміщення без визначеного типу — «недостатньо даних».
        outcomes = place_detector_targets(
            placement_targets,
            rule_rows,
            unit_scale_m=unit_scale_m,
        )

        new_device_rows: list[dict[str, Any]] = [
            {
                "id": str(uuid4()),
                "drawing_id": drawing_id,
                "room_id": outcome.target.room_id,
                "rule_id": str(placed.rule_id),
                # BIM-221: тип приладу — із правила, обраного за типом приміщення
                # (кухня → тепловий, решта → димовий). Обидва на шарі детекторів.
                "type": outcome.rule.device_type if outcome.rule else "smoke_detector",
                "layer": "SYS_FIRE_SENSORS",
                "x": float(placed.x),
                "y": float(placed.y),
            }
            for outcome in outcomes
            if outcome.status == PLACED and not outcome.violations
            for placed in outcome.devices
        ]

        # BIM-76: оповіщувачі (sounder) за правилом із rules — у кожному приміщенні
        # чи зоні, на ОКРЕМОМУ шарі SYS_FIRE_SOUNDERS, кожен із посиланням на правило.
        # Сітку розміщення використовуємо повторно (та сама, що для сповіщувачів).
        # Окреме правило для спальних приміщень обирається за room_type всередині
        # select_rule_for_room. Немає правила-відстані для оповіщувачів — їх просто
        # не розміщуємо (у звіті статус «недостатньо даних» з причиною).
        sounder_outcomes = place_targets(
            placement_targets,
            rule_rows,
            device_type="sounder",
            unit_scale_m=unit_scale_m,
        )
        new_device_rows.extend(
            {
                "id": str(uuid4()),
                "drawing_id": drawing_id,
                "room_id": outcome.target.room_id,
                "rule_id": str(placed.rule_id),
                "type": "sounder",
                "layer": SOUNDER_LAYER_NAME,
                "x": float(placed.x),
                "y": float(placed.y),
            }
            for outcome in sounder_outcomes
            for placed in outcome.devices
        )

        call_points = place_manual_call_points(
            rooms=rooms_from_rows([r for r in rooms_data if isinstance(r, dict)]),
            exits=exits_from_rows(exit_rows),
            rule_rows=rule_rows,
            unit_scale_m=unit_scale_m,
            passages=passages_from_rows(passage_rows),
        )
        if call_points.rule is not None:
            new_device_rows.extend(
                {
                    "id": str(uuid4()),
                    "drawing_id": drawing_id,
                    "room_id": placed.room_id,
                    "rule_id": call_points.rule.id,
                    "type": "manual_call_point",
                    "layer": MCP_LAYER_NAME,
                    "x": float(placed.x),
                    "y": float(placed.y),
                }
                for placed in call_points.devices
            )

        # BIM-239: ПКП (facp) додається лише вручну інженером, тому повторне
        # авторозміщення замінює автоматично розраховані прилади, але зберігає ПКП.
        supabase.table("devices").delete().eq("drawing_id", drawing_id).neq(
            "type", "facp"
        ).execute()

        preserved_facp_resp = (
            supabase.table("devices")
            .select("*")
            .eq("drawing_id", drawing_id)
            .eq("type", "facp")
            .execute()
        )
        preserved_facp_rows = [
            row
            for row in all_rows(preserved_facp_resp)
            if str(row.get("type") or "") == "facp"
        ]

        if new_device_rows:
            supabase.table("devices").insert(new_device_rows).execute()

        # `status: processed` лише каже, що крок розміщення завершено. Чи оброблено
        # все креслення, показує placement_status; пропущені приміщення/зони з
        # причинами — у skipped; стан ручних сповіщувачів і шляхів евакуації — у
        # manual_call_points. Звіт пишеться тим самим UPDATE, що й статус, і
        # повертається в GET: після перезавантаження жодне попередження не зникає.
        placement_report: dict[str, Any] = {
            **summarize_outcomes(outcomes),
            "manual_call_points": describe_call_point_outcome(call_points),
        }
        # BIM-76: стан оповіщувачів у звіті — ЗАВЖДИ (оповіщувачі очікуються в
        # запуску), окремою секцією. Нуль приладів без правила-відстані дає
        # placement_status=insufficient_data з причиною на рівні типу приладу, а не
        # мовчазний пропуск, який читався б як «усе гаразд». `needs_review` відділяє
        # «сітку побудовано» від «правило підтверджено»: крок переведено з рівня
        # звуку попередньо (BIM-124/BIM-169), тож `complete` НЕ означає, що акустичне
        # покриття перевірено.
        applied_sounder_rules = [
            outcome.rule for outcome in sounder_outcomes if outcome.rule is not None
        ]
        placement_report["sounders"] = {
            **summarize_outcomes(sounder_outcomes),
            "needs_review": any(
                rule.status != "verified" for rule in applied_sounder_rules
            ),
        }
        stale_layout = _stale_layout_report(drawing_data)
        if stale_layout is not None:
            # Збій оновлення виходів і проходів після останньої обробки лишається
            # видимим, доки обробку не виконано успішно.
            placement_report["exit_detection"] = stale_layout
        supabase.table("drawings").update(
            {"status": "processed", "placement_report": placement_report}
        ).eq("id", drawing_id).execute()

        result_storage_path = generate_and_upload_result_dxf(drawing_id, supabase)

        audit_status = "ok"
        audit_warning: str | None = None
        try:
            evaluate_and_persist_findings(
                supabase,
                drawing_id,
                drawing_row={**drawing_data, "status": "processed"},
                room_rows=[r for r in rooms_data if isinstance(r, dict)],
                device_rows=[*new_device_rows, *preserved_facp_rows],
                rule_rows=rule_rows,
                zone_rows=zone_rows,
                exit_rows=exit_rows,
                passage_rows=passage_rows,
            )
        except Exception as audit_exc:
            logger.warning(
                "Compliance audit failed after placement for drawing %s: %s",
                drawing_id,
                audit_exc,
                exc_info=True,
            )
            audit_status = "failed"
            audit_warning = (
                "Розміщення виконано, але не вдалося зберегти результати перевірки "
                "відповідності нормам"
            )
            placement_report["audit_status"] = audit_status
            placement_report["audit_warning"] = audit_warning
            try:
                supabase.table("drawings").update(
                    {"placement_report": placement_report}
                ).eq("id", drawing_id).execute()
            except Exception:
                logger.warning(
                    "Failed to record audit_status=failed in placement_report for %s",
                    drawing_id,
                    exc_info=True,
                )

        response_payload: dict[str, Any] = {
            "drawing_id": drawing_id,
            "status": "processed",
            "result_path": result_storage_path,
            "placements": [describe_outcome(outcome) for outcome in outcomes],
            **placement_report,
            "audit_status": audit_status,
        }
        if audit_warning is not None:
            response_payload["audit_warning"] = audit_warning
        return response_payload
    except Exception as exc:
        if not (
            isinstance(exc, HTTPException)
            and exc.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
        ):
            try:
                supabase.table("drawings").update({"status": "error"}).eq(
                    "id", drawing_id
                ).execute()
            except Exception:
                pass

        if isinstance(exc, (HTTPException, BIMException)):
            raise
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Device placement failed: {exc}",
        ) from exc


@router.get(
    "/{drawing_id}",
    response_model=DrawingResultWithReport | DrawingResult | DrawingDetailResponse,
)
async def get_drawing_detail(
    drawing_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    supabase: Annotated[Client | None, Depends(get_supabase_client)] = None,
) -> DrawingResultWithReport | DrawingResult | DrawingDetailResponse:
    if supabase is None:
        supabase = get_supabase_client(settings)

    drawing_response = (
        supabase.table("drawings").select("*").eq("id", drawing_id).single().execute()
    )

    drawing_data = drawing_response.data
    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )

    if drawing_data.get("owner_id") != current_user.id and current_user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden",
        )

    status_raw = str(drawing_data.get("status") or "uploaded")
    if status_raw == "pending":
        drawing_data = _reconcile_pending_upload(supabase, drawing_data)
        status_raw = str(drawing_data.get("status") or "pending")
    elif status_raw == "uploaded":
        drawing_data = _verify_legacy_uploaded_object(supabase, drawing_data)
        status_raw = str(drawing_data.get("status") or "uploaded")

    expires_in = 3600
    now = datetime.now(UTC)
    storage_path = str(drawing_data.get("storage_path") or "")
    source_download_url: str | None = None
    source_download_url_expires_at: datetime | None = None

    if storage_path and status_raw != "pending":
        try:
            url_resp = supabase.storage.from_(
                settings.SUPABASE_STORAGE_BUCKET
            ).create_signed_url(storage_path, expires_in)

            raw_url = None
            if isinstance(url_resp, dict):
                raw_url = (
                    url_resp.get("signedUrl")
                    or url_resp.get("signedURL")
                    or url_resp.get("url")
                )
            elif hasattr(url_resp, "signedUrl") or hasattr(url_resp, "signedURL"):
                raw_url = getattr(url_resp, "signedUrl", None) or getattr(
                    url_resp, "signedURL", None
                )

            if raw_url and isinstance(raw_url, str):
                if raw_url.startswith("/"):
                    raw_url = f"{settings.SUPABASE_URL.rstrip('/')}{raw_url}"
                source_download_url = raw_url
                source_download_url_expires_at = now + timedelta(seconds=expires_in)
        except Exception:
            source_download_url = None
            source_download_url_expires_at = None

    if status_raw in {"processing", "processed", "error", "failed"}:
        drawing = _map_db_to_drawing(drawing_data)

        rooms: list[Room] = []
        devices: list[Device] = []
        download_url: AnyUrl | None = None
        download_url_expires_at: datetime | None = None

        devices_res = (
            supabase.table("devices").select("*").eq("drawing_id", drawing_id).execute()
        )
        devices_by_room: dict[str, list[dict[str, Any]]] = {}
        if isinstance(devices_res.data, list):
            for d in devices_res.data:
                if isinstance(d, dict) and d.get("room_id"):
                    devices_by_room.setdefault(str(d["room_id"]), []).append(d)

        rules_rows: list[dict[str, Any]] = []
        try:
            rules_res = supabase.table("rules").select("*").execute()
            if isinstance(rules_res.data, list):
                rules_rows = [row for row in rules_res.data if isinstance(row, dict)]
        except Exception:
            rules_rows = []

        rules_by_id: dict[str, dict[str, Any]] = {
            str(rule["id"]): rule for rule in rules_rows if "id" in rule
        }

        stored_report = drawing_data.get("placement_report")
        rejected_report_by_room: dict[str, dict[str, Any]] = {}
        if isinstance(stored_report, dict) and status_raw in {
            "processing",
            "processed",
        }:
            raw_report_rooms = stored_report.get("rooms")
            if isinstance(raw_report_rooms, list):
                for entry in raw_report_rooms:
                    if (
                        isinstance(entry, dict)
                        and entry.get("room_id")
                        and entry.get("status") != PLACED
                        and entry.get("violations")
                    ):
                        rejected_report_by_room[str(entry["room_id"])] = entry

        rooms_res = (
            supabase.table("rooms").select("*").eq("drawing_id", drawing_id).execute()
        )
        if isinstance(rooms_res.data, list):
            for r in rooms_res.data:
                if not isinstance(r, dict) or len(row_points(r)) < 3:
                    continue

                room_id_str = str(r["id"])
                room_devices = devices_by_room.get(room_id_str, [])
                rule_status: str | None = None
                rule_reason: str | None = None

                raw_h = r.get("height")
                height_val: float | None = None
                if raw_h is not None:
                    try:
                        height_val = float(raw_h)
                    except (TypeError, ValueError):
                        height_val = None

                rejected_entry = rejected_report_by_room.get(room_id_str)
                if rejected_entry is not None:
                    raw_status = str(rejected_entry.get("status") or NEEDS_REVIEW)
                    rule_status = (
                        raw_status
                        if raw_status in {"needs_review", "insufficient_data"}
                        else "needs_review"
                    )
                    rule_reason = (
                        str(rejected_entry["reason"])
                        if rejected_entry.get("reason")
                        else None
                    )
                elif room_devices:
                    dev_rule_id = str(room_devices[0].get("rule_id") or "")
                    matched_rule_dict = rules_by_id.get(dev_rule_id)
                    rule_status = (
                        str(
                            matched_rule_dict.get("verification_status")
                            or matched_rule_dict.get("status")
                            or "verified"
                        )
                        if matched_rule_dict
                        else "verified"
                    )
                    rule_reason = None
                else:
                    if height_val is None or height_val <= 0:
                        rule_status = "insufficient_data"
                        rule_reason = "Не введено висоту"
                    elif is_room_type_unset(r.get("type")):
                        rule_status = "insufficient_data"
                        rule_reason = "Не обрано тип приміщення"
                    else:
                        # BIM-221: тип приладу — за типом приміщення (кухня →
                        # тепловий, решта → димовий), тією самою функцією, що й
                        # POST /place, щоб статус на картці до розміщення збігався
                        # з результатом. Ранкер select_rule_for_room — спільний.
                        device_type = detector_device_type_for_room(
                            rules_rows, r.get("type")
                        )
                        matched = select_rule_for_room(
                            rules_rows,
                            device_type=device_type,
                            room_type=r.get("type"),
                            room_height_m=height_val,
                        )
                        if (
                            matched is None
                            and len(rules_rows) == 1
                            and "threshold" in rules_rows[0]
                            and "device_type" not in rules_rows[0]
                        ):
                            try:
                                fallback_status = str(
                                    rules_rows[0].get("status") or "needs_review"
                                )
                                matched = RuleRecord(
                                    id=str(rules_rows[0]["id"]),
                                    threshold=float(rules_rows[0]["threshold"]),
                                    status=fallback_status,
                                )
                            except (ValueError, TypeError):
                                matched = None

                        if matched is None:
                            rule_status = "insufficient_data"
                            rule_reason = f"Немає правила для висоти {height_val:g} м"
                        else:
                            rule_status = "needs_review"
                            rule_reason = None

                rooms.append(
                    room_from_row(r, rule_status=rule_status, rule_reason=rule_reason)
                )
        if status_raw == "processed" and isinstance(devices_res.data, list):
            for d in devices_res.data:
                if not isinstance(d, dict):
                    continue
                x_val: float | None = None
                y_val: float | None = None
                if "x" in d and "y" in d and d["x"] is not None and d["y"] is not None:
                    x_val = float(d["x"])
                    y_val = float(d["y"])
                elif "position" in d and isinstance(d["position"], dict):
                    pos = d["position"]
                    if (
                        "x" in pos
                        and "y" in pos
                        and pos["x"] is not None
                        and pos["y"] is not None
                    ):
                        x_val = float(pos["x"])
                        y_val = float(pos["y"])

                if x_val is None or y_val is None:
                    continue

                dev_type_str = str(d.get("type", "smoke_detector"))
                try:
                    dev_type = Type(dev_type_str)
                except ValueError:
                    dev_type = Type.smoke_detector

                devices.append(
                    Device(
                        id=str(d["id"]),
                        drawingId=UUID(str(d["drawing_id"])),
                        roomId=str(d["room_id"]) if d.get("room_id") else None,
                        type=dev_type,
                        position=Point(x=x_val, y=y_val),
                        layer=str(d.get("layer") or "SYS_FIRE_SENSORS"),
                        ruleId=str(d["rule_id"]) if d.get("rule_id") else None,
                    )
                )

        if status_raw == "processed" and drawing_data.get("error_message") != (
            "Device changes saved; result DXF needs regeneration"
        ):
            expires_in = 3600
            now = datetime.now(UTC)
            result_path = f"{drawing.ownerId}/{drawing.id}/result.dxf"
            try:
                url_resp = supabase.storage.from_(
                    settings.SUPABASE_STORAGE_BUCKET
                ).create_signed_url(result_path, expires_in)

                raw_url = None
                if isinstance(url_resp, dict):
                    raw_url = (
                        url_resp.get("signedUrl")
                        or url_resp.get("signedURL")
                        or url_resp.get("url")
                    )
                elif hasattr(url_resp, "signedUrl") or hasattr(url_resp, "signedURL"):
                    raw_url = getattr(url_resp, "signedUrl", None) or getattr(
                        url_resp, "signedURL", None
                    )

                if raw_url and isinstance(raw_url, str):
                    if raw_url.startswith("/"):
                        raw_url = f"{settings.SUPABASE_URL.rstrip('/')}{raw_url}"
                    download_url = AnyUrl(raw_url)
                    download_url_expires_at = now + timedelta(seconds=expires_in)
            except Exception:
                download_url = None
                download_url_expires_at = None

        # Звіт останнього розміщення належить лише готовому результату (processed)
        # або проміжному стану після /process; після помилки він застарів.
        stored_report = drawing_data.get("placement_report")
        placement_report = (
            stored_report
            if isinstance(stored_report, dict)
            and status_raw in {"processing", "processed"}
            else None
        )

        result_fields: dict[str, Any] = {
            "sourceDownloadUrl": AnyUrl(source_download_url)
            if source_download_url
            else None,
            "sourceDownloadUrlExpiresAt": source_download_url_expires_at,
            "drawing": drawing,
            "rooms": rooms,
            "devices": devices,
            "downloadUrl": download_url,
            "downloadUrlExpiresAt": download_url_expires_at,
        }
        if placement_report is None:
            # Без звіту відповідь байт-у-байт збігається з контрактом DrawingResult.
            return DrawingResult(**result_fields)
        return DrawingResultWithReport(
            **result_fields, placementReport=placement_report
        )

    # Flat DrawingDetailResponse format for unprocessed drawings
    created_at_val = drawing_data["created_at"]
    if isinstance(created_at_val, str):
        dt = datetime.fromisoformat(created_at_val.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
    elif isinstance(created_at_val, datetime):
        dt = created_at_val
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
    else:
        dt = datetime.now(UTC)

    return DrawingDetailResponse(
        id=str(drawing_data["id"]),
        owner_id=str(drawing_data["owner_id"]),
        original_file_name=str(drawing_data["original_file_name"]),
        storage_path=storage_path,
        units=str(drawing_data.get("units") or "mm"),
        status=drawing_data.get("status") or "uploaded",
        created_at=dt,
        source_download_url=source_download_url,
        source_download_url_expires_at=source_download_url_expires_at,
    )

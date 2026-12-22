from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import HTTPException, status
from supabase import Client

from src.core.config import get_settings
from src.infrastructure.storage import cleanup_file, download_dxf_to_tmp
from src.infrastructure.supabase import get_supabase_client_for_settings
from src.modules.cad.parser import read_length_scale
from src.modules.cad.writer import DEFAULT_DEVICE_TYPE, add_devices_to_dxf
from src.modules.drawings.schemas import DrawingListItem, DrawingStatus

_CONTRACT_STATUSES: dict[str, DrawingStatus] = {
    "pending": DrawingStatus.pending,
    "uploaded": DrawingStatus.uploaded,
    "processing": DrawingStatus.processing,
    "processed": DrawingStatus.processed,
    "failed": DrawingStatus.failed,
    "error": DrawingStatus.failed,
}


def _map_status(raw_status: object) -> tuple[DrawingStatus, str | None]:
    value = "" if raw_status is None else str(raw_status).strip().lower()
    mapped = _CONTRACT_STATUSES.get(value)
    if mapped is not None:
        return mapped, None
    shown = value or "missing"
    return (
        DrawingStatus.failed,
        f"Unknown drawing status '{shown}'. Re-upload the drawing to retry.",
    )


def _parse_timestamp(value: object) -> datetime:
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            parsed = datetime.now(UTC)
    else:
        parsed = datetime.now(UTC)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed


def _has_stored_result(supabase: Client, drawing_id: str, row: dict) -> bool:
    explicit = row.get("has_result")
    if isinstance(explicit, bool):
        return explicit

    for table in ("rooms", "devices"):
        try:
            response = (
                supabase.table(table)
                .select("id")
                .eq("drawing_id", drawing_id)
                .execute()
            )
        except Exception:
            continue
        data = getattr(response, "data", None)
        if isinstance(data, list) and len(data) > 0:
            return True
    return False


async def list_drawings_for_user(
    user_id: str, supabase: Client | None = None
) -> list[DrawingListItem]:
    """Return the authenticated user's drawings, newest first."""
    if supabase is None:
        supabase = get_supabase_client_for_settings(get_settings())

    response = (
        supabase.table("drawings")
        .select("*")
        .eq("owner_id", user_id)
        .order("created_at", desc=True)
        .execute()
    )

    rows = response.data
    if not isinstance(rows, list):
        return []

    drawings: list[DrawingListItem] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        drawing_id = str(row["id"])
        filename = (
            row.get("original_file_name")
            or row.get("filename")
            or row.get("original_filename")
            or row.get("name")
            or ""
        )
        drawing_status, legacy_error = _map_status(row.get("status"))
        error_message: str | None = None
        if drawing_status is DrawingStatus.failed:
            stored_error = row.get("error_message")
            if isinstance(stored_error, str) and stored_error.strip():
                error_message = stored_error
            elif legacy_error:
                error_message = legacy_error
            else:
                error_message = (
                    "Drawing processing failed. Reprocess the drawing to retry."
                )
        drawings.append(
            DrawingListItem(
                id=drawing_id,
                filename=str(filename),
                uploaded_at=_parse_timestamp(row.get("created_at")),
                status=drawing_status,
                error_message=error_message,
                has_result=_has_stored_result(supabase, drawing_id, row),
            )
        )

    return drawings


def is_missing_schema_error(exc: Exception) -> bool:
    """Return True if exc indicates a missing table or column in PostgREST."""
    parts = [str(exc)]
    for attr in ("code", "message", "details", "hint"):
        val = getattr(exc, attr, None)
        if val is not None:
            parts.append(str(val))
    for arg in getattr(exc, "args", ()):
        parts.append(str(arg))
    haystack = " ".join(parts).upper()
    return (
        "PGRST204" in haystack or "PGRST205" in haystack or "SCHEMA CACHE" in haystack
    )


def stored_unit_scale_m(drawing: dict[str, Any]) -> float | None:
    """``drawings.unit_scale_m`` (metres per drawing unit), if it is set."""
    try:
        scale = float(drawing.get("unit_scale_m") or 0.0)
    except (TypeError, ValueError):
        return None
    return scale if scale > 0 else None


def get_unit_scale_m(drawing: dict[str, Any], supabase: Client) -> float:
    """Metres per drawing unit for a drawing row.

    Processing stores the parser's $INSUNITS scale in ``unit_scale_m``
    (migration 007). Drawings processed earlier have NULL there: read
    $INSUNITS once from the source DXF and store it. This never reprocesses
    the drawing, so rooms and manual edits stay as they are.

    Raises:
        HTTPException: 502 if the source DXF cannot be downloaded or read;
            a guessed scale would silently give wrong areas.
    """
    stored = stored_unit_scale_m(drawing)
    if stored is not None:
        return stored

    tmp_path: Path | None = None
    try:
        storage_path = drawing.get("storage_path")
        if not storage_path:
            raise ValueError("drawing has no storage_path")
        tmp_path = download_dxf_to_tmp(str(storage_path), client=supabase)
        scale = read_length_scale(tmp_path)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Could not read drawing units from the source DXF",
        ) from exc
    finally:
        cleanup_file(tmp_path)

    try:
        supabase.table("drawings").update({"unit_scale_m": scale}).eq(
            "id", str(drawing["id"])
        ).execute()
    except Exception as exc:
        if not is_missing_schema_error(exc):
            raise
    drawing["unit_scale_m"] = scale
    return scale


def _rule_codes(supabase: Client) -> dict[str, str]:
    """rules.id -> rules.rule_id: код правила, який потрапляє в DXF (BIM-75)."""
    try:
        response = supabase.table("rules").select("id, rule_id").execute()
    except Exception:
        return {}
    rows = response.data if isinstance(response.data, list) else []
    return {
        str(row["id"]): str(row["rule_id"])
        for row in rows
        if isinstance(row, dict) and row.get("id") and row.get("rule_id")
    }


def generate_and_upload_result_dxf(drawing_id: str, supabase: Client) -> str:
    """Generate result DXF with placed device blocks and upload to Supabase storage.

    Fetches devices from the database for the given drawing, adds a block
    reference per device (block chosen by device type) to a copy of the
    source DXF, and uploads the
    modified drawing to '<owner_id>/<drawing_id>/result.dxf'.

    Args:
        drawing_id: UUID string of the drawing record.
        supabase: Authenticated Supabase client.

    Returns:
        The Supabase storage path where the result DXF was uploaded.

    Raises:
        HTTPException: If the drawing record is not found or invalid.
    """
    settings = get_settings()

    drawing_response = (
        supabase.table("drawings").select("*").eq("id", drawing_id).single().execute()
    )
    drawing_data = drawing_response.data
    if not isinstance(drawing_data, dict):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Drawing not found",
        )

    owner_id = drawing_data.get("owner_id")
    source_storage_path = drawing_data.get("storage_path")
    if not owner_id or not source_storage_path:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Drawing record missing owner_id or storage_path",
        )

    devices_response = (
        supabase.table("devices").select("*").eq("drawing_id", drawing_id).execute()
    )
    devices_data = (
        devices_response.data if isinstance(devices_response.data, list) else []
    )

    rule_codes = _rule_codes(supabase)
    devices: list[tuple[float, float, str] | tuple[float, float, str, str | None]] = []
    for dev in devices_data:
        if not isinstance(dev, dict):
            continue
        device_type = str(dev.get("type") or DEFAULT_DEVICE_TYPE)
        rule_code = rule_codes.get(str(dev["rule_id"])) if dev.get("rule_id") else None
        if "x" in dev and "y" in dev and dev["x"] is not None and dev["y"] is not None:
            devices.append((float(dev["x"]), float(dev["y"]), device_type, rule_code))
        elif "position" in dev and isinstance(dev["position"], dict):
            pos = dev["position"]
            if (
                "x" in pos
                and "y" in pos
                and pos["x"] is not None
                and pos["y"] is not None
            ):
                devices.append(
                    (float(pos["x"]), float(pos["y"]), device_type, rule_code)
                )

    input_tmp_path: Path | None = None
    output_tmp_path: Path | None = None
    try:
        input_tmp_path = download_dxf_to_tmp(source_storage_path, client=supabase)
        output_tmp_path = Path("/tmp") / f"{uuid4()}_result.dxf"

        add_devices_to_dxf(input_tmp_path, output_tmp_path, devices)

        output_storage_path = f"{owner_id}/{drawing_id}/result.dxf"
        supabase.storage.from_(settings.SUPABASE_STORAGE_BUCKET).upload(
            path=output_storage_path,
            file=str(output_tmp_path),
            file_options={"content-type": "application/dxf", "x-upsert": "true"},
        )

        return output_storage_path
    finally:
        cleanup_file(input_tmp_path)
        cleanup_file(output_tmp_path)

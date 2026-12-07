from collections.abc import Iterable
from pathlib import Path
from typing import Any, NamedTuple

import ezdxf
from ezdxf.document import Drawing
from ezdxf.entities import LWPolyline, Polyline
from ezdxf.enums import TextEntityAlignment
from ezdxf.layouts import BaseLayout
from ezdxf.math import UVec

LAYER_NAME = "SYS_FIRE_SENSORS"
# BIM-75: ручні сповіщувачі лежать на власному шарі, окремо від автоматичних.
MCP_LAYER_NAME = "SYS_FIRE_MCP"
# BIM-76: оповіщувачі (sounder) — теж на окремому шарі, відмінному від шарів
# сповіщувачів (критерій приймання: окремий шар, не SYS_FIRE_SENSORS).
SOUNDER_LAYER_NAME = "SYS_FIRE_SOUNDERS"
# BIM-239: приймально-контрольний прилад (ПКП / FACP) — на окремому шарі.
FACP_LAYER_NAME = "SYS_FIRE_FACP"
DEFAULT_DEVICE_TYPE = "smoke_detector"
DEVICE_LAYERS: dict[str, str] = {
    "manual_call_point": MCP_LAYER_NAME,
    "sounder": SOUNDER_LAYER_NAME,
    "facp": FACP_LAYER_NAME,
}
LAYER_COLORS: dict[str, int] = {
    LAYER_NAME: 1,
    MCP_LAYER_NAME: 5,
    SOUNDER_LAYER_NAME: 3,
    FACP_LAYER_NAME: 6,
}
# Додаток XDATA: кожен прилад посилається на правило (rule_id з таблиці rules).
RULE_XDATA_APPID = "BIM_FIRE"
SYMBOL_HALF_SIZE = 150.0
FACP_HALF_WIDTH = 225.0
FACP_HALF_HEIGHT = 150.0
TEXT_HEIGHT = 120.0


class DeviceSymbol(NamedTuple):
    block_name: str
    label: str
    # Closed outline in block coordinates; None draws a circle.
    outline: list[tuple[float, float]] | None
    label_y: float = 0.0
    label_height: float = TEXT_HEIGHT
    # Force 2D POLYLINE instead of LWPOLYLINE on all DXF versions (R12+ compatibility).
    force_polyline2d: bool = False


_S = SYMBOL_HALF_SIZE
_FW = FACP_HALF_WIDTH
_FH = FACP_HALF_HEIGHT

# Shapes follow the web plan overlay (apps/web/components/drawing/device-symbol.tsx):
# smoke = circle, heat = triangle, manual call point = square, sounder = diamond.
DEVICE_SYMBOLS: dict[str, DeviceSymbol] = {
    "smoke_detector": DeviceSymbol("FIRE_DET_SMOKE", "S", None),
    "heat_detector": DeviceSymbol(
        "FIRE_DET_HEAT", "H", [(0.0, _S), (_S, -_S), (-_S, -_S)], label_y=-_S / 2.5
    ),
    "manual_call_point": DeviceSymbol(
        "FIRE_MCP", "M", [(-_S, -_S), (_S, -_S), (_S, _S), (-_S, _S)]
    ),
    "sounder": DeviceSymbol(
        "FIRE_SOUNDER", "A", [(0.0, _S), (_S, 0.0), (0.0, -_S), (-_S, 0.0)]
    ),
    # Попередній символ ПКП (BIM-239): прямокутник із підписом "FACP";
    # треба перевірити відповідність вимогам ДСТУ / BIM-107.
    # Використовуємо POLYLINE (force_polyline2d=True) для сумісності з R12 (AC1009).
    "facp": DeviceSymbol(
        "FIRE_FACP",
        "FACP",
        [(-_FW, -_FH), (_FW, -_FH), (_FW, _FH), (-_FW, _FH)],
        label_height=85.0,
        force_polyline2d=True,
    ),
}


def device_layer(device_type: str) -> str:
    """Шар DXF для типу приладу (невідомі типи малюються як димові)."""
    if device_type not in DEVICE_SYMBOLS:
        device_type = DEFAULT_DEVICE_TYPE
    return DEVICE_LAYERS.get(device_type, LAYER_NAME)


def add_compatible_polyline(
    msp: BaseLayout,
    points: Iterable[UVec],
    *,
    close: bool = False,
    dxfattribs: dict[str, Any] | None = None,
) -> LWPolyline | Polyline:
    """Add a 2D polyline compatible with the target document's DXF version.

    Uses ``LWPOLYLINE`` on DXF R2000+ (``AC1015`` and newer) and falls back to
    2D ``POLYLINE`` on older versions such as DXF R12 (``AC1009``), translating
    ``const_width`` and stripping ``LWPOLYLINE``-only attributes.
    """
    doc = getattr(msp, "doc", None)
    dxfversion = getattr(doc, "dxfversion", None) or "AC1015"
    if dxfversion >= "AC1015":
        return msp.add_lwpolyline(points, close=close, dxfattribs=dxfattribs)

    clean_attribs: dict[str, Any] | None = None
    if dxfattribs:
        clean_attribs = dict(dxfattribs)
        if "const_width" in clean_attribs:
            const_width = clean_attribs.pop("const_width")
            if const_width is not None:
                clean_attribs.setdefault("default_start_width", const_width)
                clean_attribs.setdefault("default_end_width", const_width)
        if "elevation" in clean_attribs and isinstance(
            clean_attribs["elevation"], (int, float)
        ):
            clean_attribs["elevation"] = (0.0, 0.0, float(clean_attribs["elevation"]))
        clean_attribs = {
            key: value
            for key, value in clean_attribs.items()
            if Polyline.DXFATTRIBS.get(key) is not None
        }

    return msp.add_polyline2d(points, close=close, dxfattribs=clean_attribs)


def _ensure_block(doc: Drawing, device_type: str) -> str:
    symbol = DEVICE_SYMBOLS.get(device_type, DEVICE_SYMBOLS[DEFAULT_DEVICE_TYPE])
    if symbol.block_name in doc.blocks:
        return symbol.block_name

    layer = device_layer(device_type)
    block = doc.blocks.new(name=symbol.block_name)
    if symbol.outline is None:
        block.add_circle(
            center=(0.0, 0.0), radius=SYMBOL_HALF_SIZE, dxfattribs={"layer": layer}
        )
    elif symbol.force_polyline2d:
        block.add_polyline2d(symbol.outline, close=True, dxfattribs={"layer": layer})
    else:
        add_compatible_polyline(
            block, symbol.outline, close=True, dxfattribs={"layer": layer}
        )
    block.add_text(
        symbol.label,
        dxfattribs={"height": symbol.label_height, "layer": layer},
    ).set_placement((0.0, symbol.label_y), align=TextEntityAlignment.MIDDLE_CENTER)
    return symbol.block_name


def _ensure_layer(doc: Drawing, name: str) -> None:
    color = LAYER_COLORS.get(name, 1)
    if name not in doc.layers:
        doc.layers.add(name=name, color=color)
    else:
        doc.layers.get(name).color = color


def add_devices_to_dxf(
    input_path: Path,
    output_path: Path,
    devices: list[tuple[float, float, str] | tuple[float, float, str, str | None]],
) -> None:
    """Add fire alarm devices to a DXF file.

    Automatic detectors go on layer SYS_FIRE_SENSORS, manual call points (BIM-75)
    on layer SYS_FIRE_MCP, sounders (BIM-76) on layer SYS_FIRE_SOUNDERS, and
    fire alarm control panels (BIM-239) on layer SYS_FIRE_FACP. Each device type
    gets its own block (see DEVICE_SYMBOLS); unknown types are drawn as smoke detectors.
    A device with a rule code carries it in XDATA (application BIM_FIRE:
    "rule_id", <code>), so the placement can be traced back to the rule.

    Args:
        input_path: Path to source DXF file.
        output_path: Path where modified DXF will be saved.
        devices: List of (x, y, device_type) or (x, y, device_type, rule_code).
    """
    doc = ezdxf.readfile(str(Path(input_path)))

    # Audit document to heal missing handles or structures from non-standard DXFs
    doc.audit()

    # Add or update SYS_FIRE_SENSORS layer with color 1 (red)
    _ensure_layer(doc, LAYER_NAME)

    # The smoke detector block is always defined, as before BIM-120.
    _ensure_block(doc, DEFAULT_DEVICE_TYPE)

    msp = doc.modelspace()
    for device in devices:
        x, y, device_type = device[0], device[1], device[2]
        rule_code = device[3] if len(device) > 3 else None
        layer = device_layer(device_type)
        _ensure_layer(doc, layer)
        block_ref = msp.add_blockref(
            _ensure_block(doc, device_type),
            insert=(float(x), float(y)),
            dxfattribs={"layer": layer},
        )
        if rule_code:
            if RULE_XDATA_APPID not in doc.appids:
                doc.appids.add(RULE_XDATA_APPID)
            block_ref.set_xdata(
                RULE_XDATA_APPID, [(1000, "rule_id"), (1000, str(rule_code))]
            )

    out_p = Path(output_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    doc.saveas(str(out_p))


def add_sensors_to_dxf(
    input_path: Path,
    output_path: Path,
    sensor_coords: list[tuple[float, float]],
) -> None:
    """Add smoke detectors at the given (x, y) coordinates.

    Kept for existing callers; see add_devices_to_dxf for typed devices.
    """
    add_devices_to_dxf(
        input_path,
        output_path,
        [(x, y, DEFAULT_DEVICE_TYPE) for x, y in sensor_coords],
    )

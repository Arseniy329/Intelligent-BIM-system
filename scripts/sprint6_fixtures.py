"""Local synthetic fixtures. Run from repo root with the API environment."""
import json
from pathlib import Path

import ezdxf

out = Path("tmp/sprint6")
out.mkdir(parents=True, exist_ok=True)


def drawing():
    doc = ezdxf.new("R2010")
    doc.units = 4
    return doc


def generate():
    for name, layer in [("simple", "FIRE_ROOMS"), ("unknown", "SURVEY_42"),
                        ("empty", "0"), ("existing", "FIRE_ROOMS")]:
        doc = drawing()
        model = doc.modelspace()
        if layer != "0":
            doc.layers.add(layer)
            model.add_lwpolyline([(0, 0), (4000, 0), (4000, 4000), (0, 4000)],
                                 close=True, dxfattribs={"layer": layer})
        else:
            model.add_line((0, 0), (500, 100))
        if name == "existing":
            doc.layers.add("FIRE_DEVICES")
            doc.blocks.new("SMOKE").add_circle((0, 0), 100)
            model.add_blockref("SMOKE", (2000, 2000), dxfattribs={"layer": "FIRE_DEVICES"})
        doc.saveas(out / f"{name}.dxf")
    (out / "corrupt.dxf").write_bytes(b"0\nSECTION\n2\nENTITIES\n0\nLINE\n10\nbroken")
    doc = drawing()
    doc.layers.add("FIRE_ROOMS")
    model = doc.modelspace()
    rooms, devices = [], []
    kinds = ["smoke_detector", "heat_detector", "sounder", "manual_call_point", "facp"]
    for i in range(144):
        x, y = i % 16 * 5000, i // 16 * 5000
        points = [(x, y), (x+4500, y), (x+4500, y+4000), (x, y+4000)]
        model.add_lwpolyline(points, close=True, dxfattribs={"layer": "FIRE_ROOMS"})
        rooms.append(dict(id=str(i), drawingId="perf", name=f"R{i}", area=18,
                          polygon=[dict(x=a, y=b) for a, b in points]))
        for j in range(2):
            devices.append(dict(id=f"{i}-{j}", drawingId="perf", roomId=str(i),
                                type=kinds[(i+j) % len(kinds)], layer="FIRE_DEVICES",
                                position=dict(x=x+1100+2200*j, y=y+1900)))
        for j in range(128):
            a, b = x+250*(j % 16), y+450*(j // 16)
            model.add_line((a, b), (a+175, b+300))
    doc.saveas(out / "perf.dxf")
    (out / "perf.json").write_text(json.dumps(dict(rooms=rooms, devices=devices)), encoding="utf8")
    for name in ("simple", "unknown", "existing", "empty", "perf"):
        assert not ezdxf.readfile(out / f"{name}.dxf").audit().has_errors


if __name__ == "__main__":
    generate()

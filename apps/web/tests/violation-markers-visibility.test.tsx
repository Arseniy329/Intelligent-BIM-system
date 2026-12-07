// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device, Finding } from "@bim/contracts";
import DrawingCanvas from "@/components/drawing/drawing-canvas";
import { DrawingOverlay } from "@/components/drawing/drawing-overlay";
import { FindingsOverlay } from "@/components/drawing/findings-overlay";
import { INITIAL_PLAN_LAYERS } from "@/components/drawing/plan-layers";
import { DEMO_RESULT } from "@/lib/drawing/demo-drawing";
import { PLAN_MARKER_LAYOUT, placeViolationBadgeGroup } from "@/lib/drawing/marker-layout";
import type { DrawingViewportController } from "@/lib/drawing/viewer-adapter";

const { mockAdapter } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let scale = 0.05;
  return {
    mockAdapter: {
      load: vi.fn().mockImplementation(async () => { scale = 0.05; }),
      dispose: vi.fn(),
      getViewport: () => ({ width: 800 / scale, center: { x: 4500, y: 4500 } }),
      zoomBy: (factor: number) => {
        scale *= factor;
        listeners.forEach((listener) => listener());
      },
      fitToDrawing: () => {
        scale = 0.05;
        listeners.forEach((listener) => listener());
      },
      worldToScreen: (point: { x: number; y: number }) => ({
        x: point.x * scale + 40,
        y: 500 - point.y * scale,
      }),
      screenToWorld: (point: { x: number; y: number }) => ({
        x: (point.x - 40) / scale,
        y: (500 - point.y) / scale,
      }),
      subscribeViewportChange: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
});

vi.mock("@/lib/drawing/viewer-adapter", () => ({
  createDrawingViewerAdapter: () => mockAdapter,
}));

function makeController(scale = 0.05): DrawingViewportController {
  return {
    worldToScreen: (point) => ({ x: point.x * scale + 40, y: 500 - point.y * scale }),
    screenToWorld: (point) => ({ x: (point.x - 40) / scale, y: (500 - point.y) / scale }),
    getViewport: () => ({ center: { x: 4500, y: 4500 }, width: 800 / scale }),
    subscribeViewportChange: () => () => {},
    fitToDrawing: vi.fn(),
    zoomBy: vi.fn(),
    focusPoint: vi.fn(),
  };
}

function makeDeviceFinding(device: Device, id: string, severity: Finding["severity"], message: string): Finding {
  return {
    id,
    drawingId: device.drawingId,
    roomId: device.roomId,
    deviceId: device.id,
    ruleId: "rule-1",
    severity,
    message,
    document: "ДБН В.2.5-56",
    clause: "7.2",
    ruleStatus: "verified",
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("marker layout & z-index hierarchy", () => {
  it("enforces strict z-index order so device markers always paint above violation overlays", () => {
    const { zIndex } = PLAN_MARKER_LAYOUT;
    expect(zIndex.rooms).toBeLessThan(zIndex.findingGeometry);
    expect(zIndex.findingGeometry).toBeLessThan(zIndex.violationBadges);
    expect(zIndex.violationBadges).toBeLessThan(zIndex.deviceMarkers);
    expect(zIndex.deviceMarkers).toBeLessThan(zIndex.editOverlay);
    expect(zIndex.editOverlay).toBeLessThan(zIndex.tooltips);
  });

  it("places device violation badges outside both the device halo and circular hit target", () => {
    const deviceCenter = { x: 200, y: 150 };
    const placed = placeViolationBadgeGroup(deviceCenter, true);
    expect(placed).toEqual({
      x: 200 + PLAN_MARKER_LAYOUT.violationOffsetXPx,
      y: 150 - PLAN_MARKER_LAYOUT.violationOffsetYPx,
      anchor: "device",
    });

    // Bottom-left corner sits at (placed.x, placed.y); pill semicircle center is shifted by +r, -r.
    const badgeRadius = PLAN_MARKER_LAYOUT.violationBadgeHeightPx / 2;
    const badgeCenterX = placed.x + badgeRadius;
    const badgeCenterY = placed.y - badgeRadius;
    const centerDistance = Math.hypot(badgeCenterX - deviceCenter.x, badgeCenterY - deviceCenter.y);
    const minNonOverlappingDistance = PLAN_MARKER_LAYOUT.deviceHitTargetPx / 2 + badgeRadius;
    expect(centerDistance).toBeGreaterThan(minNonOverlappingDistance);
  });

  it("shifts room-level findings away from nearby devices while keeping open room findings centered", () => {
    const devices = [{ x: 100, y: 100 }];
    const nearDevice = placeViolationBadgeGroup({ x: 108, y: 94 }, false, devices);
    expect(nearDevice).toEqual({
      x: 100 + PLAN_MARKER_LAYOUT.violationOffsetXPx,
      y: 100 - PLAN_MARKER_LAYOUT.violationOffsetYPx,
      anchor: "device-nearby",
    });

    const clearRoom = placeViolationBadgeGroup({ x: 300, y: 260 }, false, devices);
    expect(clearRoom).toEqual({ x: 300, y: 260, anchor: "room" });
  });
});

describe("device & violation marker visibility across all device categories", () => {
  const allCategoryFindings: Finding[] = [
    makeDeviceFinding(DEMO_RESULT.devices[0], "f-smoke", "critical", "Порушення для димового сповіщувача"),
    makeDeviceFinding(DEMO_RESULT.devices[1], "f-heat", "warning", "Порушення для теплового сповіщувача"),
    makeDeviceFinding(DEMO_RESULT.devices[2], "f-manual", "critical", "Порушення для ручного сповіщувача"),
    makeDeviceFinding(DEMO_RESULT.devices[3], "f-sounder", "warning", "Порушення для оповіщувача"),
  ];

  it("renders smoke, heat, manual call point, and sounder with contrast halos and offset compact violation badges", async () => {
    const onSelectDevice = vi.fn();
    const onSelectFinding = vi.fn();

    const { container } = render(
      <DrawingCanvas
        url="fixture.dxf"
        onRetry={() => {}}
        rooms={DEMO_RESULT.rooms}
        devices={DEMO_RESULT.devices}
        findings={allCategoryFindings}
        layers={{ ...INITIAL_PLAN_LAYERS, findings: true }}
        mode="devices"
        onSelectDevice={onSelectDevice}
        onSelectFinding={onSelectFinding}
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Збільшити масштаб" })).toBeEnabled());

    const findingsOverlay = container.querySelector("[data-findings-overlay]") as HTMLElement;
    const drawingOverlay = container.querySelector("[data-drawing-overlay]") as HTMLElement;
    expect(findingsOverlay).toBeInTheDocument();
    expect(drawingOverlay).toBeInTheDocument();

    // DOM paint order: FindingsOverlay precedes DrawingOverlay; CSS z-index tokens keep devices above badges.
    expect(Boolean(findingsOverlay.compareDocumentPosition(drawingOverlay) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Number(drawingOverlay.style.getPropertyValue("--z-device-markers"))).toBeGreaterThan(
      Number(findingsOverlay.style.getPropertyValue("--z-violation-badges")),
    );

    for (let i = 0; i < DEMO_RESULT.devices.length; i++) {
      const device = DEMO_RESULT.devices[i];
      const finding = allCategoryFindings[i];

      const deviceButton = container.querySelector(`[data-device-id="${device.id}"]`) as HTMLElement;
      expect(deviceButton).toBeInTheDocument();
      expect(deviceButton).toHaveAttribute("data-device-type", device.type);
      expect(deviceButton.querySelector("[data-device-halo]")).toBeInTheDocument();
      expect(deviceButton.querySelector(`[data-device-symbol="${device.type}"]`)).toBeInTheDocument();

      const deviceLeft = parseFloat(deviceButton.style.left);
      const deviceTop = parseFloat(deviceButton.style.top);

      const findingButton = container.querySelector(`[data-finding-marker="${finding.id}"]`) as HTMLElement;
      expect(findingButton).toBeInTheDocument();
      expect(findingButton).toHaveAttribute("title", finding.message);

      const group = findingButton.closest("[data-finding-group]") as HTMLElement;
      expect(group).toHaveAttribute("data-anchor", "device");
      expect(parseFloat(group.style.left)).toBeCloseTo(deviceLeft + PLAN_MARKER_LAYOUT.violationOffsetXPx, 3);
      expect(parseFloat(group.style.top)).toBeCloseTo(deviceTop - PLAN_MARKER_LAYOUT.violationOffsetYPx, 3);

      // Compact critical icon check
      if (finding.severity === "critical") {
        const icon = findingButton.querySelector("img");
        expect(icon).toHaveAttribute("width", String(PLAN_MARKER_LAYOUT.violationIconSizePx));
        expect(icon).toHaveAttribute("height", String(PLAN_MARKER_LAYOUT.violationIconSizePx));
      }
    }

    // Both device interaction/tooltip and violation click remain independently usable.
    const smokeButton = container.querySelector('[data-device-id="demo-smoke"]') as HTMLElement;
    fireEvent.pointerEnter(smokeButton);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Димовий сповіщувач");
    fireEvent.click(smokeButton);
    expect(onSelectDevice).toHaveBeenCalledWith("demo-smoke");

    const smokeFindingButton = container.querySelector('[data-finding-marker="f-smoke"]') as HTMLElement;
    fireEvent.click(smokeFindingButton);
    expect(onSelectFinding).toHaveBeenCalledWith(allCategoryFindings[0]);
  });

  it("maintains consistent top-right screen-space offset across overview and zoomed-in scales", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const smoke = DEMO_RESULT.devices[0];
    const finding = allCategoryFindings[0];

    for (const scale of [0.02, 0.05, 0.2]) {
      const controller = makeController(scale);
      const { container, unmount } = render(
        <>
          <FindingsOverlay controller={controller} findings={[finding]} rooms={DEMO_RESULT.rooms} devices={[smoke]} />
          <DrawingOverlay controller={controller} rooms={DEMO_RESULT.rooms} devices={[smoke]} showRooms showDevices />
        </>,
      );

      const deviceButton = container.querySelector(`[data-device-id="${smoke.id}"]`) as HTMLElement;
      const findingGroup = container.querySelector("[data-finding-group]") as HTMLElement;

      const dx = parseFloat(findingGroup.style.left) - parseFloat(deviceButton.style.left);
      const dy = parseFloat(deviceButton.style.top) - parseFloat(findingGroup.style.top);
      expect(dx).toBeCloseTo(PLAN_MARKER_LAYOUT.violationOffsetXPx, 3);
      expect(dy).toBeCloseTo(PLAN_MARKER_LAYOUT.violationOffsetYPx, 3);
      unmount();
    }
  });

  it("keeps multiple violations on a single device offset in one corner group and individually selectable", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const heat = DEMO_RESULT.devices[1];
    const first = makeDeviceFinding(heat, "f-heat-1", "critical", "Перше порушення теплового");
    const second = makeDeviceFinding(heat, "f-heat-2", "warning", "Друге порушення теплового");
    const onSelect = vi.fn();
    const controller = makeController(0.05);

    const { container } = render(
      <FindingsOverlay controller={controller} findings={[first, second]} rooms={DEMO_RESULT.rooms} devices={[heat]} onSelect={onSelect} />,
    );

    const groups = container.querySelectorAll("[data-finding-group]");
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveAttribute("data-anchor", "device");

    const screenPoint = controller.worldToScreen(heat.position);
    expect(parseFloat((groups[0] as HTMLElement).style.left)).toBeCloseTo(screenPoint.x + PLAN_MARKER_LAYOUT.violationOffsetXPx, 3);
    expect(parseFloat((groups[0] as HTMLElement).style.top)).toBeCloseTo(screenPoint.y - PLAN_MARKER_LAYOUT.violationOffsetYPx, 3);

    fireEvent.click(container.querySelector('[data-finding-marker="f-heat-1"]')!);
    fireEvent.click(container.querySelector('[data-finding-marker="f-heat-2"]')!);
    expect(onSelect).toHaveBeenNthCalledWith(1, first);
    expect(onSelect).toHaveBeenNthCalledWith(2, second);
  });
});

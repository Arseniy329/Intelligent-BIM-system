// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device, Finding, Room } from "@bim/contracts";
import DrawingCanvas from "@/components/drawing/drawing-canvas";
import { DrawingOverlay } from "@/components/drawing/drawing-overlay";
import { FindingsOverlay } from "@/components/drawing/findings-overlay";
import { INITIAL_PLAN_LAYERS } from "@/components/drawing/plan-layers";
import { DEMO_RESULT } from "@/lib/drawing/demo-drawing";
import {
  PLAN_MARKER_LAYOUT,
  estimateViolationGroupSize,
  isAnchorWithinViewport,
  placeViolationBadgeGroup,
  resolveFindingAnchor,
} from "@/lib/drawing/marker-layout";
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

describe("marker layout, anchor merging & edge-aware placement", () => {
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
    const placed = placeViolationBadgeGroup(deviceCenter, "device", {
      bounds: { width: 800, height: 500 },
      groupSize: estimateViolationGroupSize([1]),
    });
    expect(placed).toEqual({
      x: 200 + PLAN_MARKER_LAYOUT.violationOffsetXPx,
      y: 150 - PLAN_MARKER_LAYOUT.violationOffsetYPx,
      anchor: "device",
      corner: "top-right",
    });

    // Bottom-left corner sits at (placed.x, placed.y); pill semicircle center is shifted by +r, -r.
    expect(placed).not.toBeNull();
    const badgeRadius = PLAN_MARKER_LAYOUT.violationBadgeHeightPx / 2;
    const badgeCenterX = placed!.x + badgeRadius;
    const badgeCenterY = placed!.y - badgeRadius;
    const centerDistance = Math.hypot(badgeCenterX - deviceCenter.x, badgeCenterY - deviceCenter.y);
    const minNonOverlappingDistance = PLAN_MARKER_LAYOUT.deviceHitTargetPx / 2 + badgeRadius;
    expect(centerDistance).toBeGreaterThan(minNonOverlappingDistance);
  });

  it("flips horizontally to top-left when a device is near the right edge of the container", () => {
    const bounds = { width: 800, height: 500 };
    const groupSize = estimateViolationGroupSize([1]);
    // Device 5px from right edge
    const placed = placeViolationBadgeGroup({ x: 795, y: 250 }, "device", { bounds, groupSize });

    expect(placed).toEqual({
      x: 795 - PLAN_MARKER_LAYOUT.violationOffsetXPx,
      y: 250 - PLAN_MARKER_LAYOUT.violationOffsetYPx,
      anchor: "device",
      corner: "top-left",
    });
    // Full group fits strictly inside [edgePadding, width - edgePadding]
    expect(placed!.x - groupSize.width).toBeGreaterThanOrEqual(PLAN_MARKER_LAYOUT.violationEdgePaddingPx);
    expect(placed!.x).toBeLessThanOrEqual(bounds.width - PLAN_MARKER_LAYOUT.violationEdgePaddingPx);
  });

  it("flips vertically to bottom-right near the top edge and bottom-left near the top-right corner", () => {
    const bounds = { width: 800, height: 500 };
    const groupSize = estimateViolationGroupSize([1, 2]);

    const nearTop = placeViolationBadgeGroup({ x: 300, y: 12 }, "device", { bounds, groupSize });
    expect(nearTop).not.toBeNull();
    expect(nearTop!.corner).toBe("bottom-right");
    expect(nearTop!.y).toBe(12 + PLAN_MARKER_LAYOUT.violationOffsetYPx);

    const nearTopRight = placeViolationBadgeGroup({ x: 795, y: 12 }, "device", { bounds, groupSize });
    expect(nearTopRight).not.toBeNull();
    expect(nearTopRight!.corner).toBe("bottom-left");
    expect(nearTopRight!.x).toBe(795 - PLAN_MARKER_LAYOUT.violationOffsetXPx);
    expect(nearTopRight!.y).toBe(12 + PLAN_MARKER_LAYOUT.violationOffsetYPx);
    expect(nearTopRight!.x - groupSize.width).toBeGreaterThanOrEqual(PLAN_MARKER_LAYOUT.violationEdgePaddingPx);
    expect(nearTopRight!.y + groupSize.height).toBeLessThanOrEqual(bounds.height - PLAN_MARKER_LAYOUT.violationEdgePaddingPx);
  });

  it("culls anchors outside the visible viewport plus tolerance instead of clamping them onto the frame", () => {
    const bounds = { width: 800, height: 500 };
    const groupSize = estimateViolationGroupSize([1]);
    const tol = PLAN_MARKER_LAYOUT.viewportCullTolerancePx;

    // Visible edge device (5px inside right border) and border-straddling anchor within tolerance are retained.
    expect(isAnchorWithinViewport({ x: 795, y: 240 }, bounds)).toBe(true);
    expect(isAnchorWithinViewport({ x: bounds.width + tol, y: 240 }, bounds)).toBe(true);
    expect(placeViolationBadgeGroup({ x: 795, y: 240 }, "device", { bounds, groupSize })).not.toBeNull();

    // Panned/off-screen devices beyond tolerance return null (never clamped onto the frame).
    for (const offscreen of [
      { x: bounds.width + tol + 1, y: 240 },
      { x: 1150, y: 240 },
      { x: -tol - 1, y: 240 },
      { x: 400, y: bounds.height + tol + 1 },
      { x: 400, y: -tol - 1 },
    ]) {
      expect(isAnchorWithinViewport(offscreen, bounds)).toBe(false);
      expect(placeViolationBadgeGroup(offscreen, "device", { bounds, groupSize })).toBeNull();
      expect(placeViolationBadgeGroup(offscreen, "room", { bounds, groupSize })).toBeNull();
    }
  });

  it("resolves a device finding and a nearby room finding to the exact same canonical anchor key", () => {
    const devices = [{ id: "dev-1", point: { x: 100, y: 100 } }];
    const deviceAnchor = resolveFindingAnchor({ x: 100, y: 100 }, { x: 1000, y: 1000 }, "dev-1", devices);
    const nearbyRoomAnchor = resolveFindingAnchor({ x: 108, y: 94 }, { x: 1160, y: 1120 }, undefined, devices);
    const distantRoomAnchor = resolveFindingAnchor({ x: 300, y: 260 }, { x: 5000, y: 4000 }, undefined, devices);

    expect(deviceAnchor.key).toBe("device:dev-1");
    expect(nearbyRoomAnchor.key).toBe("device:dev-1");
    expect(nearbyRoomAnchor.point).toEqual({ x: 100, y: 100 });
    expect(nearbyRoomAnchor.anchor).toBe("device-nearby");
    expect(distantRoomAnchor.key).toBe("room:5000:4000");
    expect(distantRoomAnchor.anchor).toBe("room");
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
      expect(group).toHaveAttribute("data-placement", "top-right");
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

  it("merges a device finding and a nearby room finding from different points into one non-overlapping group", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const room: Room = {
      id: "room-merged",
      drawingId: "d1",
      name: "Кабінет",
      type: "office",
      height: 3,
      area: 20,
      // Center is (200, 200) in world/screen coordinates
      polygon: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 300 }, { x: 100, y: 300 }],
    };
    const device: Device = {
      id: "dev-merged",
      drawingId: "d1",
      roomId: room.id,
      type: "smoke_detector",
      // 10px away from room center -> different initial coordinates, within deviceCollisionRadiusPx
      position: { x: 208, y: 194 },
      layer: "FIRE_DEVICES",
    };
    const deviceFinding = makeDeviceFinding(device, "f-device", "critical", "Порушення приладу");
    const roomFinding: Finding = {
      id: "f-room",
      drawingId: "d1",
      roomId: room.id,
      deviceId: null,
      ruleId: "rule-2",
      severity: "warning",
      message: "Порушення приміщення поруч із приладом",
      document: "ДБН В.2.5-56",
      clause: "7.3",
      ruleStatus: "verified",
    };

    const controller: DrawingViewportController = {
      worldToScreen: (p) => p,
      screenToWorld: (p) => p,
      getViewport: () => ({ center: { x: 400, y: 250 }, width: 800 }),
      subscribeViewportChange: () => () => {},
      fitToDrawing: vi.fn(),
      zoomBy: vi.fn(),
      focusPoint: vi.fn(),
    };
    const onSelect = vi.fn();

    const { container } = render(
      <FindingsOverlay
        controller={controller}
        findings={[roomFinding, deviceFinding]}
        rooms={[room]}
        devices={[device]}
        onSelect={onSelect}
      />,
    );

    // Must be merged into ONE group, not two overlapping groups at the same coordinates!
    const groups = container.querySelectorAll("[data-finding-group]");
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveAttribute("data-anchor", "device");

    const buttons = groups[0].querySelectorAll("button[data-finding-marker]");
    expect(buttons).toHaveLength(2);

    fireEvent.click(container.querySelector('[data-finding-marker="f-room"]')!);
    fireEvent.click(container.querySelector('[data-finding-marker="f-device"]')!);
    expect(onSelect).toHaveBeenNthCalledWith(1, roomFinding);
    expect(onSelect).toHaveBeenNthCalledWith(2, deviceFinding);
  });

  it("flips a near-right-edge device's violation group to top-left and culls off-viewport devices", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const edgeDevice: Device = {
      id: "dev-edge",
      drawingId: "d1",
      roomId: null,
      type: "heat_detector",
      position: { x: 795, y: 240 },
      layer: "FIRE_DEVICES",
    };
    const offscreenDevice: Device = {
      id: "dev-offscreen",
      drawingId: "d1",
      roomId: null,
      type: "smoke_detector",
      // Far off the right edge at the exact same height as edgeDevice
      position: { x: 1150, y: 240 },
      layer: "FIRE_DEVICES",
    };
    const edgeFinding = makeDeviceFinding(edgeDevice, "f-edge", "critical", "Порушення біля правого краю");
    const offscreenFinding = makeDeviceFinding(offscreenDevice, "f-offscreen", "critical", "Порушення поза областю перегляду");
    const controller: DrawingViewportController = {
      worldToScreen: (p) => p,
      screenToWorld: (p) => p,
      getViewport: () => ({ center: { x: 400, y: 250 }, width: 800 }),
      subscribeViewportChange: () => () => {},
      fitToDrawing: vi.fn(),
      zoomBy: vi.fn(),
      focusPoint: vi.fn(),
    };

    const prevWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const prevHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 800 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 500 });
    try {
      const { container } = render(
        <FindingsOverlay
          controller={controller}
          findings={[edgeFinding, offscreenFinding]}
          rooms={[]}
          devices={[edgeDevice, offscreenDevice]}
        />,
      );
      const groups = container.querySelectorAll("[data-finding-group]");
      expect(groups).toHaveLength(1);
      const group = groups[0] as HTMLElement;
      expect(group).toHaveAttribute("data-placement", "top-left");
      expect(parseFloat(group.style.left)).toBeCloseTo(795 - PLAN_MARKER_LAYOUT.violationOffsetXPx, 3);
      expect(parseFloat(group.style.top)).toBeCloseTo(240 - PLAN_MARKER_LAYOUT.violationOffsetYPx, 3);
      expect(container.querySelector('[data-finding-marker="f-edge"]')).toBeInTheDocument();
      expect(container.querySelector('[data-finding-marker="f-offscreen"]')).not.toBeInTheDocument();
    } finally {
      if (prevWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", prevWidth);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
      if (prevHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", prevHeight);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
    }
  });
});

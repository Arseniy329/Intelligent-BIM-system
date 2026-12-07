"use client";

import { useMemo, useState, type CSSProperties } from "react";
import type { Device, Finding, Room } from "@bim/contracts";
import type { DrawingViewportController } from "@/lib/drawing/viewer-adapter";
import tokens from "../../../../tokens.json";
import { DrawingOverlay } from "./drawing-overlay";
import { FindingsOverlay } from "./findings-overlay";
import styles from "./drawing-viewer.module.css";

const HARNESS_WIDTH = 800;
const HARNESS_HEIGHT = 500;
const DRAWING_ID = "harness-violation-markers";

const HARNESS_ROOMS: Room[] = [
  {
    id: "room-merged",
    drawingId: DRAWING_ID,
    name: "Кабінет 101",
    type: "office",
    height: 3,
    area: 20,
    // Scanline center is (200, 200) — 10px from dev-merged at (208, 194)
    polygon: [
      { x: 80, y: 100 },
      { x: 320, y: 100 },
      { x: 320, y: 300 },
      { x: 80, y: 300 },
    ],
  },
  {
    id: "room-right",
    drawingId: DRAWING_ID,
    name: "Коридор біля краю",
    type: "corridor",
    height: 3,
    area: 24,
    polygon: [
      { x: 380, y: 40 },
      { x: 798, y: 40 },
      { x: 798, y: 420 },
      { x: 380, y: 420 },
    ],
  },
];

const HARNESS_DEVICES: Device[] = [
  {
    id: "dev-merged",
    drawingId: DRAWING_ID,
    roomId: "room-merged",
    type: "smoke_detector",
    position: { x: 208, y: 194 },
    layer: "FIRE_DEVICES",
  },
  {
    id: "dev-right-edge",
    drawingId: DRAWING_ID,
    roomId: "room-right",
    type: "heat_detector",
    // 5px from the clipped right edge (width = 800)
    position: { x: 795, y: 240 },
    layer: "FIRE_DEVICES",
  },
  {
    id: "dev-top-right",
    drawingId: DRAWING_ID,
    roomId: "room-right",
    type: "manual_call_point",
    // 5px from right edge, 14px from top edge
    position: { x: 795, y: 14 },
    layer: "FIRE_DEVICES",
  },
  {
    id: "dev-sounder",
    drawingId: DRAWING_ID,
    roomId: "room-right",
    type: "sounder",
    position: { x: 520, y: 260 },
    layer: "FIRE_DEVICES",
  },
  {
    id: "dev-offscreen-right",
    drawingId: DRAWING_ID,
    roomId: null,
    type: "smoke_detector",
    // Far outside the 800x500 viewport on the same Y as dev-right-edge (simulates panned plan)
    position: { x: 1150, y: 240 },
    layer: "FIRE_DEVICES",
  },
  {
    id: "dev-offscreen-bottom",
    drawingId: DRAWING_ID,
    roomId: null,
    type: "heat_detector",
    // Far below the 800x500 viewport
    position: { x: 400, y: 760 },
    layer: "FIRE_DEVICES",
  },
];

const HARNESS_FINDINGS: Finding[] = [
  {
    id: "f-merged-room",
    drawingId: DRAWING_ID,
    roomId: "room-merged",
    deviceId: null,
    ruleId: "rule-room-1",
    severity: "warning",
    message: "Кімнатне порушення поруч із приладом",
    document: "ДБН В.2.5-56",
    clause: "7.1",
    ruleStatus: "verified",
  },
  {
    id: "f-merged-device",
    drawingId: DRAWING_ID,
    roomId: "room-merged",
    deviceId: "dev-merged",
    ruleId: "rule-dev-1",
    severity: "critical",
    message: "Приладове порушення на тому самому приладі",
    document: "ДБН В.2.5-56",
    clause: "7.2",
    ruleStatus: "verified",
  },
  {
    id: "f-right-edge",
    drawingId: DRAWING_ID,
    roomId: "room-right",
    deviceId: "dev-right-edge",
    ruleId: "rule-edge-1",
    severity: "critical",
    message: "Порушення біля правого краю",
    document: "ДБН В.2.5-56",
    clause: "7.3",
    ruleStatus: "verified",
  },
  {
    id: "f-top-right",
    drawingId: DRAWING_ID,
    roomId: "room-right",
    deviceId: "dev-top-right",
    ruleId: "rule-edge-2",
    severity: "warning",
    message: "Порушення у верхньому правому куті",
    document: "ДБН В.2.5-56",
    clause: "7.4",
    ruleStatus: "verified",
  },
  {
    id: "f-sounder",
    drawingId: DRAWING_ID,
    roomId: "room-right",
    deviceId: "dev-sounder",
    ruleId: "rule-sounder-1",
    severity: "critical",
    message: "Порушення оповіщувача",
    document: "ДБН В.2.5-56",
    clause: "7.5",
    ruleStatus: "verified",
  },
  {
    id: "f-offscreen-right",
    drawingId: DRAWING_ID,
    roomId: null,
    deviceId: "dev-offscreen-right",
    ruleId: "rule-offscreen-1",
    severity: "critical",
    message: "Порушення приладу поза правим краєм viewport",
    document: "ДБН В.2.5-56",
    clause: "7.6",
    ruleStatus: "verified",
  },
  {
    id: "f-offscreen-bottom",
    drawingId: DRAWING_ID,
    roomId: null,
    deviceId: "dev-offscreen-bottom",
    ruleId: "rule-offscreen-2",
    severity: "warning",
    message: "Порушення приладу поза нижнім краєм viewport",
    document: "ДБН В.2.5-56",
    clause: "7.7",
    ruleStatus: "verified",
  },
];

const viewerTheme = {
  "--viewer-border": tokens.color.border.default,
  "--viewer-control-border": tokens.color.neutral["300"],
  "--viewer-text": tokens.color.text.primary,
  "--viewer-muted": tokens.color.text.secondary,
  "--viewer-surface": tokens.color.surface.default,
  "--viewer-background": tokens.color.plan.background,
  "--viewer-hover": tokens.color.surface.subtle,
  "--viewer-focus": tokens.color.border.focus,
} as CSSProperties;

export function ViolationMarkersHarness() {
  const [selectedFinding, setSelectedFinding] = useState<Finding | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);

  const controller = useMemo<DrawingViewportController>(
    () => ({
      worldToScreen: (point) => point,
      screenToWorld: (point) => point,
      getViewport: () => ({ center: { x: HARNESS_WIDTH / 2, y: HARNESS_HEIGHT / 2 }, width: HARNESS_WIDTH }),
      subscribeViewportChange: () => () => {},
      fitToDrawing: () => {},
      zoomBy: () => {},
      focusPoint: () => {},
    }),
    [],
  );

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Тестовий стенд маркерів порушень</h1>
      <div className="flex flex-wrap gap-6 text-sm">
        <p data-testid="selected-finding">
          Вибране порушення: {selectedFinding ? `${selectedFinding.id} — ${selectedFinding.message}` : "немає"}
        </p>
        <p data-testid="selected-device">Вибраний прилад: {selectedDeviceId ?? "немає"}</p>
        <p data-testid="selected-room">Вибране приміщення: {selectedRoomId ?? "немає"}</p>
      </div>
      <section className={styles.viewer} style={{ ...viewerTheme, width: HARNESS_WIDTH + 2 }} aria-label="Стенд плану">
        <div
          className={styles.stage}
          data-testid="harness-stage"
          style={{ width: HARNESS_WIDTH, height: HARNESS_HEIGHT }}
        >
          <FindingsOverlay
            controller={controller}
            findings={HARNESS_FINDINGS}
            rooms={HARNESS_ROOMS}
            devices={HARNESS_DEVICES}
            selectedId={selectedFinding?.id ?? null}
            onSelect={setSelectedFinding}
          />
          <DrawingOverlay
            controller={controller}
            rooms={HARNESS_ROOMS}
            devices={HARNESS_DEVICES}
            showRooms
            showDevices
            selectedRoomId={selectedRoomId}
            selectedDeviceId={selectedDeviceId}
            onSelectRoom={setSelectedRoomId}
            onSelectDevice={setSelectedDeviceId}
          />
        </div>
      </section>
    </div>
  );
}

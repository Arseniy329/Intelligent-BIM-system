"use client";

import Image from "next/image";
import { useEffect, useState, type CSSProperties } from "react";
import type { Device, Finding, Room } from "@bim/contracts";
import type { DrawingViewportController } from "@/lib/drawing/viewer-adapter";
import { isFinitePoint, observeOverlayViewport, projectDevice, projectRoom } from "@/lib/drawing/overlay-geometry";
import { FINDING_LABELS, findingTarget } from "@/lib/drawing/findings";
import { PLAN_MARKER_LAYOUT, placeViolationBadgeGroup } from "@/lib/drawing/marker-layout";
import tokens from "../../../../tokens.json";
import styles from "./findings-panel.module.css";

const findingsOverlayTheme = {
  "--z-finding-geometry": String(PLAN_MARKER_LAYOUT.zIndex.findingGeometry),
  "--z-violation-badges": String(PLAN_MARKER_LAYOUT.zIndex.violationBadges),
  "--violation-badge-height": `${PLAN_MARKER_LAYOUT.violationBadgeHeightPx}px`,
  "--violation-badge-min-width": `${PLAN_MARKER_LAYOUT.violationBadgeMinWidthPx}px`,
  "--violation-outline": tokens.color.plan.markerOutline,
} as CSSProperties;

export function FindingsOverlay({ controller, findings, rooms, devices, selectedId, onSelect, blocked }: {
  controller: DrawingViewportController; findings: Finding[]; rooms: Room[]; devices: Device[];
  selectedId?: string | null; onSelect?: (finding: Finding) => void; blocked?: boolean;
}) {
  const [, redraw] = useState(0);
  useEffect(() => observeOverlayViewport(controller, () => redraw(value => value + 1)), [controller]);
  const projectedDevices = devices.flatMap(device => {
    const point = projectDevice(device, controller);
    return point ? [point] : [];
  });
  const targets = findings.flatMap((finding, index) => {
    const target = findingTarget(finding, rooms, devices);
    if (!target) return [];
    const screen = controller.worldToScreen(target.point);
    return isFinitePoint(screen) ? [{ finding, target, screen, index }] : [];
  });
  const groups = new Map<string, typeof targets>();
  for (const item of targets) {
    const key = `${item.target.point.x}:${item.target.point.y}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return <div className={styles.overlay} style={findingsOverlayTheme} data-findings-overlay="" aria-label="Порушення на плані">
    <svg className={styles.geometry} aria-hidden="true">
      {targets.map(({ finding, target, screen }) => {
        const color = finding.severity === "critical" ? "#dc2626" : "#f59e0b";
        const selected = finding.id === selectedId;
        const points = target.room ? projectRoom(target.room, controller) : null;
        return points ? <polygon key={finding.id} points={points.map(p => `${p.x},${p.y}`).join(" ")} fill={color} fillOpacity={selected ? .12 : .04} stroke={selected ? "#2563eb" : color} strokeWidth={selected ? 3 : 1} /> :
          <circle key={finding.id} cx={screen.x} cy={screen.y} r={selected ? PLAN_MARKER_LAYOUT.findingCircleSelectedRadiusPx : PLAN_MARKER_LAYOUT.findingCircleRadiusPx} fill={color} fillOpacity={selected ? ".14" : ".08"} stroke={selected ? "#2563eb" : color} strokeWidth={selected ? 2.5 : 1.5} />;
      })}
    </svg>
    {[...groups].map(([key, items]) => {
      const hasDeviceTarget = items.some(item => Boolean(item.target.device));
      const placement = placeViolationBadgeGroup(items[0].screen, hasDeviceTarget, projectedDevices);
      return <div className={styles.group} key={key} data-finding-group="" data-anchor={placement.anchor} style={{ left: placement.x, top: placement.y }}>
        {items.map(({ finding, index }) => <button key={finding.id} type="button" className={styles.marker} data-finding-marker={finding.id} data-severity={finding.severity}
          disabled={blocked} aria-pressed={finding.id === selectedId} aria-label={`${FINDING_LABELS[finding.severity]} на плані: ${finding.message}`} title={finding.message} onClick={() => onSelect?.(finding)}>
          {finding.severity === "critical" ? <Image src="/design/bim-107/violation.svg" alt="" width={PLAN_MARKER_LAYOUT.violationIconSizePx} height={PLAN_MARKER_LAYOUT.violationIconSizePx} unoptimized /> : <span aria-hidden="true">{finding.severity === "insufficient_data" ? "?" : "!"}</span>}
          <span>{index + 1}</span>
        </button>)}
      </div>;
    })}
  </div>;
}

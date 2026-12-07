"use client";

import Image from "next/image";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Device, Finding, Room } from "@bim/contracts";
import type { DrawingViewportController } from "@/lib/drawing/viewer-adapter";
import { isFinitePoint, observeOverlayViewport, projectDevice, projectRoom } from "@/lib/drawing/overlay-geometry";
import { FINDING_LABELS, findingTarget } from "@/lib/drawing/findings";
import {
  PLAN_MARKER_LAYOUT,
  estimateViolationGroupSize,
  placeViolationBadgeGroup,
  resolveFindingAnchor,
  type ResolvedFindingAnchor,
} from "@/lib/drawing/marker-layout";
import tokens from "../../../../tokens.json";
import styles from "./findings-panel.module.css";

const findingsOverlayTheme = {
  "--z-finding-geometry": String(PLAN_MARKER_LAYOUT.zIndex.findingGeometry),
  "--z-violation-badges": String(PLAN_MARKER_LAYOUT.zIndex.violationBadges),
  "--violation-badge-height": `${PLAN_MARKER_LAYOUT.violationBadgeHeightPx}px`,
  "--violation-badge-min-width": `${PLAN_MARKER_LAYOUT.violationBadgeMinWidthPx}px`,
  "--violation-badge-gap": `${PLAN_MARKER_LAYOUT.violationBadgeGapPx}px`,
  "--violation-group-max-width": `${PLAN_MARKER_LAYOUT.violationGroupMaxWidthPx}px`,
  "--violation-outline": tokens.color.plan.markerOutline,
} as CSSProperties;

export function FindingsOverlay({ controller, findings, rooms, devices, selectedId, onSelect, blocked }: {
  controller: DrawingViewportController; findings: Finding[]; rooms: Room[]; devices: Device[];
  selectedId?: string | null; onSelect?: (finding: Finding) => void; blocked?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0, revision: 0 });
  useEffect(() => {
    const update = () => {
      const root = rootRef.current;
      if (root) {
        setViewport((previous) => ({
          width: root.clientWidth,
          height: root.clientHeight,
          revision: previous.revision + 1,
        }));
      }
    };
    const stopViewport = observeOverlayViewport(controller, update);
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return stopViewport;
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(root);
    return () => {
      stopViewport();
      resizeObserver.disconnect();
    };
  }, [controller]);

  const projectedDevices = devices.flatMap((device) => {
    const point = projectDevice(device, controller);
    return point ? [{ id: device.id, point }] : [];
  });
  const targets = findings.flatMap((finding, index) => {
    const target = findingTarget(finding, rooms, devices);
    if (!target) return [];
    const screen = controller.worldToScreen(target.point);
    if (!isFinitePoint(screen)) return [];
    const resolved = resolveFindingAnchor(screen, target.point, target.device?.id, projectedDevices);
    return [{ finding, target, screen, index, resolved }];
  });

  // Group by the RESOLVED canonical anchor so a device violation and a nearby
  // room violation snapped to that device merge into one non-overlapping strip.
  const groups = new Map<string, { resolved: ResolvedFindingAnchor; items: typeof targets }>();
  for (const item of targets) {
    const existing = groups.get(item.resolved.key);
    if (existing) {
      existing.items.push(item);
      if (item.resolved.anchor === "device") {
        existing.resolved = item.resolved;
      }
    } else {
      groups.set(item.resolved.key, { resolved: item.resolved, items: [item] });
    }
  }

  const bounds = viewport.width > 0 && viewport.height > 0 ? { width: viewport.width, height: viewport.height } : null;

  return <div ref={rootRef} className={styles.overlay} style={findingsOverlayTheme} data-findings-overlay="" aria-label="Порушення на плані">
    <svg className={styles.geometry} aria-hidden="true">
      {targets.map(({ finding, target, screen }) => {
        const color = finding.severity === "critical" ? "#dc2626" : "#f59e0b";
        const selected = finding.id === selectedId;
        const points = target.room ? projectRoom(target.room, controller) : null;
        return points ? <polygon key={finding.id} points={points.map(p => `${p.x},${p.y}`).join(" ")} fill={color} fillOpacity={selected ? .12 : .04} stroke={selected ? "#2563eb" : color} strokeWidth={selected ? 3 : 1} /> :
          <circle key={finding.id} cx={screen.x} cy={screen.y} r={selected ? PLAN_MARKER_LAYOUT.findingCircleSelectedRadiusPx : PLAN_MARKER_LAYOUT.findingCircleRadiusPx} fill={color} fillOpacity={selected ? ".14" : ".08"} stroke={selected ? "#2563eb" : color} strokeWidth={selected ? 2.5 : 1.5} />;
      })}
    </svg>
    {[...groups].map(([key, { resolved, items }]) => {
      const groupSize = estimateViolationGroupSize(items.map((item) => item.index + 1));
      const placement = placeViolationBadgeGroup(resolved.point, resolved.anchor, { bounds, groupSize });
      if (!placement) return null;
      return <div className={styles.group} key={key} data-finding-group="" data-anchor={placement.anchor} data-placement={placement.corner} style={{ left: placement.x, top: placement.y }}>
        {items.map(({ finding, index }) => <button key={finding.id} type="button" className={styles.marker} data-finding-marker={finding.id} data-severity={finding.severity}
          disabled={blocked} aria-pressed={finding.id === selectedId} aria-label={`${FINDING_LABELS[finding.severity]} на плані: ${finding.message}`} title={finding.message} onClick={() => onSelect?.(finding)}>
          {finding.severity === "critical" ? <Image src="/design/bim-107/violation.svg" alt="" width={PLAN_MARKER_LAYOUT.violationIconSizePx} height={PLAN_MARKER_LAYOUT.violationIconSizePx} unoptimized /> : <span aria-hidden="true">{finding.severity === "insufficient_data" ? "?" : "!"}</span>}
          <span>{index + 1}</span>
        </button>)}
      </div>;
    })}
  </div>;
}

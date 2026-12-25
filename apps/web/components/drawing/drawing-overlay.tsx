"use client";

import type { Device, Finding, Room, RoomType } from "@bim/contracts";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import type { DrawingViewportController } from "@/lib/drawing/viewer-adapter";
import { observeOverlayViewport, projectDevice, projectRoom, roomLabelPlacement } from "@/lib/drawing/overlay-geometry";
import { roomBadgeGroups } from "@/lib/drawing/findings";
import { PLAN_MARKER_LAYOUT, badgeObstacle, placeViolationBadgeGroup, resolveFindingAnchor } from "@/lib/drawing/marker-layout";
import { getRoomTypeName } from "@/lib/rooms/room-types-api";
import tokens from "../../../../tokens.json";
import { deviceLabel, DeviceSymbol } from "./device-symbol";
import type { Rule } from "@/lib/api/rules";
import { deviceRuleState, RULE_STATE_LABELS } from "@/lib/drawing/device-rule-status";
import styles from "./drawing-viewer.module.css";
import type { RoomZone, PlanExit } from "@/lib/drawing/plan-features-api";
import { isFinitePoint } from "@/lib/drawing/overlay-geometry";

const EXIT_SIZE = 26;
const NO_EXITS: PlanExit[] = [];
const NO_ZONES: RoomZone[] = [];
const NO_ROOMS: Room[] = [];
const NO_DEVICES: Device[] = [];
const areaFormat = new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 2 });
const overlayTheme = {
  "--room-fill": tokens.color.plan.roomFill,
  "--room-stroke": tokens.color.plan.roomStroke,
  "--room-opacity": tokens.opacity.plan.roomDefault,
  "--room-stroke-width": tokens.borderWidth.roomDefault,
  "--marker-size": `${PLAN_MARKER_LAYOUT.deviceIconSizePx}px`,
  "--marker-smoke-size": `${PLAN_MARKER_LAYOUT.smokeDetectorIconSizePx}px`,
  "--marker-halo-size": `${PLAN_MARKER_LAYOUT.deviceHaloSizePx}px`,
  "--marker-hover-size": tokens.size.iconLg,
  "--marker-target": `${PLAN_MARKER_LAYOUT.deviceHitTargetPx}px`,
  "--marker-outline": tokens.color.plan.markerOutline,
  "--marker-border-width": tokens.borderWidth.deviceDefault,
  "--device-smoke-color": tokens.color.plan.deviceSmoke,
  "--device-heat-color": tokens.color.plan.deviceHeat,
  "--device-manual-color": tokens.color.plan.deviceManualCallPoint,
  "--device-sounder-color": tokens.color.plan.deviceSounder,
  "--z-rooms": String(PLAN_MARKER_LAYOUT.zIndex.rooms),
  "--z-room-labels": String(PLAN_MARKER_LAYOUT.zIndex.roomLabels),
  "--z-device-markers": String(PLAN_MARKER_LAYOUT.zIndex.deviceMarkers),
  "--z-tooltips": String(PLAN_MARKER_LAYOUT.zIndex.tooltips),
  "--overlay-font-size": tokens.typography.fontSize.xs,
  "--overlay-line-height": tokens.typography.lineHeight.xs,
  "--tooltip-bg": tokens.color.planPanel.tooltipBg,
  "--tooltip-text": tokens.color.planPanel.tooltipText,
  "--tooltip-border": tokens.color.planPanel.tooltipBorder,
  "--tooltip-radius": tokens.component.planTooltip.radius,
  "--tooltip-padding-x": tokens.component.planTooltip.paddingX,
  "--tooltip-padding-y": tokens.component.planTooltip.paddingY,
} as CSSProperties;

type Props = {
  findings?: Finding[];
  zones?: RoomZone[];
  exits?: PlanExit[];
  rules?: Rule[];
  onSelectRoom?: (id: string) => void;
  onSelectDevice?: (id: string) => void;
  controller: DrawingViewportController;
  rooms?: Room[];
  roomTypes?: RoomType[];
  devices?: Device[];
  showRooms: boolean;
  showDevices: boolean;
  showRoomLabels?: boolean;
  selectedRoomId?: string | null;
  selectedDeviceId?: string | null;
};

export function DrawingOverlay({
  controller,
  rooms = NO_ROOMS, roomTypes,
  devices = NO_DEVICES,
  showRooms,
  showDevices,
  showRoomLabels = true,
  selectedRoomId, selectedDeviceId, onSelectRoom, onSelectDevice,
  findings, zones = NO_ZONES, exits = NO_EXITS,
  rules = [],
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const [viewport, setViewport] = useState({ width: 0, height: 0, revision: 0 });
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => observeOverlayViewport(controller, () => {
    const root = rootRef.current;
    if (root) setViewport((previous) => ({ width: root.clientWidth, height: root.clientHeight, revision: previous.revision + 1 }));
  }), [controller]);

  // Geometry depends only on data and the camera. Visibility only controls rendering.
  const projectedZones = useMemo(() => zones.filter(zone => zone.polygon.length >= 3 && zone.polygon.every(isFinitePoint)).flatMap(zone => {
    const points = zone.polygon.map(point => controller.worldToScreen(point));
    return points.every(isFinitePoint) ? [{ zone, points, label: roomLabelPlacement(points, viewport) }] : [];
  }), [zones, controller, viewport]);
  const projectedDevices = useMemo(() => {
    return devices.flatMap((device) => {
      const point = projectDevice(device, controller);
      // Offscreen markers must not leave invisible keyboard targets when viewport is known.
      const isVisible =
        point &&
        (!viewport.width ||
          !viewport.height ||
          (point.x >= 0 &&
            point.x <= viewport.width &&
            point.y >= 0 &&
            point.y <= viewport.height));
      return isVisible && point ? [{ device, point }] : [];
    });
  }, [controller, devices, viewport]);
  const projectedExits = useMemo(() => exits.flatMap((exit, index) => {
    if (!isFinitePoint(exit.position)) return [];
    const point = controller.worldToScreen(exit.position);
    const half = EXIT_SIZE / 2;
    if (!isFinitePoint(point) || point.x + half < 0 || point.y + half < 0 ||
      point.x - half > viewport.width || point.y - half > viewport.height) return [];
    return [{ exit, point, index }];
  }), [controller, exits, viewport]);
  const badges = useMemo(() => findings?.length ? roomBadgeGroups(findings, rooms) : [], [findings, rooms]);
  const projectedRooms = useMemo(() => {
    const deviceSize: number = PLAN_MARKER_LAYOUT.deviceHitTargetPx;
    const obstacles = showDevices ? projectedDevices.map(({ point }) => ({
      ...point, width: deviceSize, height: deviceSize,
    })) : [];
    const anchors = badges.length ? projectedDevices.map(({ device, point }) => ({ id: device.id, point })) : [];
    for (const { point, groupSize } of badges) {
      const screen = controller.worldToScreen(point);
      if (!isFinitePoint(screen)) continue;
      const resolved = resolveFindingAnchor(screen, point, undefined, anchors);
      const placement = placeViolationBadgeGroup(resolved.point, resolved.anchor, { bounds: viewport, groupSize });
      if (placement) obstacles.push(badgeObstacle(placement, groupSize));
    }
    for (const { point } of projectedExits) obstacles.push({ ...point, width: EXIT_SIZE, height: EXIT_SIZE });
    for (const { label } of projectedZones) if (label) obstacles.push(label);
    return rooms.flatMap(room => {
      const points = projectRoom(room, controller);
      if (!points) return [];
      const label = roomLabelPlacement(points, viewport, 56, obstacles);
      return [{ room, points, label }];
    });
  }, [controller, rooms, viewport, projectedZones, projectedDevices, projectedExits, showDevices, badges]);
  const projected = {
    rooms: showRooms ? projectedRooms : [],
    devices: showDevices ? projectedDevices : [],
  };

  const roomNames = useMemo(() => new Map(rooms.map((room) => [room.id, room.name?.trim() || "Приміщення без назви"])), [rooms]);
  const roomName = (device: Device) => (device.roomId && roomNames.get(device.roomId)) || "Приміщення не визначено";
  const activeId = hovered ?? focused;
  const active = activeId === dismissed ? undefined : projected.devices.find(({ device }) => device.id === activeId);
  const tooltipWidth = Math.min(parseFloat(tokens.component.planTooltip.maxWidth), Math.max(0, viewport.width - 16));
  const tooltipGap = PLAN_MARKER_LAYOUT.deviceHitTargetPx / 2 + parseFloat(tokens.component.planTooltip.offset);
  const below = active ? active.point.y < viewport.height / 2 : false;

  return (
    <div ref={rootRef} className={styles.overlay} style={overlayTheme} data-drawing-overlay="">
      <svg className={styles.roomPolygons} aria-label="Контури приміщень">
        {projected.rooms.map(({ room, points }) => {
          const isSelected = Boolean(selectedRoomId && selectedRoomId === room.id);
          return (
            <polygon
              key={room.id}
              data-confirmed={room.confirmed ? "true" : "false"}
              data-room-state={room.confirmed === true ? "confirmed" : room.confirmed === false ? "review" : "default"}
              data-source={room.source}
              style={{ pointerEvents: onSelectRoom ? "all" : undefined, cursor: onSelectRoom ? "pointer" : undefined }}
              role={onSelectRoom ? "button" : undefined}
              tabIndex={onSelectRoom ? 0 : undefined}
              aria-label={onSelectRoom ? `Вибрати: ${room.name || "Без назви"}` : undefined}
              onClick={() => onSelectRoom?.(room.id)}
              onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelectRoom?.(room.id); } }}
              data-room-id={room.id}
              data-selected={isSelected ? "true" : undefined}
              className={isSelected ? styles.roomPolygonSelected : undefined}
              points={points.map(({ x, y }) => `${x},${y}`).join(" ")}
              vectorEffect="non-scaling-stroke"
            >
              <title>{`${room.name?.trim() || "Приміщення без назви"} · ${getRoomTypeName(room.type, roomTypes) ?? "Недостатньо даних"}`}</title>
            </polygon>
          );
        })}
      </svg>
      <svg className={styles.roomPolygons} aria-label="Зони різної висоти та виходи">
        {showRooms && projectedZones.map(({ zone, points, label }, index) => {
          return <g key={zone.id} data-zone-id={zone.id}>
            <polygon points={points.map(p => `${p.x},${p.y}`).join(" ")} style={{ fill: "none", stroke: "var(--viewer-focus)", strokeDasharray: "6 3", strokeWidth: 2 }} vectorEffect="non-scaling-stroke">
              <title>{`${zone.name || `Зона ${index + 1}`} · ${zone.height == null ? "Висоту не вказано" : `${zone.height} м`}`}</title>
            </polygon>
            {showRoomLabels && label && <foreignObject x={label.x - label.width / 2} y={label.y - label.height / 2}
              width={label.width} height={label.height} overflow="hidden">
              <div className={styles.zoneHeight}>
                <span>{zone.name || `Зона ${index + 1}`}</span>
                <span style={{ color: zone.height == null ? "#92400e" : "#475569" }}>{zone.height == null ? "Висоту не задано" : `${zone.height.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} м`}</span>
              </div>
            </foreignObject>}
          </g>;
        })}
        {projectedExits.map(({ exit, point, index }) => {
          return <g key={exit.id} data-exit-id={exit.id} transform={`translate(${point.x},${point.y})`}>
            <title>{`${exit.name || `Вихід ${index + 1}`} · ${exit.source === "dxf" ? "Знайдено в DXF" : "Позначено вручну"}`}</title>
            <rect x={-EXIT_SIZE / 2} y={-EXIT_SIZE / 2} width={EXIT_SIZE} height={EXIT_SIZE} rx={4} style={{ fill: tokens.color.semantic.success }} />
            <text textAnchor="middle" dy=".35em" fill="white" fontSize={20}>↗</text>
          </g>;
        })}
      </svg>
      {showRoomLabels && projected.rooms.map(({ room, label }) => label && (
        <div key={room.id} data-room-label={room.id} className={styles.roomLabel}
          style={{ left: label.x, top: label.y, width: label.width, height: label.height }}>
          <span>{room.name?.trim() || "Приміщення без назви"}</span>
          <span>{getRoomTypeName(room.type, roomTypes) ?? "Недостатньо даних"}</span>
          <span>{Number.isFinite(room.area) && room.area >= 0 ? `${areaFormat.format(room.area)} м²` : "Площу не визначено"}</span>
        </div>
      ))}
      {projected.devices.map(({ device, point }) => (
        <button key={device.id} type="button" className={styles.deviceMarker} data-device-id={device.id}
          data-device-type={device.type}
          data-selected={selectedDeviceId === device.id || undefined}
          style={{ left: point.x, top: point.y }} aria-label={`${deviceLabel(device.type)} · ${roomName(device)} · ${RULE_STATE_LABELS[deviceRuleState(device, rules)]}`}
          data-rule-state={deviceRuleState(device, rules)}
          aria-describedby={active?.device.id === device.id ? tooltipId : undefined}
          onClick={() => onSelectDevice?.(device.id)}
          onPointerEnter={() => { setHovered(device.id); setDismissed(null); }}
          onPointerLeave={() => setHovered(null)}
          onFocus={() => { setFocused(device.id); setDismissed(null); }}
          onBlur={() => setFocused(null)}
          onKeyDown={(event) => { if (event.key === "Escape") setDismissed(device.id); }}>
          <span className={styles.deviceIcon} data-device-halo="">
            <DeviceSymbol type={device.type} />
          </span>
          {deviceRuleState(device, rules) !== "verified" && <span aria-hidden="true" className={styles.ruleIndicator} data-review={deviceRuleState(device, rules) === "needs_review"}>?</span>}
        </button>
      ))}
      {active && (
        <div id={tooltipId} role="tooltip" className={styles.deviceTooltip} style={{
          width: tooltipWidth,
          left: Math.max(8, Math.min(active.point.x - tooltipWidth / 2, viewport.width - tooltipWidth - 8)),
          top: active.point.y + (below ? tooltipGap : -tooltipGap),
          transform: below ? undefined : "translateY(-100%)",
          maxHeight: Math.max(0, (below ? viewport.height - active.point.y : active.point.y) - tooltipGap - 8),
        }}>
          <strong>{deviceLabel(active.device.type)}</strong>
          <span>{roomName(active.device)}</span>
          <span>{RULE_STATE_LABELS[deviceRuleState(active.device, rules)]}</span>
          {active.device.ruleId && <span>Правило: {active.device.ruleId}</span>}
        </div>
      )}
    </div>
  );
}

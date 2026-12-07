import type { DrawingPoint } from "./viewer-adapter";

/**
 * Centralized visual and layout constants for 2D floor plan device markers
 * and violation badges. All distances are in CSS screen-space pixels so icons,
 * halos, and corner offsets stay consistent and non-overlapping across zoom levels.
 */
export const PLAN_MARKER_LAYOUT = {
  /** Outer diameter of the high-contrast halo plate behind each device symbol (px). */
  deviceHaloSizePx: 28,
  /** Core device symbol size inside the halo plate (px). */
  deviceIconSizePx: 20,
  /** Slightly larger glyph size for circular smoke detectors to match visual weight of square/diamond symbols (px). */
  smokeDetectorIconSizePx: 22,
  /** Circular interactive hit target around a device marker (px). */
  deviceHitTargetPx: 32,
  /** Compact violation badge height (px). */
  violationBadgeHeightPx: 18,
  /** Compact violation badge minimum width (px). */
  violationBadgeMinWidthPx: 18,
  /** Compact violation icon glyph size inside the badge (px). */
  violationIconSizePx: 11,
  /**
   * Screen-space offset (px) from device center to the bottom-left anchor of the
   * violation badge group (top-right corner outside the device halo & circular hit target).
   * With deviceHaloSizePx=28 (r=14), hitTarget=32 (r=16), and badgeHeight=18 (r=9),
   * bottom-left at (+10, -10) puts the pill's left semicircle center at (+19, -19):
   * distance 26.87px > 16 + 9 = 25px, keeping both targets crisp and unobstructed.
   */
  violationOffsetXPx: 10,
  violationOffsetYPx: 10,
  /**
   * Proximity threshold (px) within which a room-level finding anchor is considered
   * too close to a projected device and shifts to that device's top-right corner.
   */
  deviceCollisionRadiusPx: 26,
  /** Device violation highlight ring radius in SVG overlay (px). */
  findingCircleRadiusPx: 19,
  /** Selected device violation highlight ring radius in SVG overlay (px). */
  findingCircleSelectedRadiusPx: 23,
  /** Explicit stacking order inside the viewer stage (.stage). */
  zIndex: {
    rooms: 1,
    roomLabels: 2,
    findingGeometry: 2,
    violationBadges: 3,
    deviceMarkers: 4,
    editOverlay: 5,
    tooltips: 6,
    statusMessage: 7,
  },
} as const;

export type ViolationBadgeAnchor = "device" | "device-nearby" | "room";

export type ViolationBadgePlacement = {
  x: number;
  y: number;
  anchor: ViolationBadgeAnchor;
};

/**
 * Computes screen-space coordinates and anchor mode for a violation badge group.
 * - Device-targeted findings anchor their bottom-left corner to the top-right
 *   corner of the device halo so the device symbol is never covered, even when
 *   multiple violations attach to the same device.
 * - Room-targeted findings whose center falls close to a device marker also shift
 *   to that device's top-right corner instead of obscuring it.
 * - Room-targeted findings clear of all devices stay centered on their room anchor.
 */
export function placeViolationBadgeGroup(
  point: DrawingPoint,
  isDeviceTarget: boolean,
  projectedDevices: readonly DrawingPoint[] = [],
): ViolationBadgePlacement {
  if (isDeviceTarget) {
    return {
      x: point.x + PLAN_MARKER_LAYOUT.violationOffsetXPx,
      y: point.y - PLAN_MARKER_LAYOUT.violationOffsetYPx,
      anchor: "device",
    };
  }

  let nearestDevice: DrawingPoint | null = null;
  let nearestDistanceSq = PLAN_MARKER_LAYOUT.deviceCollisionRadiusPx ** 2;
  for (const devicePoint of projectedDevices) {
    const dx = devicePoint.x - point.x;
    const dy = devicePoint.y - point.y;
    const distanceSq = dx * dx + dy * dy;
    if (distanceSq <= nearestDistanceSq) {
      nearestDistanceSq = distanceSq;
      nearestDevice = devicePoint;
    }
  }

  if (nearestDevice) {
    return {
      x: nearestDevice.x + PLAN_MARKER_LAYOUT.violationOffsetXPx,
      y: nearestDevice.y - PLAN_MARKER_LAYOUT.violationOffsetYPx,
      anchor: "device-nearby",
    };
  }

  return { x: point.x, y: point.y, anchor: "room" };
}

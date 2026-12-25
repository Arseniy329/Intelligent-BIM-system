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
  /** Gap between badges inside a violation badge group (px). */
  violationBadgeGapPx: 3,
  /** Max horizontal width before a violation badge group wraps to another row (px). */
  violationGroupMaxWidthPx: 160,
  /** Safety margin kept between a badge group and the clipped stage edges (px). */
  violationEdgePaddingPx: 4,
  /**
   * Edge tolerance (px) outside the visible container bounds within which an
   * anchor is still considered visible (e.g. a device straddling the frame).
   * Anchors further outside the viewport are culled instead of clamped onto the frame.
   */
  viewportCullTolerancePx: 16,
  /**
   * Screen-space offset (px) from device center to the nearest corner of the
   * violation badge group (outside the device halo & circular hit target).
   * With deviceHaloSizePx=28 (r=14), hitTarget=32 (r=16), and badgeHeight=18 (r=9),
   * an offset of (10, 10) places the pill's nearest semicircle center at distance
   * hypot(19, 19) = 26.87px > 16 + 9 = 25px, keeping both targets unobstructed.
   */
  violationOffsetXPx: 10,
  violationOffsetYPx: 10,
  /**
   * Proximity threshold (px) within which a room-level finding anchor is considered
   * too close to a projected device and snaps to that device's anchor group.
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

export type ViolationBadgeCorner = "top-right" | "top-left" | "bottom-right" | "bottom-left" | "center";

export type ContainerBounds = { width: number; height: number };

export type BadgeGroupSize = { width: number; height: number };

export type ProjectedDeviceAnchor = { id: string; point: DrawingPoint };

export type ResolvedFindingAnchor = {
  /** Canonical merge key so device findings and nearby room findings share one group. */
  key: string;
  /** Screen-space anchor coordinate (device center or room center). */
  point: DrawingPoint;
  anchor: ViolationBadgeAnchor;
};

export type ViolationBadgePlacement = {
  x: number;
  y: number;
  anchor: ViolationBadgeAnchor;
  corner: ViolationBadgeCorner;
};

/**
 * Resolves the canonical screen-space anchor and merge key for a single finding
 * BEFORE grouping, so a device violation and a nearby room violation that both
 * snap to the same device merge into a single non-overlapping badge group.
 */
export function resolveFindingAnchor(
  screenPoint: DrawingPoint,
  worldPoint: DrawingPoint,
  deviceId: string | undefined,
  projectedDevices: readonly ProjectedDeviceAnchor[] = [],
): ResolvedFindingAnchor {
  if (deviceId) {
    return {
      key: `device:${deviceId}`,
      point: screenPoint,
      anchor: "device",
    };
  }

  let nearestDevice: ProjectedDeviceAnchor | null = null;
  let nearestDistanceSq = PLAN_MARKER_LAYOUT.deviceCollisionRadiusPx ** 2;
  for (const device of projectedDevices) {
    const dx = device.point.x - screenPoint.x;
    const dy = device.point.y - screenPoint.y;
    const distanceSq = dx * dx + dy * dy;
    if (distanceSq <= nearestDistanceSq) {
      nearestDistanceSq = distanceSq;
      nearestDevice = device;
    }
  }

  if (nearestDevice) {
    return {
      key: `device:${nearestDevice.id}`,
      point: nearestDevice.point,
      anchor: "device-nearby",
    };
  }

  return {
    key: `room:${worldPoint.x}:${worldPoint.y}`,
    point: screenPoint,
    anchor: "room",
  };
}

/**
 * Conservative screen-space size estimate for a violation badge group containing
 * the given 1-based badge display indices, matching the flex-wrap layout in CSS.
 */
export function estimateViolationGroupSize(displayIndices: readonly number[]): BadgeGroupSize {
  if (!displayIndices.length) {
    return {
      width: PLAN_MARKER_LAYOUT.violationBadgeMinWidthPx,
      height: PLAN_MARKER_LAYOUT.violationBadgeHeightPx,
    };
  }

  const gap = PLAN_MARKER_LAYOUT.violationBadgeGapPx;
  const maxWidth = PLAN_MARKER_LAYOUT.violationGroupMaxWidthPx;
  const badgeHeight = PLAN_MARKER_LAYOUT.violationBadgeHeightPx;

  let rows = 1;
  let currentRowWidth = 0;
  let maxRowWidth = 0;

  for (const displayIndex of displayIndices) {
    const digits = String(Math.max(1, displayIndex)).length;
    // border (3) + horizontal padding (10) + icon (11) + inner gap (2) + digits (~7px each) + halo margin (2)
    const badgeWidth = Math.max(PLAN_MARKER_LAYOUT.violationBadgeMinWidthPx, 28 + digits * 7);
    if (currentRowWidth > 0 && currentRowWidth + gap + badgeWidth > maxWidth) {
      maxRowWidth = Math.max(maxRowWidth, currentRowWidth);
      rows += 1;
      currentRowWidth = badgeWidth;
    } else {
      currentRowWidth = currentRowWidth === 0 ? badgeWidth : currentRowWidth + gap + badgeWidth;
    }
  }

  maxRowWidth = Math.max(maxRowWidth, currentRowWidth);
  return {
    width: Math.min(maxWidth, maxRowWidth),
    height: rows * badgeHeight + (rows - 1) * gap,
  };
}

/** Convert the CSS transform anchor into a centered box for label collision tests. */
export function badgeObstacle(placement: ViolationBadgePlacement, size: BadgeGroupSize) {
  const { corner, x, y } = placement;
  return {
    ...size,
    x: corner === "center" ? x : x + (corner.endsWith("right") ? 1 : -1) * size.width / 2,
    y: corner === "center" ? y : y + (corner.startsWith("bottom") ? 1 : -1) * size.height / 2,
  };
}

type CornerCandidate = {
  corner: Exclude<ViolationBadgeCorner, "center">;
  x: number;
  y: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
};

function cornerCandidates(point: DrawingPoint, groupSize: BadgeGroupSize): CornerCandidate[] {
  const ox = PLAN_MARKER_LAYOUT.violationOffsetXPx;
  const oy = PLAN_MARKER_LAYOUT.violationOffsetYPx;
  const { width: gw, height: gh } = groupSize;

  return [
    {
      corner: "top-right",
      x: point.x + ox,
      y: point.y - oy,
      left: point.x + ox,
      top: point.y - oy - gh,
      right: point.x + ox + gw,
      bottom: point.y - oy,
    },
    {
      corner: "top-left",
      x: point.x - ox,
      y: point.y - oy,
      left: point.x - ox - gw,
      top: point.y - oy - gh,
      right: point.x - ox,
      bottom: point.y - oy,
    },
    {
      corner: "bottom-right",
      x: point.x + ox,
      y: point.y + oy,
      left: point.x + ox,
      top: point.y + oy,
      right: point.x + ox + gw,
      bottom: point.y + oy + gh,
    },
    {
      corner: "bottom-left",
      x: point.x - ox,
      y: point.y + oy,
      left: point.x - ox - gw,
      top: point.y + oy,
      right: point.x - ox,
      bottom: point.y + oy + gh,
    },
  ];
}

function overflowPenalty(candidate: CornerCandidate, bounds: ContainerBounds, pad: number): number {
  const leftOverflow = Math.max(0, pad - candidate.left);
  const rightOverflow = Math.max(0, candidate.right - (bounds.width - pad));
  const topOverflow = Math.max(0, pad - candidate.top);
  const bottomOverflow = Math.max(0, candidate.bottom - (bounds.height - pad));
  return leftOverflow + rightOverflow + topOverflow + bottomOverflow;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Returns true when an anchor lies inside the visible container bounds plus a
 * small edge tolerance, or when bounds are not yet measured.
 */
export function isAnchorWithinViewport(
  point: DrawingPoint,
  bounds: ContainerBounds | null | undefined,
  tolerancePx: number = PLAN_MARKER_LAYOUT.viewportCullTolerancePx,
): boolean {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return true;
  return (
    point.x >= -tolerancePx &&
    point.x <= bounds.width + tolerancePx &&
    point.y >= -tolerancePx &&
    point.y <= bounds.height + tolerancePx
  );
}

/**
 * Computes boundary-aware screen-space coordinates and corner placement for a
 * violation badge group, or returns null when the anchor lies outside the
 * visible container bounds (beyond viewportCullTolerancePx).
 * - Device-anchored groups prefer top-right, automatically flipping to top-left,
 *   bottom-right, or bottom-left when container bounds would clip the group, and
 *   clamping inside container bounds as a final safety net.
 * - Room-centered groups stay centered on their room anchor, clamped inside
 *   container bounds when bounds are known.
 */
export function placeViolationBadgeGroup(
  point: DrawingPoint,
  anchor: ViolationBadgeAnchor,
  options?: {
    bounds?: ContainerBounds | null;
    groupSize?: BadgeGroupSize;
  },
): ViolationBadgePlacement | null {
  const bounds = options?.bounds && options.bounds.width > 0 && options.bounds.height > 0 ? options.bounds : null;
  if (bounds && !isAnchorWithinViewport(point, bounds)) {
    return null;
  }
  const groupSize = options?.groupSize ?? estimateViolationGroupSize([1]);
  const pad = PLAN_MARKER_LAYOUT.violationEdgePaddingPx;

  if (anchor === "room") {
    if (!bounds) {
      return { x: point.x, y: point.y, anchor: "room", corner: "center" };
    }
    const halfW = groupSize.width / 2;
    const halfH = groupSize.height / 2;
    return {
      x: clamp(point.x, pad + halfW, bounds.width - pad - halfW),
      y: clamp(point.y, pad + halfH, bounds.height - pad - halfH),
      anchor: "room",
      corner: "center",
    };
  }

  const candidates = cornerCandidates(point, groupSize);
  if (!bounds) {
    const first = candidates[0];
    return { x: first.x, y: first.y, anchor, corner: first.corner };
  }

  let best = candidates[0];
  let bestPenalty = overflowPenalty(best, bounds, pad);
  for (let i = 1; i < candidates.length && bestPenalty > 0; i++) {
    const candidate = candidates[i];
    const penalty = overflowPenalty(candidate, bounds, pad);
    if (penalty < bestPenalty) {
      best = candidate;
      bestPenalty = penalty;
    }
  }

  if (bestPenalty === 0) {
    return { x: best.x, y: best.y, anchor, corner: best.corner };
  }

  // Clamp the chosen corner box inside the container bounds so it never clips.
  const clampedLeft = clamp(best.left, pad, bounds.width - pad - groupSize.width);
  const clampedTop = clamp(best.top, pad, bounds.height - pad - groupSize.height);
  const x = best.corner === "top-left" || best.corner === "bottom-left"
    ? clampedLeft + groupSize.width
    : clampedLeft;
  const y = best.corner === "top-right" || best.corner === "top-left"
    ? clampedTop + groupSize.height
    : clampedTop;

  return { x, y, anchor, corner: best.corner };
}

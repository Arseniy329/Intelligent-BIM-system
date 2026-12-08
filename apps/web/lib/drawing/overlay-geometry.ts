import type { Device, Room } from "@bim/contracts";
import type { DrawingPoint, DrawingViewportController } from "./viewer-adapter";

export type OverlaySize = { width: number; height: number };

export function isFinitePoint(point: DrawingPoint | null | undefined): point is DrawingPoint {
  return !!point && Number.isFinite(point.x) && Number.isFinite(point.y);
}

/** Reject the whole broken contour rather than joining across missing vertices. */
export function projectRoom(room: Room, controller: DrawingViewportController): DrawingPoint[] | null {
  if (!Array.isArray(room.polygon) || room.polygon.length < 3 || !room.polygon.every(isFinitePoint)) return null;
  const points = room.polygon.map((point) => controller.worldToScreen(point));
  return points.every(isFinitePoint) ? points : null;
}

export function projectDevice(device: Device, controller: DrawingViewportController): DrawingPoint | null {
  if (!isFinitePoint(device.position)) return null;
  const point = controller.worldToScreen(device.position);
  return isFinitePoint(point) ? point : null;
}

export const ROOM_LABEL_HEIGHT = 40;
type LabelBox = DrawingPoint & OverlaySize;
type Interval = [number, number];

function interiorSpans(points: readonly DrawingPoint[], y: number): Interval[] {
  const crossings: number[] = [];
  points.forEach((a, index) => {
    const b = points[(index + 1) % points.length];
    if ((a.y > y) !== (b.y > y)) crossings.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
  });
  crossings.sort((a, b) => a - b);
  const spans: Interval[] = [];
  for (let i = 0; i + 1 < crossings.length; i += 2) spans.push([crossings[i], crossings[i + 1]]);
  return spans;
}

/** Fit the entire label rectangle inside the polygon, not just its centre scanline.
 * Between vertex heights, edge intersections are linear: intersecting spans at both
 * ends and either side of each vertex covers the whole band, including concave notches.
 * Text stays at a readable CSS size; small rooms fall back to the full summary below.
 */
export function roomLabelPlacement(points: readonly DrawingPoint[], size: OverlaySize, height = ROOM_LABEL_HEIGHT, obstacles: readonly LabelBox[] = []) {
  if (points.length < 3 || !points.every(isFinitePoint)) return null;
  const bounds = points.reduce((box, p) => ({
    left: Math.min(box.left, p.x), right: Math.max(box.right, p.x),
    top: Math.min(box.top, p.y), bottom: Math.max(box.bottom, p.y),
  }), { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity });
  const halfHeight = height / 2;
  const minY = bounds.top + 4 + halfHeight;
  const maxY = bounds.bottom - 4 - halfHeight;
  if (maxY <= minY || size.width <= 16 || size.height < height + 16) return null;
  const low = Math.max(minY, 8 + halfHeight), high = Math.min(maxY, size.height - 8 - halfHeight);
  const leftEdge = Math.max(bounds.left + 4, 8), rightEdge = Math.min(bounds.right - 4, size.width - 8);
  if (low > high || rightEdge - leftEdge < 80) return null;
  const nearby = obstacles.filter(o => o.x + o.width / 2 + 4 > leftEdge && o.x - o.width / 2 - 4 < rightEdge &&
    o.y + o.height / 2 + halfHeight + 4 > low && o.y - o.height / 2 - halfHeight - 4 < high);

  function fitAt(y: number, occupied: Iterable<LabelBox>): LabelBox | null {
    let best: LabelBox | null = null;
    const top = y - halfHeight - 4, bottom = y + halfHeight + 4;
    const levels = [top, bottom];
    for (const point of points) {
      if (point.y > top && point.y < bottom) levels.push(point.y - 1e-7, point.y + 1e-7);
    }
    let spans: Interval[] = [[-Infinity, Infinity]];
    for (const level of levels) {
      const interior = interiorSpans(points, level);
      spans = spans.flatMap(([left, right]) => interior.flatMap(([a, b]): Interval[] => {
        const start = Math.max(left, a + 4), end = Math.min(right, b - 4);
        return end > start ? [[start, end]] : [];
      }));
      if (!spans.length) break;
    }
    // The caller supplies symbols and labels overlapping this vertical band.
    for (const obstacle of occupied) {
      if (!spans.length) return null;
      const start = obstacle.x - obstacle.width / 2 - 4;
      const end = obstacle.x + obstacle.width / 2 + 4;
      spans = spans.flatMap(([left, right]): Interval[] => {
        if (end <= left || start >= right) return [[left, right]];
        const free: Interval[] = [];
        if (left < start) free.push([left, start]);
        if (end < right) free.push([end, right]);
        return free;
      });
    }
    for (const [left, right] of spans) {
      const visibleLeft = Math.max(8, left), visibleRight = Math.min(size.width - 8, right);
      const width = Math.min(180, visibleRight - visibleLeft);
      const x = Math.max(visibleLeft + width / 2, Math.min(visibleRight - width / 2, (left + right) / 2));
      if (width >= 80 && (!best || width > best.width)) best = { x, y, width, height };
    }
    return best;
  }

  let best: LabelBox | null = null;
  const tried = new Set<number>();
  for (const fraction of [0.5, 0.25, 0.75, 0, 1]) {
    const y = Math.max(low, Math.min(high, minY + (maxY - minY) * fraction));
    if (tried.has(y)) continue;
    tried.add(y);
    const label = fitAt(y, nearby.filter(o => Math.abs(y - o.y) < halfHeight + o.height / 2 + 4));
    if (label && (!best || label.width > best.width)) best = label;
    if (best?.width === 180) break;
  }
  if (best || !nearby.length) return best;

  // A symbol stops blocking a label exactly at its padded edge. Sweep those
  // heights locally, removing ending intervals before checking a shared edge.
  const edges = nearby.flatMap(box => {
    const gap = (height + box.height) / 2 + 4;
    return [{ y: box.y - gap, box, starts: true }, { y: box.y + gap, box, starts: false }];
  }).sort((a, b) => a.y - b.y);
  const active = new Set<LabelBox>();
  for (let i = 0; i < edges.length;) {
    const y = edges[i].y;
    if (y > high) break;
    const first = i;
    while (i < edges.length && edges[i].y === y) {
      if (!edges[i].starts) active.delete(edges[i].box);
      i++;
    }
    if (y >= low && !tried.has(y)) {
      const label = fitAt(y, active);
      if (label) return label;
    }
    for (let j = first; j < i; j++) if (edges[j].starts) active.add(edges[j].box);
  }
  return null;
}

/** Coalesce camera events, including resize, and cancel pending work on teardown. */
export function observeOverlayViewport(controller: DrawingViewportController, update: () => void) {
  let frame: number | undefined;
  const schedule = () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => { frame = undefined; update(); });
  };
  const unsubscribe = controller.subscribeViewportChange(schedule);
  schedule();
  return () => {
    unsubscribe();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}

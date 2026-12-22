/**
 * @fileoverview Where the floating camera self-view may sit, and where it
 * snaps to (agentPresence.ts draws it). Pure: rectangles in, rectangles out.
 *
 * The view lives in the FREE AREA: the viewport minus the header at the
 * top, the composer (or the on-screen keyboard, whichever is higher) at
 * the bottom, and a margin from every edge. Dragged, it follows the finger
 * anywhere in that area; released, it snaps to the nearest of the area's
 * four corners. The corner is what is remembered (per device): a position
 * in pixels means nothing after a rotation, a corner always does.
 */

export type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export const CORNERS: readonly Corner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
export const DEFAULT_CORNER: Corner = 'top-right';
export const EDGE_MARGIN = 12;

export interface Point { x: number; y: number }
export interface Size { w: number; h: number }
/** Inclusive bounds for the view's top-left corner plus its own size. */
export interface Area { left: number; top: number; right: number; bottom: number }

/** The free area. `topKeepOut` = the bottom edge of the header (and the
 *  safe-area inset); `bottomKeepOut` = the top edge of the composer or the
 *  keyboard, whichever is higher (smaller y). */
export function freeArea(viewport: Size, topKeepOut: number, bottomKeepOut: number, margin = EDGE_MARGIN,
  sides: { left?: number; right?: number } = {}): Area {
  const bottom = Math.min(viewport.h, bottomKeepOut);
  // `sides`: the app's main column on a desktop (the rails beside it are not free).
  const left = Math.max(0, sides.left ?? 0);
  const right = Math.min(viewport.w, sides.right ?? viewport.w);
  return { left: left + margin, top: Math.max(0, topKeepOut) + margin, right: right - margin, bottom: bottom - margin };
}

/** Keep a view of `size` inside `area`. When the area is smaller than the
 *  view (keyboard up on a small phone) the top-left wins: the view may
 *  overlap the composer, never leave the screen at the top or left. */
export function clampTo(p: Point, size: Size, area: Area): Point {
  const x = Math.max(area.left, Math.min(p.x, area.right - size.w));
  const y = Math.max(area.top, Math.min(p.y, area.bottom - size.h));
  return { x: Math.round(x), y: Math.round(y) };
}

/** The corner whose quadrant holds the view's centre. */
export function nearestCorner(p: Point, size: Size, area: Area): Corner {
  const cx = p.x + size.w / 2;
  const cy = p.y + size.h / 2;
  const midX = (area.left + area.right) / 2;
  const midY = (area.top + area.bottom) / 2;
  const v = cy < midY ? 'top' : 'bottom';
  const h = cx < midX ? 'left' : 'right';
  return `${v}-${h}` as Corner;
}

/** The view's top-left when it sits in `corner`. */
export function cornerPosition(corner: Corner, size: Size, area: Area): Point {
  const x = corner.endsWith('left') ? area.left : area.right - size.w;
  const y = corner.startsWith('top') ? area.top : area.bottom - size.h;
  return clampTo({ x, y }, size, area);
}

/** Release: the corner nearest to where the view was dropped, and its spot. */
export function snap(p: Point, size: Size, area: Area): { corner: Corner; at: Point } {
  const corner = nearestCorner(p, size, area);
  return { corner, at: cornerPosition(corner, size, area) };
}

/** The view's size: a compact tile on a phone, a larger one on a desktop,
 *  in the camera's own aspect (width / height); minimized, a small disc. */
export function viewSize(viewportWidth: number, aspect: number, minimized: boolean): Size {
  if (minimized) return { w: 56, h: 56 };
  const a = Number.isFinite(aspect) && aspect > 0 ? Math.min(2, Math.max(0.5, aspect)) : 3 / 4;
  const phone = viewportWidth < 600;
  // Wide enough for the controls (two 44 px targets a row) on a phone.
  const w = phone ? (a < 1 ? 120 : 180) : (a < 1 ? 160 : 224);
  return { w, h: Math.round(w / a) };
}

/** A stored corner, or the default when the value is not one. */
export function parseCorner(v: unknown): Corner {
  return (CORNERS as readonly unknown[]).includes(v) ? v as Corner : DEFAULT_CORNER;
}

/** Fall back to the disc while a keyboard leaves too little space. */
export function fitView(desired: Size, area: Area): Size {
  const width = Math.max(0, area.right - area.left);
  const height = Math.max(0, area.bottom - area.top);
  if (desired.w <= width && desired.h <= height) return desired;
  const side = Math.min(56, width, height);
  return { w: side, h: side };
}

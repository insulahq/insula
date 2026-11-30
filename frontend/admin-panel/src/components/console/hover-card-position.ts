/**
 * Where a console hover card opens — above or below its tile — measured
 * against the part of the page the user can actually see.
 *
 * "Visible" is the window cut down by every ancestor that clips or scrolls.
 * The panels scroll inside the layout's <main>, not the window, so the band
 * under the sticky header is not room: a card opened up into it is hidden.
 *
 * NOTE: duplicated byte-for-byte in admin-panel and tenant-panel;
 * hover-card-position.test.ts fails if they drift.
 */

/** Space between a tile and its card. */
export const HOVER_CARD_GAP = 8;
/** A card taller than the room on its side is cut to the room, but not below this. */
export const HOVER_CARD_MIN_HEIGHT = 140;

export interface Rect {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

export interface HoverCardPlacement {
  readonly side: 'above' | 'below';
  /** Offset from the tile's left edge that keeps the card inside the visible area. */
  readonly left: number;
  /** Set only when the card is taller than the room on its side. */
  readonly maxHeight: number | null;
}

/**
 * Below by default. Above when the card does not fit below and there is more
 * room above — so a tile near the bottom of the visible area opens upward,
 * and one near the top opens downward, wherever the page is scrolled to.
 *
 * `keep` is the side a card that is already showing opened on. It stays there
 * while it still fits, so scrolling past the point where both sides are about
 * even does not flip it back and forth.
 */
export function computeHoverCardPlacement(
  tile: Rect,
  card: { readonly width: number; readonly height: number },
  visible: Rect,
  keep?: 'above' | 'below',
): HoverCardPlacement {
  const below = visible.bottom - tile.bottom - HOVER_CARD_GAP;
  const above = tile.top - visible.top - HOVER_CARD_GAP;
  const fitsKept = keep !== undefined && card.height <= (keep === 'above' ? above : below);
  const side = fitsKept ? keep : below < card.height && above > below ? 'above' : 'below';
  const room = side === 'above' ? above : below;

  // Start flush with the tile, pull back if the card would leave the visible
  // area on the right, and never past its left edge.
  let left = 0;
  const overflowRight = tile.left + card.width - (visible.right - HOVER_CARD_GAP);
  if (overflowRight > 0) left = -overflowRight;
  if (tile.left + left < visible.left + HOVER_CARD_GAP) left = visible.left + HOVER_CARD_GAP - tile.left;

  return {
    side,
    left,
    maxHeight: card.height > room ? Math.max(HOVER_CARD_MIN_HEIGHT, room) : null,
  };
}

const CLIPS = /^(auto|scroll|hidden|clip|overlay)$/;

/** The window, cut down by every ancestor of `el` that clips or scrolls. Scrollbars excluded. */
export function visibleArea(el: Element): Rect {
  const root = document.documentElement;
  let area: Rect = {
    top: 0,
    left: 0,
    right: root.clientWidth || window.innerWidth,
    bottom: root.clientHeight || window.innerHeight,
  };
  for (let a = el.parentElement; a && a !== document.body && a !== root; a = a.parentElement) {
    const style = getComputedStyle(a);
    const clipsY = CLIPS.test(style.overflowY);
    const clipsX = CLIPS.test(style.overflowX);
    if (!clipsX && !clipsY) continue;
    const r = a.getBoundingClientRect();
    const top = r.top + a.clientTop;
    const left = r.left + a.clientLeft;
    area = {
      top: clipsY ? Math.max(area.top, top) : area.top,
      bottom: clipsY ? Math.min(area.bottom, top + a.clientHeight) : area.bottom,
      left: clipsX ? Math.max(area.left, left) : area.left,
      right: clipsX ? Math.min(area.right, left + a.clientWidth) : area.right,
    };
  }
  return area;
}

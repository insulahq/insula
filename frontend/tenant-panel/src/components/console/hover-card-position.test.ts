import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOVER_CARD_GAP,
  HOVER_CARD_MIN_HEIGHT,
  computeHoverCardPlacement,
  visibleArea,
  type Rect,
} from './hover-card-position';

/*
 * NOTE: duplicated byte-for-byte in admin-panel and tenant-panel, together
 * with hover-card-position.ts; the parity case below fails if they drift.
 */

const rect = (top: number, bottom: number, left = 300, right = 500): Rect => ({ top, bottom, left, right });
/** A <main> that starts under a 64px header and runs to the bottom of a 900px window. */
const MAIN = rect(64, 900, 250, 1280);
const CARD = { width: 300, height: 200 };

describe('computeHoverCardPlacement', () => {
  it('opens below when the card fits below', () => {
    expect(computeHoverCardPlacement(rect(100, 200), CARD, MAIN)).toEqual({ side: 'below', left: 0, maxHeight: null });
  });

  it('opens above a tile near the bottom of the visible area', () => {
    const p = computeHoverCardPlacement(rect(700, 800), CARD, MAIN);
    expect(p.side).toBe('above');
    expect(p.maxHeight).toBeNull();
  });

  it('decides from where the tile is now: the same tile scrolled up opens below again', () => {
    expect(computeHoverCardPlacement(rect(700, 800), CARD, MAIN).side).toBe('above');
    expect(computeHoverCardPlacement(rect(150, 250), CARD, MAIN).side).toBe('below');
  });

  it('counts room from the top of the visible area, not the window: the header is not room', () => {
    // The card fits on neither side. Measured in the window there are 242px
    // above against 210 below; under the 64px header only 178 are left above.
    const tile = rect(250, 682);
    const card = { width: 300, height: 300 };
    expect(computeHoverCardPlacement(tile, card, rect(0, 900, 0, 1280)).side).toBe('above');
    expect(computeHoverCardPlacement(tile, card, MAIN).side).toBe('below');
  });

  it('keeps the side it is showing on while that side still fits, and leaves it once it does not', () => {
    // Fits on both sides: fresh, it opens below; already open above, it stays above.
    const tile = rect(300, 400);
    expect(computeHoverCardPlacement(tile, CARD, MAIN).side).toBe('below');
    expect(computeHoverCardPlacement(tile, CARD, MAIN, 'above').side).toBe('above');
    // Scrolled near the top, above no longer fits: it moves below.
    expect(computeHoverCardPlacement(rect(150, 250), CARD, MAIN, 'above').side).toBe('below');
  });

  it('when it fits on neither side, takes the roomier side and is cut to that room', () => {
    const tile = rect(400, 500);
    const p = computeHoverCardPlacement(tile, { width: 300, height: 600 }, MAIN);
    expect(p.side).toBe('below');
    expect(p.maxHeight).toBe(900 - 500 - HOVER_CARD_GAP);
  });

  it('never cuts a card below the minimum height', () => {
    const p = computeHoverCardPlacement(rect(70, 860), CARD, MAIN);
    expect(p.maxHeight).toBe(HOVER_CARD_MIN_HEIGHT);
  });

  it('pulls a card on a right-hand tile back inside the visible area', () => {
    const p = computeHoverCardPlacement(rect(100, 200, 1100, 1260), CARD, MAIN);
    expect(1100 + p.left + CARD.width).toBe(1280 - HOVER_CARD_GAP);
  });

  it('never pushes a card past the left edge of the visible area', () => {
    const p = computeHoverCardPlacement(rect(100, 200, 255, 400), { width: 1200, height: 100 }, MAIN);
    expect(255 + p.left).toBe(250 + HOVER_CARD_GAP);
  });
});

describe('visibleArea', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function box(el: HTMLElement, r: Rect, client?: { width: number; height: number }): void {
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}),
    } as DOMRect);
    if (client) {
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: client.width });
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: client.height });
    }
  }

  it('is the window when nothing clips', () => {
    document.body.innerHTML = '<div><div id="tile"></div></div>';
    const a = visibleArea(document.getElementById('tile')!);
    expect(a).toEqual({ top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight });
  });

  it('is cut to a scrolling ancestor, without its scrollbar, and ignores ancestors that do not clip', () => {
    document.body.innerHTML =
      '<main id="main" style="overflow-y: auto; overflow-x: clip"><section><div id="tile"></div></section></main>';
    const main = document.getElementById('main')!;
    // 15px of the 1030px box is the vertical scrollbar.
    box(main, rect(64, 700, 250, 1280), { width: 1015, height: 636 });
    expect(visibleArea(document.getElementById('tile')!)).toEqual({
      top: 64,
      left: 250,
      right: Math.min(window.innerWidth, 250 + 1015),
      bottom: Math.min(window.innerHeight, 64 + 636),
    });
  });
});

describe('the two panels share one copy', () => {
  it('admin-panel and tenant-panel hover-card-position.ts are identical', () => {
    const copies = import.meta.glob('../../../../*-panel/src/components/console/hover-card-position.ts', {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as Record<string, string>;
    const sources = Object.values(copies);
    expect(sources).toHaveLength(2);
    expect(sources[0]).toBe(sources[1]);
  });
});

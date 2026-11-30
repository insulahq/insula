import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HoverCard } from '@/components/console/ConsoleTiles';

/*
 * A hover card opens above or below its tile depending on where the tile is
 * when the card is shown. It used to be decided once, on mount: the card's
 * own onMouseEnter never fired (the card is pointer-events-none), and the
 * page scrolls inside <main>, which no listener watched. After any scroll a
 * tile near the bottom of the window kept its page-load "below" and opened
 * out of view.
 *
 * jsdom has no layout, so the geometry is set by hand: a <main> under a 64px
 * header in a 1024×768 window, a tile inside it, a 200px card.
 */

const geometry = new Map<Element, { top: number; bottom: number; left: number; right: number }>();

function setRect(el: Element, top: number, bottom: number, left = 300, right = 500): void {
  geometry.set(el, { top, bottom, left, right });
}

function mount() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const r = geometry.get(this) ?? { top: 0, bottom: 0, left: 0, right: 0 };
    return { ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}) } as DOMRect;
  });
  render(
    <main data-testid="scroller" style={{ overflowY: 'auto' }}>
      <a href="#tile" data-testid="tile" className="group relative">
        Tile
        <HoverCard title="Detail" rows={[['Label', 'Value']]} />
      </a>
    </main>,
  );
  const main = screen.getByTestId('scroller');
  setRect(main, 64, 768, 0, 1024);
  Object.defineProperty(main, 'clientHeight', { configurable: true, value: 704 });
  Object.defineProperty(main, 'clientWidth', { configurable: true, value: 1024 });
  const card = screen.getByTestId('hover-card');
  Object.defineProperty(card, 'scrollHeight', { configurable: true, value: 200 });
  Object.defineProperty(card, 'offsetWidth', { configurable: true, value: 240 });
  return { main, tile: screen.getByTestId('tile'), card };
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
const opensAbove = (card: HTMLElement) => card.style.bottom === 'calc(100% + 8px)' && card.style.top === 'auto';
const opensBelow = (card: HTMLElement) => card.style.top === 'calc(100% + 8px)' && card.style.bottom === 'auto';

afterEach(() => {
  geometry.clear();
  vi.restoreAllMocks();
});

describe('HoverCard placement', () => {
  it('opens above a tile that is near the bottom of the visible area when hovered', () => {
    const { tile, card } = mount();
    setRect(tile, 600, 700);
    fireEvent.pointerEnter(tile);
    expect(opensAbove(card)).toBe(true);
  });

  it('decides again on the next hover: the same tile, scrolled near the top, opens below', () => {
    const { tile, card } = mount();
    setRect(tile, 600, 700);
    fireEvent.pointerEnter(tile);
    expect(opensAbove(card)).toBe(true);

    setRect(tile, 100, 200);
    fireEvent.pointerLeave(tile);
    fireEvent.pointerEnter(tile);
    expect(opensBelow(card)).toBe(true);
  });

  it('decides on keyboard focus too', () => {
    const { tile, card } = mount();
    setRect(tile, 600, 700);
    fireEvent.focusIn(tile);
    expect(opensAbove(card)).toBe(true);
  });

  it('follows the page while it is shown: scrolling the hovered tile down flips the card', async () => {
    const { main, tile, card } = mount();
    setRect(tile, 100, 200);
    fireEvent.pointerEnter(tile);
    expect(opensBelow(card)).toBe(true);

    setRect(tile, 600, 700);
    fireEvent.scroll(main);
    await waitFor(() => expect(opensAbove(card)).toBe(true));
  });

  it('while shown, keeps its side as long as it fits there, so it does not flicker', async () => {
    const { main, tile, card } = mount();
    setRect(tile, 600, 700);
    fireEvent.pointerEnter(tile);
    expect(opensAbove(card)).toBe(true);

    // Now it would fit below too (a fresh decision prefers below), and still fits above.
    setRect(tile, 300, 400);
    fireEvent.scroll(main);
    await nextFrame();
    expect(opensAbove(card)).toBe(true);

    // Shown again from scratch, it takes the default side.
    fireEvent.pointerLeave(tile);
    fireEvent.pointerEnter(tile);
    expect(opensBelow(card)).toBe(true);
  });

  it('stops following the page once the pointer has left', async () => {
    const { main, tile, card } = mount();
    setRect(tile, 100, 200);
    fireEvent.pointerEnter(tile);
    fireEvent.pointerLeave(tile);
    setRect(tile, 600, 700);
    fireEvent.scroll(main);
    await nextFrame();
    expect(opensBelow(card)).toBe(true);
  });

  it('stops following the page once focus has left the tile, not when it moves inside it', async () => {
    const { main, tile, card } = mount();
    setRect(tile, 100, 200);
    fireEvent.focusIn(tile);
    fireEvent.focusOut(tile, { relatedTarget: card });
    setRect(tile, 600, 700);
    fireEvent.scroll(main);
    await waitFor(() => expect(opensAbove(card)).toBe(true));

    fireEvent.focusOut(tile, { relatedTarget: document.body });
    setRect(tile, 100, 200);
    fireEvent.scroll(main);
    await nextFrame();
    expect(opensAbove(card)).toBe(true);
  });

  it('places again when the window is resized', async () => {
    const { tile, card } = mount();
    setRect(tile, 600, 700);
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(opensAbove(card)).toBe(true));
  });

  it('removes every listener it added when it unmounts', () => {
    const docAdd = vi.spyOn(document, 'addEventListener');
    const docRemove = vi.spyOn(document, 'removeEventListener');
    const winAdd = vi.spyOn(window, 'addEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');
    const { tile } = mount();
    fireEvent.pointerEnter(tile);
    cleanup();
    const count = (spy: typeof docAdd, type: string) => spy.mock.calls.filter(([t]) => t === type).length;
    expect(count(docAdd, 'scroll')).toBeGreaterThan(0);
    expect(count(docRemove, 'scroll')).toBeGreaterThanOrEqual(count(docAdd, 'scroll'));
    expect(count(winRemove, 'resize')).toBe(count(winAdd, 'resize'));
  });
});

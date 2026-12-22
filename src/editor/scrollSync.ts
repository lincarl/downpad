// Best-effort scroll-position sync between the two split panes (§5.3, §6.1): the
// document (WYSIWYG) view and the Markdown source view. The same canonical
// markdown renders with very different block heights in each (a code block,
// image, or table is a different size in the document than in the raw source),
// and Crepe exposes no source map, so there's no exact line↔pixel correspondence
// to anchor on. Instead the panes are kept at the same *fractional* position:
// when one is scrolled, the other is moved to the same percentage of its own
// scrollable range. Good enough to keep the same region of the document in view
// in both panes while the user scrolls either one. The split's row alignment
// (splitAlign.ts) adds space until both panes have the same height and their
// rows start at the same heights, so the same fraction is the same position
// and the panes show the same rows side by side.
//
// Both panes scroll on their `.editor-pane` wrapper (overflow:auto in the split;
// see app.css §6.1 — CodeMirror runs height:auto so the wrapper scrolls, not
// `.cm-scroller`), so we listen on those wrapper elements directly.

/**
 * The `scrollTop` for `dst` that places it at the same fractional position as
 * `src`. Returns 0 when either pane can't scroll (content fits), which is the
 * only sensible mirror of a non-scrollable source. Pure (no DOM writes) so the
 * mapping is unit-testable without layout.
 */
export function mirroredScrollTop(
  src: { scrollTop: number; scrollHeight: number; clientHeight: number },
  dst: { scrollHeight: number; clientHeight: number },
): number {
  const srcMax = src.scrollHeight - src.clientHeight;
  const dstMax = dst.scrollHeight - dst.clientHeight;
  if (srcMax <= 0 || dstMax <= 0) return 0;
  const ratio = src.scrollTop / srcMax;
  // Clamp: sub-pixel rounding (or a momentarily over-scrolled source) must never
  // push the destination past its own range.
  return Math.max(0, Math.min(dstMax, ratio * dstMax));
}

/** How long the user-scrolled pane stays the "driver" after its last scroll, so
 *  the mirrored pane's resulting scroll event is recognised as our own echo and
 *  ignored rather than fed back. Long enough to outlast the echo (which arrives
 *  within a frame), short enough that flicking the other pane feels responsive. */
const DRIVER_RELEASE_MS = 150;

/** How long `suppressNext()` ignores scrolls. Long enough to cover the async
 *  scroll event a programmatic scroll dispatches (~1 frame later); short enough
 *  that a real user scroll a moment afterwards still syncs. */
const SUPPRESS_MS = 100;

/**
 * Two-way fractional scroll sync between a pair of scroll containers.
 *
 * Feedback is the whole problem: mirroring A's scroll into B fires a scroll event
 * on B, which would mirror straight back into A, and so on. The guard is a
 * single "driver" lock — the pane the user is actually scrolling. While a driver
 * is set, the *other* pane's scroll events are treated as the programmatic echo
 * and dropped. The lock is released a short time (`DRIVER_RELEASE_MS`) after the
 * driver's last scroll, so continuous scrolling keeps driving without the panes
 * fighting, yet the roles can swap once the user moves to the other pane.
 */
export class ScrollSync {
  private a: HTMLElement | null = null;
  private b: HTMLElement | null = null;
  private driver: HTMLElement | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressing = false;
  /** The pane the app scrolled last without the other following
   *  (`suppressNext`), until the user scrolls. */
  private ahead: HTMLElement | null = null;
  private suppressTimer: ReturnType<typeof setTimeout> | null = null;
  /** Where the app scrolled a pane itself (`scrollQuietly`), whose scroll
   *  event is then not taken for the user's. */
  private readonly expected = new Map<HTMLElement, number>();

  /** Listen on both panes and mirror either one's scroll into the other.
   *  Idempotent for the same pair; rewires (and drops the old listeners) when the
   *  elements change, e.g. after a pane rebuild or tab switch. */
  connect(a: HTMLElement, b: HTMLElement): void {
    if (this.a === a && this.b === b) return;
    this.disconnect();
    this.a = a;
    this.b = b;
    a.addEventListener("scroll", this.onScroll, { passive: true });
    b.addEventListener("scroll", this.onScroll, { passive: true });
  }

  /** Ignore scrolls for a brief window. Call right before a scroll the app
   *  starts itself, such as find scrolling to a match, which happens per
   *  keystroke during incremental search. Without this such a scroll would be
   *  mistaken for a user gesture and jerk the other pane. Genuine
   *  wheel/keyboard/drag scrolling a moment later still syncs. */
  suppressNext(): void {
    this.suppressing = true;
    if (this.suppressTimer != null) clearTimeout(this.suppressTimer);
    this.suppressTimer = setTimeout(() => {
      this.suppressing = false;
      this.suppressTimer = null;
    }, SUPPRESS_MS);
  }

  /** Scroll `el` to `top` without the scroll counting as the user's, as the
   *  split's row alignment does when it changes the space in the panes. Only
   *  the scroll event that lands there is ignored, so a scroll the user makes
   *  meanwhile still syncs. */
  scrollQuietly(el: HTMLElement, top: number): void {
    const before = el.scrollTop;
    el.scrollTop = top;
    // A pane that was there already, or cannot scroll there, sends no event.
    if (el.scrollTop !== before) this.expected.set(el, el.scrollTop);
  }

  /** The pane the user scrolls now, which the other one follows, or null. */
  driving(): HTMLElement | null {
    return this.driver;
  }

  /** Whether find has scrolled `el` and the other pane shows another place. */
  isAhead(el: HTMLElement): boolean {
    return this.ahead === el;
  }

  /** Stop syncing and release everything. Safe to call when not connected. */
  disconnect(): void {
    this.a?.removeEventListener("scroll", this.onScroll);
    this.b?.removeEventListener("scroll", this.onScroll);
    this.a = null;
    this.b = null;
    this.driver = null;
    this.suppressing = false;
    this.ahead = null;
    this.expected.clear();
    if (this.releaseTimer != null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    if (this.suppressTimer != null) {
      clearTimeout(this.suppressTimer);
      this.suppressTimer = null;
    }
  }

  private onScroll = (e: Event): void => {
    // A scroll the app started, such as find moving to a match, is not a user
    // gesture, so it does not drive the other pane.
    const src = e.currentTarget as HTMLElement;
    if (this.suppressing) {
      this.ahead = src;
      return;
    }
    const expected = this.expected.get(src);
    if (expected !== undefined) {
      this.expected.delete(src);
      if (Math.abs(src.scrollTop - expected) < 1) return;
    }
    // Drop the echo: the other pane is driving and this scroll is the one we just
    // applied to mirror it.
    if (this.driver !== null && this.driver !== src) return;
    const dst = src === this.a ? this.b : this.a;
    if (!dst) return;
    this.driver = src;
    this.ahead = null;
    if (this.releaseTimer != null) clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      this.driver = null;
      this.releaseTimer = null;
    }, DRIVER_RELEASE_MS);
    dst.scrollTop = mirroredScrollTop(src, dst);
  };
}

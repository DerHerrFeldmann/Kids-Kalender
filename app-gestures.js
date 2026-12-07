// app-gestures.js: month navigation and pointer gestures. changeMonth, paint-drag tracking,
// the swipe/slide between months, arrow-key day navigation and goToToday().

function changeMonth(delta) {
  state.displayedMonth = addMonths(state.displayedMonth, delta);
  render();
}

// Small on purpose: unlike the swipe gesture, a paint drag isn't fighting
// over "horizontal vs. vertical", just "did the finger move at all" — it
// only needs to tell a real drag apart from finger jitter during a tap.
const PAINT_DRAG_THRESHOLD = 8;

// Comfortably smaller than a day-cell, so stepping the segment at this
// spacing can't jump clean over a cell even on a fast flick.
const PAINT_DRAG_STEP = 12;

// Each touched cell decides its own next owner from its own current owner —
// the same nextOwner/COMBINE_TABLE rule a lone tap on that cell would have
// used — so dragging across a day already owned by the other parent turns
// it into a shared "both" day instead of silently overwriting it, exactly
// like tapping it individually would.
function paintCell(cell, drag) {
  const key = cell.dataset.date;
  if (!key || drag.touched.has(key)) return;
  drag.touched.add(key);
  const date = parseDateKey(key);
  setOwner(date, nextOwner(ownerAt(date), state.activeBrush));
  applyOwnerVisual(cell, date);
}

/**
 * A fast flick can deliver `pointermove` samples several cells apart, e.g.
 * only Mo/Do/Su of a week — `elementFromPoint` on the sample alone would
 * leave the cells in between unpainted. Walking the segment from the last
 * sample to this one at sub-cell spacing visits every cell the pointer
 * crossed, same as if the browser had delivered one sample per cell.
 */
function paintAlongSegment(drag, x, y, startCell) {
  const steps = Math.max(1, Math.ceil(Math.hypot(x - drag.lastX, y - drag.lastY) / PAINT_DRAG_STEP));
  // Two passes so hit-testing never reads layout that a previous step's own
  // paint just dirtied — interleaving would force a fresh layout per cell.
  // `startCell` (the drag's origin, painted on the same move that commits
  // it) joins this batch too, since it's already known and needs no read.
  const cells = startCell ? [startCell] : [];
  for (let i = 1; i <= steps; i++) {
    const px = drag.lastX + ((x - drag.lastX) * i) / steps;
    const py = drag.lastY + ((y - drag.lastY) * i) / steps;
    const target = document.elementFromPoint(px, py);
    const cell = target && target.closest(".day-cell");
    if (cell) cells.push(cell);
  }
  for (const cell of cells) paintCell(cell, drag);
  drag.lastX = x;
  drag.lastY = y;
}

/** Turns a pending press into a committed drag once it's moved far enough to count as one rather than a tap. */
function commitPaintDrag() {
  cancelPendingLongPress();
  longPressFired = true; // swallow the click the start cell would otherwise get once the pointer is released elsewhere
  paintDrag.committed = true;
  beginUndoBatch(); // whole drag undoes as one step, not one record per painted cell
  // Painting the start cell itself is left to the caller's paintAlongSegment
  // batch, not done here, so its write doesn't land ahead of that batch's reads.
}

/**
 * Tracks a paint drag once `pointerdown` on a day-cell has staged one (see
 * render()). Touch gives the pressed cell implicit pointer capture, so its
 * own `pointermove` won't fire for cells the finger passes over — instead
 * this listens on `document` and re-resolves the cell under the pointer via
 * `elementFromPoint` on every move, which also keeps working if the grid
 * happens to get rebuilt mid-drag (see the paintDrag guard in render()).
 */
function initPaintDragTracking() {
  document.addEventListener("pointermove", (event) => {
    if (!paintDrag || event.pointerId !== paintDrag.pointerId) return;
    let justCommitted = false;
    if (!paintDrag.committed) {
      const dx = event.clientX - paintDrag.startX;
      const dy = event.clientY - paintDrag.startY;
      if (Math.hypot(dx, dy) < PAINT_DRAG_THRESHOLD) return;
      commitPaintDrag();
      justCommitted = true;
    }
    paintAlongSegment(paintDrag, event.clientX, event.clientY, justCommitted ? paintDrag.startCell : null);
  });

  const endPaintDrag = (event) => {
    if (!paintDrag || event.pointerId !== paintDrag.pointerId) return;
    const wasCommitted = paintDrag.committed;
    flushPaintDrag();
    if (wasCommitted) {
      refreshChrome(); // cells are already repainted by applyOwnerVisual; only stats/handover/undo need it
    }
  };
  document.addEventListener("pointerup", endPaintDrag);
  document.addEventListener("pointercancel", endPaintDrag);
}

const SWIPE_THRESHOLD = 60;
const SLIDE_DURATION = 220; // ms for a button-triggered slide, or a drag's remaining distance

// Honors the OS "Bewegung reduzieren" setting: month changes then land
// instantly instead of sliding. A drag still follows the finger (direct
// manipulation, not animation).
function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isViewportSliding() {
  return document.getElementById("calendarViewport").classList.contains("sliding");
}

// Months have 5 or 6 week rows, so the incoming card's natural height can
// differ from the current one — this blends between them by how far the
// drag/slide has progressed (0 = still fully on cardHeight, 1 = fully on
// peekHeight) instead of snapping once the transition lands.
function blendedHeight(cardHeight, peekHeight, progress) {
  return cardHeight + (peekHeight - cardHeight) * progress;
}

/** Positions the live card and its preview neighbor for a given horizontal drag offset `dx`. */
function positionSlide(card, peekCard, peekDelta, dx, width) {
  const peekRestDx = (peekDelta > 0 ? width : -width) * inlineSign();
  card.style.transform = `translateX(${dx}px)`;
  peekCard.style.transform = `translateX(${peekRestDx + dx}px)`;
}

/**
 * Slides the calendar card the rest of the way off-screen to reveal `delta`
 * months away, like a page being pushed out while the next one is pushed in
 * from the other edge. `fromDx`/`peekCard` let a drag in progress (which
 * already built its own preview and moved partway) hand off into the same
 * motion instead of jumping; omit them for a plain button tap.
 */
// Drops the peek card and snaps the live card/viewport back to their
// resting (untransformed) state, without transitioning the reset itself —
// shared by slideToMonth's and cancelSlide's finish(), which differ only in
// whether they also commit a month change first.
function resetSlideDom(card, viewport, peekCard) {
  peekCard.remove();
  card.style.transition = "none";
  card.style.transform = "translateX(0px)";
  viewport.style.transition = "none";
  viewport.style.height = "";
  void card.offsetHeight; // force reflow so the reset above isn't transitioned
  card.style.transition = "";
  viewport.style.transition = "";
  viewport.classList.remove("sliding");
}

function slideToMonth(delta, fromDx = 0, existingPeekCard = null) {
  const viewport = document.getElementById("calendarViewport");
  const card = document.getElementById("calendarCard");
  const width = viewport.getBoundingClientRect().width;
  const targetDx = (delta > 0 ? -width : width) * inlineSign();

  viewport.classList.add("sliding");
  const peekCard = existingPeekCard || buildCardContent(addMonths(state.displayedMonth, delta));
  peekCard.classList.add("calendar-card--peek");
  if (!existingPeekCard) viewport.appendChild(peekCard);

  // Months have 5 or 6 week rows, so the card's own natural height can
  // differ from the incoming one — read both so the viewport's height (and
  // therefore everything below it, like the stats row) can be animated
  // right along with the slide instead of jumping once it lands.
  const cardHeight = card.getBoundingClientRect().height;
  const peekHeight = peekCard.getBoundingClientRect().height;

  const finish = () => {
    changeMonth(delta);
    resetSlideDom(card, viewport, peekCard);
  };

  card.style.transition = "none";
  peekCard.style.transition = "none";
  viewport.style.transition = "none";
  positionSlide(card, peekCard, delta, fromDx, width);
  viewport.style.height = `${blendedHeight(cardHeight, peekHeight, Math.abs(fromDx) / width)}px`;
  void card.offsetHeight;

  if (Math.abs(fromDx - targetDx) < 1 || prefersReducedMotion()) {
    finish(); // already fully there (e.g. a drag that reached the edge), or no animation wanted
    return;
  }

  card.style.transition = `transform ${SLIDE_DURATION}ms ease-out`;
  peekCard.style.transition = `transform ${SLIDE_DURATION}ms ease-out`;
  viewport.style.transition = `height ${SLIDE_DURATION}ms ease-out`;
  requestAnimationFrame(() => {
    card.style.transform = `translateX(${targetDx}px)`;
    peekCard.style.transform = "translateX(0px)";
    viewport.style.height = `${peekHeight}px`;
  });

  card.addEventListener("transitionend", function onEnd() {
    card.removeEventListener("transitionend", onEnd);
    finish();
  });
}

/** Arrow keys move between days the way the month is drawn: left/right one day (mirrored in RTL, where the week runs from the right), up/down one week. Tab still visits every day; the arrows are a shortcut, not a roving tabindex, so nothing that tabs through the grid changes. */
function onDayGridArrowKey(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const step = { ArrowLeft: -inlineSign(), ArrowRight: inlineSign(), ArrowUp: -7, ArrowDown: 7 }[event.key];
  const cells = [...event.currentTarget.children];
  const index = cells.indexOf(event.target);
  if (!step || index === -1) return;
  event.preventDefault();
  cells[index + step]?.focus();
}

/** Jumps straight back to the month containing today, from however many months away — the "Heute" affordance. */
function goToToday() {
  const todayMonth = startOfMonth(new Date());
  if (isDisplayingCurrentMonth() || isViewportSliding()) return;
  const delta =
    (todayMonth.getFullYear() - state.displayedMonth.getFullYear()) * 12 +
    (todayMonth.getMonth() - state.displayedMonth.getMonth());
  slideToMonth(delta);
}

/** Slides the card and its preview back flat without changing the month — a drag that didn't clear the threshold. */
function cancelSlide(fromDx, peekCard, peekDelta, width) {
  const viewport = document.getElementById("calendarViewport");
  const card = document.getElementById("calendarCard");

  const finish = () => resetSlideDom(card, viewport, peekCard);

  if (Math.abs(fromDx) < 1 || prefersReducedMotion()) {
    finish();
    return;
  }

  const cardHeight = card.getBoundingClientRect().height;

  card.style.transition = `transform ${SLIDE_DURATION}ms ease-out`;
  peekCard.style.transition = `transform ${SLIDE_DURATION}ms ease-out`;
  viewport.style.transition = `height ${SLIDE_DURATION}ms ease-out`;
  requestAnimationFrame(() => {
    positionSlide(card, peekCard, peekDelta, 0, width);
    viewport.style.height = `${cardHeight}px`;
  });

  card.addEventListener("transitionend", function onEnd() {
    card.removeEventListener("transitionend", onEnd);
    finish();
  });
}

/**
 * A horizontal drag on the calendar switches months, like a native paging
 * gesture: the next or previous month's card slides in from the edge in
 * real time as it's dragged — it follows the finger 1:1 rather than waiting
 * for release — and either finishes sliding into place or springs back flat
 * once you let go. It also has to interrupt whatever the day-cell underneath
 * was about to do (tap-to-color or a pending long-press note), since a real
 * swipe usually starts on top of a cell.
 */
function initSwipeNavigation() {
  const viewport = document.getElementById("calendarViewport");
  const card = document.getElementById("calendarCard");
  let startX = null;
  let startY = null;
  let startPointerId = null;
  let isSwiping = false;
  let width = 0;
  let peekCard = null;
  let peekDelta = 0;
  let lastDx = 0;
  let cardHeight = 0;
  let peekHeight = 0;
  // Both neighbour cards (delta -1 and +1), keyed by delta, so a hesitant
  // drag that wobbles back and forth across its own start point reuses the
  // one it already built instead of tearing down and rebuilding a 42-cell
  // card on every direction flip.
  let peeks = {};
  // Which direction(s) a pre-warm has already been scheduled for during this
  // press, so a run of sub-threshold moves in the same direction doesn't
  // queue up a redundant deferred build per move.
  let prewarmedDeltas = new Set();

  // Builds one neighbour card, appends it (parked off-screen, since nothing
  // has positioned it yet) and caches it in `peeks`. Shared by ensurePeek's
  // build-on-demand fallback and the pre-warm in the pointermove handler
  // below, so there's one place that creates the ~90-node subtree and
  // measures it.
  const buildPeek = (delta) => {
    const built = buildCardContent(addMonths(state.displayedMonth, delta));
    built.classList.add("calendar-card--peek");
    built.style.transition = "none";
    // Rest it off-screen right away (same formula as positionSlide's
    // peekRestDx for dx=0) — the pre-warm runs before any drag calls
    // positionSlide itself, so without this it would briefly sit stacked on
    // top of the visible card instead of hidden past the edge.
    const restWidth = viewport.getBoundingClientRect().width;
    built.style.transform = `translateX(${(delta > 0 ? restWidth : -restWidth) * inlineSign()}px)`;
    viewport.appendChild(built);
    const height = built.getBoundingClientRect().height; // measure once on build, not per move — content/height are fixed for this peek card
    const entry = { card: built, height };
    peeks[delta] = entry;
    return entry;
  };

  const ensurePeek = (delta) => {
    if (peekDelta === delta && peekCard) return;
    if (peekCard) positionSlide(card, peekCard, peekDelta, 0, width); // park the outgoing preview back at its resting edge instead of tearing it down
    peekDelta = delta;
    const entry = peeks[delta] || buildPeek(delta);
    peekCard = entry.card;
    peekHeight = entry.height;
  };

  // Drops the cached neighbour that lost out (if any), leaving only the one
  // the gesture actually committed to for slideToMonth/cancelSlide to remove.
  const discardOtherPeeks = (keepDelta) => {
    for (const [delta, cached] of Object.entries(peeks)) {
      if (Number(delta) !== keepDelta) cached.card.remove();
    }
    peeks = {};
  };

  // Drops every cached neighbour — used when a press ends without ever
  // becoming a swipe (a tap, or a long-press), so the pre-warm below doesn't
  // leave a card parked in the viewport forever with nothing to claim it.
  const discardAllPeeks = () => {
    for (const cached of Object.values(peeks)) cached.card.remove();
    peeks = {};
  };

  viewport.addEventListener("pointerdown", (event) => {
    if (isViewportSliding() || paintModeActive || startPointerId !== null) return; // a second finger touching down shouldn't hijack an in-progress gesture
    startPointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    isSwiping = false;
    prewarmedDeltas = new Set();
  });

  viewport.addEventListener("pointermove", (event) => {
    if (startX === null || event.pointerId !== startPointerId) return; // ignore other fingers while one gesture owns the drag
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!isSwiping) {
      // The very first few px already reveal which way this might go, well
      // before the 10px activation threshold. Pre-warm that direction's card
      // in a follow-up task now, so — for an actual swipe — it's already
      // built (and its height already measured) by the time the threshold
      // crosses, instead of paying for a ~90-node build + forced layout
      // inside that handler. Most presses are a tap or a vertical scroll and
      // never reach the threshold at all; those get cleaned up below
      // (discardAllPeeks) once the press ends without becoming a swipe.
      if (dx !== 0 && Math.abs(dx) > Math.abs(dy)) {
        const likelyDelta = dx * inlineSign() < 0 ? 1 : -1;
        if (!prewarmedDeltas.has(likelyDelta)) {
          prewarmedDeltas.add(likelyDelta);
          const pressPointerId = startPointerId;
          // Deliberately a plain macrotask (setTimeout) rather than
          // requestIdleCallback: idle callbacks can be delayed for many
          // frames under any load, which would defeat pre-warming a peek
          // card for a swipe that starts moving right away; a fast
          // follow-up task still keeps the ~90-node build out of this handler.
          setTimeout(() => {
            if (startPointerId !== pressPointerId) return; // this press already ended — the cache would just sit here unused
            if (!peeks[likelyDelta]) buildPeek(likelyDelta);
          }, 0);
        }
      }
      if (Math.abs(dx) <= 10 || Math.abs(dx) <= Math.abs(dy) * 1.5) return;
      isSwiping = true;
      try {
        viewport.setPointerCapture(event.pointerId); // keep receiving move/up even once the finger strays outside the card
      } catch {} // pointer already gone (rare race) — don't abort the drag setup below and leave width/height unmeasured
      viewport.classList.add("sliding");
      width = viewport.getBoundingClientRect().width;
      cardHeight = card.getBoundingClientRect().height; // measure once — the card's height can't change mid-drag
      viewport.style.height = `${cardHeight}px`; // pin explicit height so it can be animated instead of jumping
      card.style.transition = "none";
      cancelPendingLongPress();
      longPressFired = true; // swallow the click a real drag would otherwise leave behind
    }
    const clampedDx = Math.max(-width, Math.min(width, dx));
    lastDx = clampedDx;
    ensurePeek(clampedDx * inlineSign() < 0 ? 1 : -1);
    viewport.style.height = `${blendedHeight(cardHeight, peekHeight, Math.abs(clampedDx) / width)}px`;
    positionSlide(card, peekCard, peekDelta, clampedDx, width);
  });

  // Listen on document, not viewport: before the swipe threshold is crossed
  // there's no pointer capture yet, so a release over any other element
  // (e.g. dragged onto a footer button) would never reach a viewport-scoped
  // listener and would leave startPointerId stuck forever.
  document.addEventListener("pointerup", (event) => {
    if (event.pointerId !== startPointerId) return; // a second finger lifting shouldn't end someone else's gesture
    if (isSwiping) {
      const dx = Math.max(-width, Math.min(width, event.clientX - startX));
      discardOtherPeeks(peekDelta);
      // A stray extra pointer can move dx past the threshold in a direction
      // that doesn't match the tracked preview — drop it so slideToMonth's
      // fresh replacement doesn't leave it behind in the viewport.
      // Toward the inline-start edge (left, or right in RTL) goes forward.
      const forwardDx = dx * inlineSign();
      if (forwardDx <= -SWIPE_THRESHOLD) {
        if (peekDelta !== 1) peekCard.remove();
        slideToMonth(1, dx, peekDelta === 1 ? peekCard : null);
      } else if (forwardDx >= SWIPE_THRESHOLD) {
        if (peekDelta !== -1) peekCard.remove();
        slideToMonth(-1, dx, peekDelta === -1 ? peekCard : null);
      } else cancelSlide(dx, peekCard, peekDelta, width);
    } else discardAllPeeks(); // a tap/long-press never touched ensurePeek — drop whatever the pre-warm above may have built
    resetGestureState();
  });

  document.addEventListener("pointercancel", (event) => {
    if (event.pointerId !== startPointerId) return;
    if (isSwiping) {
      discardOtherPeeks(peekDelta);
      cancelSlide(lastDx, peekCard, peekDelta, width);
    } else discardAllPeeks();
    resetGestureState();
  });

  function resetGestureState() {
    startX = null;
    startY = null;
    startPointerId = null;
    isSwiping = false;
    peekCard = null;
    peekDelta = 0;
    lastDx = 0;
  }
}

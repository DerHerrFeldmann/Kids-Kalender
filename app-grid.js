// app-grid.js: the calendar grid. Day-cell building/visuals, the month card, render() and
// the chrome around it (title, handover/stats chips, undo button, app badge).

/** Textual equivalent of an owner's color, for aria-label — the color/split is otherwise the only cue for who has the child that day. */
function ownerLabelText(owner) {
  if (owner === "both") return t("owner.both", { p1: nameOf("p1"), p2: nameOf("p2") });
  if (owner === "p1" || owner === "p2") return nameOf(owner);
  return t("owner.none");
}

/** Whether the opt-in "Barrierefreiheit-Hilfen" are on (see initA11yAids()); the body class is the single source of truth, also for the CSS. */
function a11yAidsOn() {
  return document.body.classList.contains("a11y-aids");
}

/** First letter of a person's name, upper-cased, for the in-cell owner glyph (falls back to "?" for an empty name). */
function ownerInitial(name) {
  return (String(name || "").trim().charAt(0) || "?").toUpperCase();
}

/** Non-color cue for who owns a day (WCAG 1.4.1), shown only with the a11y aids on: the owner's initial, or both initials on a shared day. */
function ownerGlyph(owner) {
  if (owner === "both") return `${ownerInitial(nameOf("p1"))}${ownerInitial(nameOf("p2"))}`;
  if (owner === "p1" || owner === "p2") return ownerInitial(nameOf(owner));
  return "";
}

/** Applies owner-dependent classes/colors to an already-built cell — reused to repaint a cell live during a paint drag without rebuilding the whole grid. Also (re)builds the aria-label, since ownership and note presence are otherwise conveyed only by color/opacity and a bare dot. `info` lets a caller that already has describeCell(date)'s result (buildDayCell) pass it in instead of it being recomputed here. */
function applyOwnerVisual(cell, date, info = describeCell(date)) {
  cell.classList.remove("p1", "p2", "both");
  const { owner, split, hasNote, key } = info;
  if (owner !== "none") {
    cell.classList.add(owner);
  }
  if (split) {
    cell.style.setProperty("--cell-first", split.first);
    cell.style.setProperty("--cell-second", split.second);
    // The diagonal split's ink can't come from the global --p1-ink/--p2-ink:
    // .note-dot sits over the base fill (--cell-first) and .num sits over
    // the overlay triangle (--cell-second, see styles.css), and either one
    // can be either owner's color depending on splitOrder — so each side's
    // ink has to be computed straight from that side's own actual fill.
    cell.style.setProperty("--cell-first-ink", inkFor(split.first));
    const secondInk = inkFor(split.second);
    cell.style.setProperty("--cell-second-ink", secondInk);
    cell.style.setProperty("--cell-second-ink-on", inkOn(secondInk));
  } else {
    cell.style.removeProperty("--cell-first");
    cell.style.removeProperty("--cell-second");
    cell.style.removeProperty("--cell-first-ink");
    cell.style.removeProperty("--cell-second-ink");
    cell.style.removeProperty("--cell-second-ink-on");
  }
  // See ownerGlyph(); aria-hidden since the aria-label below already
  // announces the owner in full.
  const glyph = a11yAidsOn() ? ownerGlyph(owner) : "";
  let mark = cell.querySelector(".owner-mark");
  if (!glyph) {
    if (mark) mark.remove();
  } else {
    if (!mark) {
      mark = document.createElement("span");
      mark.className = "owner-mark";
      mark.setAttribute("aria-hidden", "true");
      cell.appendChild(mark);
    }
    mark.textContent = glyph;
  }
  const parts = [formatFullDate(date), ownerLabelText(owner)];
  if (hasNote) parts.push(t("aria.dayNote", { note: singleLine(state.notes[key]) }));
  if (cell.classList.contains("outside")) parts.push(t("aria.otherMonth"));
  if (cell.classList.contains("today")) parts.push(t("aria.today"));
  cell.setAttribute("aria-label", parts.join(t("aria.listSeparator")));
}

/** Builds a single day cell, styled but without the interactive listeners (added separately for the live grid). `todayKey` and `readOnly` are computed once by the caller building a whole grid (render(), buildCardContent()) instead of per cell. */
function buildDayCell(date, current, todayKey, readOnly) {
  const cell = document.createElement("button");
  cell.className = "day-cell";
  if (!current) {
    cell.classList.add("outside");
  }
  const info = describeCell(date);
  if (info.key === todayKey) {
    cell.classList.add("today");
    cell.setAttribute("aria-current", "date");
  }
  const { key, hasNote } = info;
  cell.dataset.date = key; // read back by paint-drag tracking, which finds cells via elementFromPoint rather than their own events
  cell.dataset.hasNote = hasNote ? "1" : "";
  setCellReadOnlyState(cell, readOnly);
  applyOwnerVisual(cell, date, info);
  const num = document.createElement("span");
  num.className = "num";
  num.textContent = formatDayNumber(date);
  cell.appendChild(num);
  if (hasNote) {
    const dot = document.createElement("span");
    dot.className = "note-dot";
    cell.appendChild(dot);
  }
  return cell;
}

/** Read-only viewers can only open days that have a note; the rest are inert. Space opens the note for assistive tech's benefit (see the keydown handler wired up in render()). */
function setCellReadOnlyState(cell, readOnly) {
  const inert = readOnly && !cell.dataset.hasNote;
  if (inert) {
    cell.setAttribute("aria-disabled", "true");
    cell.removeAttribute("aria-keyshortcuts");
  } else {
    cell.removeAttribute("aria-disabled");
    cell.setAttribute("aria-keyshortcuts", "Space");
  }
}

function fillWeekdayRow(container) {
  for (const symbol of weekdaySymbols()) {
    const span = document.createElement("span");
    span.textContent = symbol;
    container.appendChild(span);
  }
}

/** Builds a static, non-interactive calendar card for `month` — used as the sliding preview during a swipe. */
function buildCardContent(month) {
  const card = document.createElement("div");
  card.className = "calendar-card";
  // A picture of the next month while it slides in: not focusable, not read.
  card.inert = true;

  const weekdayRow = document.createElement("div");
  weekdayRow.className = "weekday-row";
  fillWeekdayRow(weekdayRow);
  card.appendChild(weekdayRow);

  const grid = document.createElement("div");
  grid.className = "day-grid";
  const todayKey = dateKey(new Date());
  const ro = isReadOnly();
  for (const { date, current } of buildMonthCells(month)) {
    grid.appendChild(buildDayCell(date, current, todayKey, ro));
  }
  card.appendChild(grid);

  return card;
}

/** Pushes the currently committed owner colors (and their derived inks) onto the document — shared by render() and the settings dialog's live color-input commit. */
function applyOwnerColorVars() {
  document.documentElement.style.setProperty("--p1-color", colorOf("p1"));
  document.documentElement.style.setProperty("--p2-color", colorOf("p2"));
  applyInkVars();
}

function isDisplayingCurrentMonth() {
  return dateKey(state.displayedMonth) === dateKey(startOfMonth(new Date()));
}

/** A focused button that disables itself drops keyboard focus to <body>; hand it to `fallbackId` first. */
function setDisabledKeepingFocus(button, disabled, fallbackId) {
  if (disabled && document.activeElement === button) document.getElementById(fallbackId).focus();
  button.disabled = disabled;
}

// The day the screen was last drawn for: "today", the handover chip and the
// badge all depend on it.
let renderedDayKey = dateKey(new Date());

/** Shrinks the large title just enough to fit beside the chevrons when the month's name is long in the active language ("septiembre de 2026"), like iOS's adjustsFontSizeToFitWidth; titles that fit keep the CSS size. */
function fitMonthTitle() {
  const title = document.getElementById("monthTitle");
  title.style.fontSize = "";
  if (title.scrollWidth <= title.clientWidth) return;
  const size = parseFloat(getComputedStyle(title).fontSize);
  title.style.fontSize = `${Math.floor((size * title.clientWidth) / title.scrollWidth)}px`;
}

function render() {
  renderedDayKey = dateKey(new Date());
  applyOwnerColorVars();

  const title = document.getElementById("monthTitle");
  const titleText = monthTitle(state.displayedMonth);
  if (title.textContent !== titleText) {
    title.textContent = titleText;
    fitMonthTitle();
  }
  setDisabledKeepingFocus(document.getElementById("todayBtn"), isDisplayingCurrentMonth(), "nextMonth");

  // The weekday names only change with the language, so the row is rebuilt
  // then rather than torn down and rebuilt on every render().
  const weekdayRow = document.getElementById("weekdayRow");
  if (weekdayRow.dataset.locale !== locale()) {
    weekdayRow.replaceChildren();
    fillWeekdayRow(weekdayRow);
    weekdayRow.dataset.locale = locale();
  }

  // A render() can land mid-long-press (e.g. switching months while a
  // press is pending); the grid below gets rebuilt either way, so any
  // scheduled note-dialog-open for the old cell must be cancelled with it.
  cancelPendingLongPress();
  // Likewise, a paint drag holds a reference to its start cell — if
  // something forces a render mid-drag (normally render() only happens
  // *after* the drag's own pointerup), that reference would go stale.
  // Flush whatever was already painted so it isn't silently lost, then drop it.
  flushPaintDrag();

  const grid = document.getElementById("dayGrid");
  // grid.innerHTML = "" below destroys whichever day-cell button currently
  // has keyboard focus (e.g. after Escape-closing the note dialog opened
  // via Space), silently stranding focus at <body> (WCAG 2.4.3). Remember
  // which date was focused so it can be re-focused once the new cell for
  // that date exists.
  const focusedCell = document.activeElement?.closest?.(".day-cell");
  const focusedDate = focusedCell?.dataset.date;
  const focusWasQuiet = Boolean(focusedCell?.classList.contains("quiet-focus"));
  grid.innerHTML = "";
  grid.classList.toggle("paint-mode", paintModeActive);
  const todayKey = dateKey(new Date());
  const ro = isReadOnly();
  for (const { date, current } of buildMonthCells(state.displayedMonth)) {
    const cell = buildDayCell(date, current, todayKey, ro);

    cell.addEventListener("pointerdown", (event) => {
      // longPressTimer/longPressFired are shared across all cells; a second
      // finger touching down elsewhere must not steal that slot from (or
      // reset the swallow flag for) whichever press already owns it.
      if (!event.isPrimary) return;
      longPressFired = false;
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        // The dialog is taking over this press; drop the pending drag so a
        // move afterwards doesn't flip this cell's color behind the modal.
        flushPaintDrag();
        openNoteDialog(date);
      }, 500);
      if (paintModeActive && !isReadOnly()) {
        // A second pointerdown before the previous drag's pointerup (e.g. a
        // right-click while still holding the left button) would otherwise
        // clobber an already-committed paintDrag without ever closing it.
        flushPaintDrag();
        paintDrag = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          startCell: cell,
          committed: false,
          touched: new Set(),
        };
      }
    });
    const cancelLongPress = (event) => {
      // Likewise, a second finger's release must not cancel the primary
      // press's still-pending timer.
      if (!event.isPrimary) return;
      cancelPendingLongPress();
    };
    cell.addEventListener("pointerup", cancelLongPress);
    cell.addEventListener("pointerleave", cancelLongPress);
    cell.addEventListener("pointercancel", cancelLongPress);
    // Keyboard-only equivalent of the pointer long-press: a day cell is a
    // <button>, so Enter/Space would otherwise only ever reach applyBrush
    // via the synthetic click, leaving openNoteDialog completely
    // unreachable without a pointer (WCAG 2.1.1). Space is free to
    // repurpose here since the native click it would trigger is prevented;
    // Enter keeps behaving like a tap (applyBrush), Space opens the note.
    cell.addEventListener("keydown", (event) => {
      // Read-only has no tap action, so Enter opens the note there too.
      if (event.key === " " || event.key === "Spacebar" || (event.key === "Enter" && isReadOnly())) {
        event.preventDefault();
        openNoteDialog(date);
      }
    });
    cell.addEventListener("click", () => {
      if (longPressFired) {
        longPressFired = false;
        return;
      }
      // Read-only has no brush, so a tap reads the note (empty days: no-op).
      if (isReadOnly()) openNoteDialog(date);
      else applyBrush(date, cell);
    });

    grid.appendChild(cell);
  }

  if (focusedDate) {
    const cell = grid.querySelector(`[data-date="${focusedDate}"]`);
    if (cell) focusQuietlyAfterPointer(cell, focusWasQuiet);
  }

  refreshChrome();
}

// A "both" cell's diagonal-split colors are baked into its own
// --cell-first/--cell-second at the point it's built (applyOwnerVisual),
// not read live from --p1-color/--p2-color like plain owner cells' fill —
// so a settings-only color change has to explicitly repaint already-rendered
// split cells, or they keep showing the old color until the next full
// render() (month change, reload, ...).
function refreshSplitCellColors() {
  for (const cell of document.querySelectorAll("#dayGrid .both")) {
    applyOwnerVisual(cell, parseDateKey(cell.dataset.date));
  }
}

// The Badging API works independently of push permission/subscription, so
// this keeps the home-screen icon's countdown in sync the moment the app is
// open (initial render or right after an edit) instead of only moving once
// a night when the server-side push fires.
function updateAppBadge(handover) {
  if (!("setAppBadge" in navigator)) return;
  if (!handover) {
    navigator.clearAppBadge();
    return;
  }
  const today = new Date();
  const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const daysLeft = Math.round((handover.date - todayMidnight) / 86400000);
  if (daysLeft > 0) {
    navigator.setAppBadge(daysLeft);
  } else {
    navigator.clearAppBadge();
  }
}

/** The parts of render() that depend on entries/settings but not on the grid's own DOM — split out so a single-cell repaint (applyBrush) can refresh them without rebuilding all 42 cells. */
function refreshChrome() {
  // The handover chip always refers to "today" (the next real-world switch),
  // while the stats row below refers to whichever month is displayed — these
  // can be very different periods (e.g. browsing to next March). Word each
  // row so its time scope is explicit, and reserve the handover row's height
  // via a same-shaped placeholder (rather than collapsing it with
  // display:none) so the stats row doesn't shift depending on whether a
  // handover happens to exist right now.
  const handover = findNextHandover(new Date());
  updateAppBadge(handover);
  // Nothing assigned yet (first launch): no card of empty answers — the tip
  // card above says what to do.
  document.getElementById("summaryCard").hidden = Object.keys(state.entries).length === 0;
  const handoverRow = document.getElementById("handoverRow");
  const handoverPlaceholder = document.getElementById("handoverPlaceholder");
  if (handover) {
    const name = nameOf(handover.toOwner);
    const color = colorOf(handover.toOwner);
    handoverRow.style.display = "";
    handoverPlaceholder.style.display = "none";
    document.getElementById("handoverDot").style.background = color;
    document.getElementById("handoverLabel").textContent = handoverText(name, handover.date);
    document.getElementById("handoverDate").textContent = formatShortDate(handover.date);
  } else {
    handoverRow.style.display = "none";
    handoverPlaceholder.style.display = "";
  }

  // The row says "Nächte" once (the month is the title right above), so each
  // chip only needs name and count; a month nobody has a night in has
  // nothing to say.
  const stats = monthStats(state.displayedMonth);
  document.querySelector(".stats-row").hidden = stats.p1 === 0 && stats.p2 === 0;
  document.getElementById("statsPeriod").textContent = t("stats.nights");
  for (const brush of ["p1", "p2"]) {
    document.getElementById(`${brush}StatDot`).style.background = colorOf(brush);
    document.getElementById(`${brush}StatLabel`).textContent = t("stats.chip", {
      name: nameOf(brush),
      nights: formatNights(stats[brush]),
    });
    document.getElementById(`${brush}Label`).textContent = nameOf(brush);
    document.getElementById(`${brush}Dot`).style.background = colorOf(brush);
  }
  updateBrushActiveStyles();
  setDisabledKeepingFocus(document.getElementById("undoBtn"), undoStack.length === 0, "paintModeBtn");
}

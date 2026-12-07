// app-editing.js: changing days. The undo stack, setOwner/applyBrush, the active brush and
// its segmented control, and the paint-mode button label.

function pushUndoBatch(batch) {
  undoStack.push(batch);
  if (undoStack.length > UNDO_STACK_LIMIT) {
    undoStack.shift();
  }
}

// `null` stands in for "key was absent" — entries/splitOrder values are
// always non-empty strings, so it can't collide with a real prior value.
function pushUndoRecord(key) {
  const record = {
    key,
    prevEntry: Object.prototype.hasOwnProperty.call(state.entries, key) ? state.entries[key] : null,
    prevSplitOrder: Object.prototype.hasOwnProperty.call(state.splitOrder, key) ? state.splitOrder[key] : null,
  };
  if (currentUndoBatch) {
    currentUndoBatch.push(record);
    return;
  }
  pushUndoBatch([record]);
}

// Opens a batch so a run of setOwner() calls (one paint drag) lands in the
// undo stack as a single entry; must be paired with commitUndoBatch() once
// the gesture ends, however it ends (pointerup, or a forced mid-drag render).
function beginUndoBatch() {
  currentUndoBatch = [];
}

function commitUndoBatch() {
  if (currentUndoBatch === null) return;
  const batch = currentUndoBatch;
  currentUndoBatch = null;
  if (batch.length === 0) return;
  pushUndoBatch(batch);
}

// Every place that nulls or replaces paintDrag outside of endPaintDrag's own
// pointerup/pointercancel handling (a forced render, a long-press stealing
// the gesture, a second pointerdown before release) must go through here —
// otherwise a committed drag's undo batch never closes and currentUndoBatch
// wedges open, silently swallowing all undo history from then on.
function flushPaintDrag() {
  if (paintDrag && paintDrag.committed) {
    commitUndoBatch();
    saveEntryState();
  }
  paintDrag = null;
}

// Restores entries + splitOrder for every date in the popped batch together,
// since a single tap (or drag-painted cell) can change both at once (e.g.
// "both" -> "p2" also clears splitOrder) and reverting only one half would
// leave the diagonal-split bookkeeping wrong. A batch holds one record per
// date (paintCell dedupes touches within a drag), so order doesn't matter.
function undoLastAction() {
  if (undoStack.length === 0 || isReadOnly()) return;
  const batch = undoStack.pop();
  // A batch's dates can be out of view by now (month navigation doesn't
  // touch undoStack) — jump back to the batch's month first, or the revert
  // would land invisibly on whatever month happens to be on screen.
  state.displayedMonth = startOfMonth(parseDateKey(batch[0].key));
  for (const { key, prevEntry, prevSplitOrder } of batch) {
    if (prevEntry === null) {
      delete state.entries[key];
    } else {
      state.entries[key] = prevEntry;
    }
    if (prevSplitOrder === null) {
      delete state.splitOrder[key];
    } else {
      state.splitOrder[key] = prevSplitOrder;
    }
  }
  saveEntryState();
  render();
}

/** Writes `owner` for one date, including the "both" splitOrder bookkeeping and undo tracking — no save/render, so drag-painting can call this per cell and only flush once. */
function setOwner(date, owner) {
  const key = dateKey(date);
  pushUndoRecord(key);
  if (owner === "none") {
    delete state.entries[key];
  } else {
    state.entries[key] = owner;
  }
  if (owner === "both") {
    // Combining to "both" always layers the active brush on top of the
    // other one — true for a single tap (COMBINE_TABLE only reaches "both"
    // from the non-active owner) and for drag-painting, where a cell can
    // jump straight from "none" to "both" with no prior owner of its own.
    // Deriving it from activeBrush instead of the cell's own prior state
    // keeps every cell touched by one drag on the same diagonal split.
    state.splitOrder[key] = state.activeBrush === "p1" ? "p2" : "p1";
  } else {
    delete state.splitOrder[key];
  }
}

/** A tap only ever changes the one tapped cell, so — unlike a month change or restore — it doesn't need render()'s full grid teardown; repainting that cell plus the chrome that depends on the entries (handover/stats/undo) is enough. */
function applyBrush(date, cell) {
  if (isReadOnly()) return;
  setOwner(date, nextOwner(ownerAt(date), state.activeBrush));
  saveEntryState();
  applyOwnerVisual(cell, date);
  refreshChrome();
}

function setActiveBrush(brush) {
  state.activeBrush = brush;
  saveBrush();
  updateBrushActiveStyles();
}

/** Somewhere safe for focus when the focused control goes away (a dismissed tip). */
function focusActiveBrush() {
  document.getElementById(state.activeBrush === "p1" ? "p1Brush" : "p2Brush").focus();
}

function updateBrushActiveStyles() {
  for (const brush of ["p1", "p2"]) {
    const btn = document.getElementById(brush === "p1" ? "p1Brush" : "p2Brush");
    const selected = state.activeBrush === brush;
    btn.setAttribute("aria-checked", selected ? "true" : "false");
    btn.tabIndex = selected ? 0 : -1;
  }
  // Moves the segmented control's thumb (.brush-group::before).
  document.querySelector(".brush-group").dataset.active = state.activeBrush;
}

/** "Auswählen" / "Fertig": the select-mode toggle names what a tap does next. That visible word is also its accessible name (WCAG 2.5.3, see index.html); "Mehrere Tage auswählen" is its description and aria-pressed carries the state. */
function updatePaintModeButton() {
  document.getElementById("paintModeBtn").textContent = t(paintModeActive ? "nav.done" : "nav.select");
}

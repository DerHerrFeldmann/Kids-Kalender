// Every user-visible string comes from the dictionaries in locales/ (see
// i18n.js); dates and numbers are formatted for the active UI language.
function t(key, params) {
  return I18n.t(key, params);
}

function locale() {
  return I18n.locale();
}

/** Right-to-left UI (Arabic): the calendar, toolbar and swipes mirror. */
function isRtl() {
  return I18n.dir() === "rtl";
}

/** +1 when "later" lies to the right (LTR), -1 when it lies to the left (RTL): the next month slides in from the inline-end edge, and a swipe toward the inline-start edge goes forward. */
function inlineSign() {
  return isRtl() ? -1 : 1;
}

/** A day of the month in the active locale's digits ("14", or "١٤" on an ar-EG device), the same digits the cell's spoken label and the month title use: a voice-control user says what they see (WCAG 2.5.3). */
function formatDayNumber(date) {
  return new Intl.NumberFormat(locale(), { useGrouping: false }).format(date.getDate());
}

/** Monday-first short weekday names ("Mo", "Di", … / "Mon", "Tue", …), without the abbreviation dot some locales add. Where the "short" form is really the full name (Arabic: "الأربعاء"), the narrow one ("ر") as in iOS Calendar: seven full names don't fit a phone's columns. */
function weekdaySymbols() {
  // 1 January 2024 was a Monday.
  const names = (weekday) => {
    const format = new Intl.DateTimeFormat(locale(), { weekday });
    return Array.from({ length: 7 }, (_, i) => format.format(new Date(2024, 0, 1 + i)).replace(/\.$/, ""));
  };
  const short = names("short");
  return short.some((name) => name.length > 5) ? names("narrow") : short;
}

// Mirrors --outside-opacity from styles.css, which the DOM grid applies
// directly via CSS. The canvas export can't use CSS, so it reads the same
// value here rather than hardcoding a second copy of the number.
const OUTSIDE_MONTH_OPACITY =
  parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--outside-opacity")) || 0.7;

// The default names ("Papa"/"Mama", "Dad"/"Mom") come from the UI language,
// see defaultName(); they're filled in by sanitizeSettings() in loadState().
const DEFAULT_SETTINGS = {
  p1Color: "#a3cf8f",
  p2Color: "#f7dd86",
};

const DEFAULT_NAME_KEYS = { p1Name: "defaults.p1Name", p2Name: "defaults.p2Name" };

function defaultName(settingsKey) {
  return t(DEFAULT_NAME_KEYS[settingsKey]);
}

// The two owner fills come from a free-choice <input type="color"> (any of
// 16M hex values, see Einstellungen), so the day number/note-dot/today-ring
// drawn on top of a fill can't stay legible with one hardcoded dark ink —
// it has to be picked per fill. DARK_INK/LIGHT_INK are the only two inks we
// ever use; inkFor() below picks whichever gives higher WCAG contrast
// against a given fill.
const DARK_INK = "#1c1c1e";
const LIGHT_INK = "#ffffff";

function hexToRgb(hex) {
  let h = hex.slice(1);
  if (h.length === 3 || h.length === 4) {
    h = h.split("").map((c) => c + c).join("");
  }
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

function relativeLuminance({ r, g, b }) {
  const srgb = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
}

function contrastRatio(lumA, lumB) {
  const [lighter, darker] = lumA >= lumB ? [lumA, lumB] : [lumB, lumA];
  return (lighter + 0.05) / (darker + 0.05);
}

/** Whichever of DARK_INK/LIGHT_INK reads better (WCAG contrast) on top of `fillHex`. */
function inkFor(fillHex) {
  const fillLum = relativeLuminance(hexToRgb(fillHex));
  const darkContrast = contrastRatio(fillLum, relativeLuminance(hexToRgb(DARK_INK)));
  const lightContrast = contrastRatio(fillLum, relativeLuminance(hexToRgb(LIGHT_INK)));
  return darkContrast >= lightContrast ? DARK_INK : LIGHT_INK;
}

/** The ink to put on top of an inkFor(...)-colored surface itself (e.g. the digit inside the today-ring) — inkFor() only ever returns one of two fixed constants, so its "on" color is simply the other one. */
function inkOn(ink) {
  return ink === DARK_INK ? LIGHT_INK : DARK_INK;
}

/** Recomputes --p1-ink/--p2-ink (+ their "-on" counterparts for the today-ring digit) from the currently committed owner colors and pushes them onto the document, so painted-cell text stays legible no matter which hex the color wells picked. */
function applyInkVars() {
  const root = document.documentElement.style;
  const p1Ink = inkFor(colorOf("p1"));
  const p2Ink = inkFor(colorOf("p2"));
  root.setProperty("--p1-ink", p1Ink);
  root.setProperty("--p1-ink-on", inkOn(p1Ink));
  root.setProperty("--p2-ink", p2Ink);
  root.setProperty("--p2-ink-on", inkOn(p2Ink));
}

const state = {
  displayedMonth: startOfMonth(new Date()),
  entries: {},
  notes: {},
  // For "both" days: which brush ("p1" or "p2") was already on the day
  // before the tap that combined it, so that color stays on the left/first
  // side of the diagonal split.
  splitOrder: {},
  settings: { ...DEFAULT_SETTINGS },
  activeBrush: "p1",
};

// Set while a long-press note-dialog is open, so the click event that
// follows the release on touch devices doesn't also cycle the brush color.
let noteEditingDate = null;
let longPressTimer = null;
let longPressFired = false;

function cancelPendingLongPress() {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

// Whether the "Auswählen" (select mode) toggle is on; while it is, day-cell drags
// paint instead of the viewport treating horizontal motion as a month swipe.
let paintModeActive = false;
// Set for the duration of one pointer press-and-maybe-drag in paint mode.
// `committed` flips true once the movement threshold is crossed, at which
// point `owner` (decided once, from the first cell) is locked in; a press
// that never crosses the threshold stays uncommitted and is left for the
// normal click handler to treat as a plain tap.
let paintDrag = null;

// In-memory only — an undo history doesn't need to survive a reload, and
// persisting it would mean reconciling it with edits made elsewhere (backup
// restore, another tab) between sessions.
// Each entry is a *batch*: the list of per-date records for one user
// gesture, so undoLastAction() reverts a whole tap or a whole paint drag in
// one step instead of one cell at a time.
let undoStack = [];
const UNDO_STACK_LIMIT = 20;

// Set for the duration of one paint drag so every cell it touches lands in
// the same undo batch; null outside a drag, when pushUndoRecord() commits
// each record as its own single-record batch (a plain tap).
let currentUndoBatch = null;

function startOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function addMonths(date, count) {
  return new Date(date.getFullYear(), date.getMonth() + count, 1);
}

function dateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseDateKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function mondayIndex(date) {
  return (date.getDay() + 6) % 7; // Monday = 0 ... Sunday = 6
}

function addDays(date, count) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + count);
}

function ownerAt(date) {
  return state.entries[dateKey(date)] || "none";
}

function colorOf(brush) {
  return brush === "p1" ? state.settings.p1Color : state.settings.p2Color;
}

function nameOf(brush) {
  return brush === "p1" ? state.settings.p1Name : state.settings.p2Name;
}

/**
 * For a "both" day, decides which color starts the diagonal split (the base
 * fill) and which finishes it (the overlay triangle). This follows tap
 * order: whichever brush was on the day first (before the tap that combined
 * it into "both") stays on the left/first side; see `state.splitOrder`,
 * which `applyBrush` records at the moment of combining.
 */
function splitColorsFor(date) {
  const recorded = state.splitOrder[dateKey(date)];
  const firstBrush = recorded === "p1" || recorded === "p2" ? recorded : "p2";
  const secondBrush = firstBrush === "p1" ? "p2" : "p1";
  return { first: colorOf(firstBrush), second: colorOf(secondBrush) };
}

/** Everything both the DOM grid and the canvas export need to know about one day. */
function describeCell(date) {
  const key = dateKey(date);
  const owner = ownerAt(date);
  return {
    key,
    owner,
    hasNote: Boolean(state.notes[key]),
    split: owner === "both" ? splitColorsFor(date) : null,
  };
}

/**
 * Returns one entry per grid cell, including the tail end of the previous
 * month and the start of the next one so the 7-column grid is always full.
 * `current` marks whether the date actually belongs to `displayedMonth`.
 */
function buildMonthCells(displayedMonth) {
  const year = displayedMonth.getFullYear();
  const month = displayedMonth.getMonth();
  const firstOfMonth = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const leading = mondayIndex(firstOfMonth);

  const cells = [];
  for (let i = leading; i > 0; i--) {
    cells.push({ date: addDays(firstOfMonth, -i), current: false });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    cells.push({ date: new Date(year, month, day), current: true });
  }
  const lastOfMonth = new Date(year, month, daysInMonth);
  for (let i = 1; cells.length % 7 !== 0; i++) {
    cells.push({ date: addDays(lastOfMonth, i), current: false });
  }
  return cells;
}

/** "August 2026" — the large title, and also used mid-sentence (import/share dialogs, share image). */
function monthTitle(date) {
  return date.toLocaleDateString(locale(), { month: "long", year: "numeric" });
}

/** The handover chip: who takes over and how far away that is ("Wechsel zu Mama morgen", "… in 3 Tagen"). findNextHandover() starts at tomorrow, so "today" never occurs. */
function handoverText(name, date) {
  const now = new Date();
  const days = Math.round((date - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
  return days === 1 ? t("handover.tomorrow", { name }) : t("handover.inDays", { name, count: days });
}

const COMBINE_TABLE = {
  "none:p1": "p1",
  "none:p2": "p2",
  "p1:p1": "none",
  "p2:p2": "none",
  "p1:p2": "both",
  "p2:p1": "both",
  "both:p1": "p2",
  "both:p2": "p1",
};

function nextOwner(current, brush) {
  return COMBINE_TABLE[`${current}:${brush}`];
}

/** Counts nights per parent in a month; a "both" day counts as half a night each. */
function monthStats(displayedMonth) {
  const year = displayedMonth.getFullYear();
  const month = displayedMonth.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  let p1 = 0;
  let p2 = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const owner = ownerAt(new Date(year, month, day));
    if (owner === "p1") p1 += 1;
    else if (owner === "p2") p2 += 1;
    else if (owner === "both") {
      p1 += 0.5;
      p2 += 0.5;
    }
  }
  return { p1, p2 };
}

function formatNights(n) {
  return n.toLocaleString(locale(), { maximumFractionDigits: 1 });
}

const HANDOVER_HORIZON_DAYS = 60;

/**
 * Only a switch into "p1" or "p2" counts as an announceable handover: a run
 * of unfilled days ahead just means nobody's scheduled it yet (not a real
 * switch), and a move into "both" is custody becoming shared rather than one
 * parent taking sole charge. A move *out of* "both" (or out of "none") into
 * a single person does count, since that's the moment someone takes over.
 */
function findNextHandover(fromDate) {
  // Track the previous day's owner (not just today's), so a switch back to
  // today's parent after a shared/unfilled stretch still counts as a handover.
  let prevOwner = ownerAt(fromDate);
  for (let i = 1; i <= HANDOVER_HORIZON_DAYS; i++) {
    const date = addDays(fromDate, i);
    const owner = ownerAt(date);
    if ((owner === "p1" || owner === "p2") && owner !== prevOwner) {
      return { date, fromOwner: prevOwner, toOwner: owner };
    }
    // Skip "none" days: a gap shouldn't reset who the last real owner was.
    if (owner !== "none") prevOwner = owner;
  }
  return null;
}

// A separate walk rather than a generalization of findNextHandover: that
// function's exact "first match or null" contract is pinned by dedicated
// regression tests, and this feeds an unrelated feature (push-notification
// sync, see "Push-Benachrichtigungen" below) that has no reason to risk
// that contract just to share a loop.
function listUpcomingHandovers(fromDate) {
  const handovers = [];
  let prevOwner = ownerAt(fromDate);
  for (let i = 1; i <= HANDOVER_HORIZON_DAYS; i++) {
    const date = addDays(fromDate, i);
    const owner = ownerAt(date);
    if ((owner === "p1" || owner === "p2") && owner !== prevOwner) {
      handovers.push({ date, fromOwner: prevOwner, toOwner: owner });
    }
    if (owner !== "none") prevOwner = owner;
  }
  return handovers;
}

// Plain JSON-object fields, each independently loaded/saved under its own
// localStorage key so a corrupt value in one can't wipe the others.
const JSON_FIELDS = {
  entries: "kk.entries",
  notes: "kk.notes",
  splitOrder: "kk.splitOrder",
};
const SETTINGS_STORAGE_KEY = "kk.settings";
const ACTIVE_BRUSH_STORAGE_KEY = "kk.activeBrush";
const NOTES_HINT_DISMISSED_STORAGE_KEY = "kk.notesHintDismissed";
// Device-local on purpose: kept out of state.settings so sync, backup and
// restore never carry one person's accessibility needs to another device.
const A11Y_AIDS_STORAGE_KEY = "kk.a11yAids";

// A literal "null"/number/array/etc is valid JSON but not a usable map.
function asPlainObjectOrFallback(value, fallback) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
}

function loadJSON(storageKey, fallback) {
  try {
    const raw = localStorage.getItem(storageKey);
    // Fall back rather than handing e.g. null or [] on to the owner migration.
    return asPlainObjectOrFallback(raw ? JSON.parse(raw) : fallback, fallback);
  } catch {
    return fallback;
  }
}

function saveJSON(stateKey) {
  localStorage.setItem(JSON_FIELDS[stateKey], JSON.stringify(state[stateKey]));
}

// "both" days keep a splitOrder entry alongside their entries entry (see
// setOwner), so the two always need persisting together.
function saveEntryState() {
  saveJSON("entries");
  saveJSON("splitOrder");
  onLocalChange();
}

// Only these hold owner values ("mine"/"ex"/"p1"/"p2"); notes are free-form
// user text and must not be run through the owner migration below.
const OWNER_MAP_FIELDS = new Set(["entries", "splitOrder"]);

// One-time migration from the original "mine"/"ex" naming to the neutral
// "p1"/"p2" scheme, so a calendar already filled in before this rename
// keeps working instead of losing its data.
function migrateLegacyOwner(value) {
  if (value === "mine") return "p1";
  if (value === "ex") return "p2";
  return value;
}

const VALID_OWNERS = new Set(["p1", "p2", "both"]);

function migrateLegacyOwnerMap(map) {
  const migrated = {};
  for (const [key, value] of Object.entries(map)) {
    const owner = migrateLegacyOwner(value);
    // Drop anything else (corrupt/hand-edited backup) instead of letting it
    // reach classList.add later, where a stray space would throw and brick render().
    if (VALID_OWNERS.has(owner)) {
      // defineProperty (not migrated[key] = owner) so a "__proto__" key from
      // an imported backup lands as a plain own property instead of invoking
      // the accessor and re-parenting `migrated` into an undeletable entry.
      Object.defineProperty(migrated, key, { value: owner, writable: true, enumerable: true, configurable: true });
    }
  }
  return migrated;
}

const LEGACY_SETTINGS_KEYS = {
  mineName: "p1Name",
  exName: "p2Name",
  mineColor: "p1Color",
  exColor: "p2Color",
};

const HEX_COLOR_RE = /^#[0-9a-f]{3,8}$/i;

const OTHER_OWNER_COLOR_KEY = { p1Color: "p2Color", p2Color: "p1Color" };

// Below this Euclidean RGB distance (max ~441.7), two owner colors read as
// "the same" at a glance -- and colour is the *only* thing distinguishing
// Person 1 from Person 2 anywhere in the UI (grid cells, stat dots, brush
// dots, the diagonal "both" split), so anything this close makes those
// undecodable.
const MIN_OWNER_COLOR_DISTANCE = 60;

function colorDistance(hexA, hexB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  return Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2);
}

function rgbToHex({ r, g, b }) {
  return (
    "#" +
    [r, g, b]
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0"))
      .join("")
  );
}

// If `hex` is too close to `otherHex` to stay visually distinguishable,
// nudge it to its RGB inverse (guaranteed far away in color space), falling
// back to whichever of black/white is furthest from `otherHex` for the rare
// case where a color sits close to its own inverse (grays).
function resolveOwnerColorCollision(hex, otherHex) {
  if (colorDistance(hex, otherHex) >= MIN_OWNER_COLOR_DISTANCE) return hex;
  const rgb = hexToRgb(hex);
  const inverted = rgbToHex({ r: 255 - rgb.r, g: 255 - rgb.g, b: 255 - rgb.b });
  if (colorDistance(inverted, otherHex) >= MIN_OWNER_COLOR_DISTANCE) return inverted;
  return colorDistance("#000000", otherHex) >= colorDistance("#ffffff", otherHex) ? "#000000" : "#ffffff";
}

// Settings can come from localStorage or an imported backup file, both of
// which a hand-edited/malicious file fully controls. Colors flow straight
// into CSS custom properties (styles.css), so anything other than a plain
// hex value (e.g. "url(https://evil.example/x)") would let a poisoned file
// turn the offline app into a network beacon on every render. Reset
// anything that isn't a valid hex color back to the default instead of
// trusting the file.
function sanitizeSettings(settings) {
  for (const key of ["p1Color", "p2Color"]) {
    if (typeof settings[key] !== "string" || !HEX_COLOR_RE.test(settings[key])) {
      settings[key] = DEFAULT_SETTINGS[key];
    }
  }
  // A hand-edited file (or one written before this check existed) can carry
  // two identical/near-identical owner colors, which is just as undecodable
  // as picking them live in the settings dialog -- resolve it the same way.
  settings.p2Color = resolveOwnerColorCollision(settings.p2Color, settings.p1Color);
  for (const key of ["p1Name", "p2Name"]) {
    settings[key] = String(settings[key] ?? "").trim() || defaultName(key);
  }
  return settings;
}

// Migrates old mine*/ex* keys into `state.settings` only as a fallback for
// the case where the new key was never set, and deletes them afterwards. A
// saved blob can carry both (a pre-rename save merged with newer p1*/p2*
// edits since); unconditionally applying the legacy key here would keep
// clobbering every fresh edit with the years-old value on every single load,
// since nothing ever removed it from the persisted JSON before now.
function mergeLegacySettings(savedSettings) {
  state.settings = { ...state.settings, ...savedSettings };
  for (const [legacyKey, newKey] of Object.entries(LEGACY_SETTINGS_KEYS)) {
    if (savedSettings[legacyKey] !== undefined && savedSettings[newKey] === undefined) {
      state.settings[newKey] = savedSettings[legacyKey];
    }
    delete state.settings[legacyKey];
  }
  sanitizeSettings(state.settings);
}

function loadState() {
  for (const [stateKey, storageKey] of Object.entries(JSON_FIELDS)) {
    const loaded = loadJSON(storageKey, {});
    state[stateKey] = OWNER_MAP_FIELDS.has(stateKey) ? migrateLegacyOwnerMap(loaded) : loaded;
  }
  try {
    const savedSettings = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY));
    if (savedSettings) mergeLegacySettings(savedSettings);
  } catch {
    // ignore malformed settings, defaults stay in place
  }
  // Fills in the default names when nothing (or nothing usable) was saved.
  sanitizeSettings(state.settings);
  const savedBrush = migrateLegacyOwner(localStorage.getItem(ACTIVE_BRUSH_STORAGE_KEY));
  if (savedBrush === "p1" || savedBrush === "p2") {
    state.activeBrush = savedBrush;
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings));
}

function saveBrush() {
  localStorage.setItem(ACTIVE_BRUSH_STORAGE_KEY, state.activeBrush);
}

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

/** Solid fill of an owner cell on the canvas, or undefined for "both" (split fill). */
function fillOf(owner) {
  return { none: LIGHT_INK, p1: colorOf("p1"), p2: colorOf("p2") }[owner];
}

function drawCellBackground(ctx, rect, info, rtl = false) {
  const { x, y, w, h } = rect;
  const solid = fillOf(info.owner);
  if (solid) {
    ctx.fillStyle = solid;
    ctx.fillRect(x, y, w, h);
    return;
  }
  // both: see splitColorsFor() for how first/second are decided
  ctx.fillStyle = info.split.first;
  ctx.fillRect(x, y, w, h);
  // The second fill: the top-right triangle (top-left in RTL), as in the
  // CSS gradient.
  ctx.fillStyle = info.split.second;
  ctx.beginPath();
  if (rtl) {
    ctx.moveTo(x + w, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + h);
  } else {
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
  }
  ctx.closePath();
  ctx.fill();
}

const CANVAS_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';

function canvasFont(weight, size) {
  return `${weight} ${size}px ${CANVAS_FONT_FAMILY}`;
}

function drawCalendarToCanvas(canvas) {
  const cells = buildMonthCells(state.displayedMonth);
  const cols = 7;
  const rows = cells.length / 7;
  const cellW = 108;
  const cellH = 132;
  const headerH = 110;
  const weekdayH = 56;
  const width = cellW * cols;
  const height = headerH + weekdayH + cellH * rows;

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  // RTL: the image mirrors like the app (week runs from the right, numbers
  // top right); `start`/`end` alignment then follows ctx.direction.
  const rtl = isRtl();
  ctx.direction = rtl ? "rtl" : "ltr";
  const colX = (col) => (rtl ? cols - 1 - col : col) * cellW;

  ctx.fillStyle = LIGHT_INK;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = DARK_INK;
  ctx.font = canvasFont(700, 46);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(monthTitle(state.displayedMonth), width / 2, 42);

  // Legend: colored dot + name per parent, centered under the title.
  // In RTL the entries run from the right, each dot right of its name.
  ctx.font = canvasFont(600, 22);
  ctx.textAlign = "left";
  const legend = ["p1", "p2"].map((b) => ({ b, name: nameOf(b), w: ctx.measureText(nameOf(b)).width }));
  if (rtl) legend.reverse();
  const legendGap = 40;
  let lx = (width - legend.reduce((sum, e) => sum + 22 + e.w, 0) - legendGap) / 2;
  legend.forEach(({ b, name, w }) => {
    ctx.fillStyle = colorOf(b);
    ctx.beginPath();
    ctx.arc(rtl ? lx + w + 14 : lx + 8, 88, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = DARK_INK;
    ctx.fillText(name, rtl ? lx : lx + 22, 88);
    lx += 22 + w + legendGap;
  });
  ctx.textAlign = "center";

  // Weekday labels as in the app: small gray "Mo Di …" on white, no band.
  ctx.fillStyle = "#5b5b60";
  ctx.font = canvasFont(600, 20);
  weekdaySymbols().forEach((symbol, i) => {
    ctx.fillText(symbol, colX(i) + cellW / 2, headerH + weekdayH / 2);
  });

  cells.forEach(({ date, current }, index) => {
    const col = index % 7;
    const row = Math.floor(index / 7);
    const x = colX(col);
    const y = headerH + weekdayH + row * cellH;
    // Inline-start / inline-end x of the cell's content, 10px / 14px in.
    const startX = rtl ? x + cellW - 10 : x + 10;

    ctx.globalAlpha = current ? 1 : OUTSIDE_MONTH_OPACITY;
    const cellInfo = describeCell(date);
    drawCellBackground(ctx, { x, y, w: cellW, h: cellH }, cellInfo, rtl);
    // Same rule as applyOwnerVisual(): the number sits over the solid fill
    // (or the second triangle of a split), the note dot over the base fill.
    const numFill = cellInfo.split ? cellInfo.split.second : fillOf(cellInfo.owner);
    const dotFill = cellInfo.split ? cellInfo.split.first : numFill;
    ctx.fillStyle = inkFor(numFill);
    ctx.font = canvasFont(600, 24);
    ctx.textAlign = "start";
    ctx.textBaseline = "top";
    ctx.fillText(formatDayNumber(date), startX, y + 8);
    if (cellInfo.owner !== "none" && a11yAidsOn()) {
      // Same cue as .owner-mark in the app: initials over the base fill,
      // well left of the (split) note dot.
      ctx.fillStyle = inkFor(dotFill);
      ctx.font = canvasFont(700, 18);
      ctx.textBaseline = "bottom";
      ctx.fillText(ownerGlyph(cellInfo.owner), startX, y + cellH - 8);
    }
    if (cellInfo.hasNote) {
      ctx.beginPath();
      ctx.fillStyle = inkFor(dotFill);
      // On a split day the corner lies on the diagonal: shift the dot inward
      // into the base triangle, like .note-dot in the app.
      const inset = cellInfo.split ? 36 : 14;
      ctx.arc(rtl ? x + inset : x + cellW - inset, y + cellH - 14, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = LIGHT_INK;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    ctx.strokeStyle = "rgba(0,0,0,0.12)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, cellW, cellH);
  });
}

// Shares the file via the share sheet where possible, else downloads it. A
// cancelled share sheet means cancel, not "download anyway". Never confirms
// success; iOS doesn't either.
async function shareOrDownloadFile(blob, filename, title) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
      // Any other rejection is a genuine failure: fall through to the download.
    }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function shareCalendar() {
  const canvas = document.getElementById("shareCanvas");
  drawCalendarToCanvas(canvas);

  canvas.toBlob((blob) => {
    if (blob) shareOrDownloadFile(blob, `kalender-${dateKey(state.displayedMonth)}.png`, monthTitle(state.displayedMonth));
  }, "image/png");
}

// `isName` marks name fields, which get trimmed and defaulted; color
// inputs always yield a valid hex value, so they're taken as-is.
const SETTINGS_FIELDS = [
  { settingsKey: "p1Name", inputId: "p1NameInput", isName: true },
  { settingsKey: "p1Color", inputId: "p1ColorInput" },
  { settingsKey: "p2Name", inputId: "p2NameInput", isName: true },
  { settingsKey: "p2Color", inputId: "p2ColorInput" },
];

// --- Online-Kalender -------------------------------------------------------
// Optional: until a calendar is created or joined, none of this runs and the
// app stays purely local. The engine itself lives in sync.js; this block is
// the glue between it and the app's own state and dialogs.
const SYNC_DAY_KEY_RE = /^d:(\d{4}-\d{2}-\d{2})$/;
const SYNC_MAX_NOTE_LENGTH = 200;
// The note field shows how many characters are left from here on.
const NOTE_COUNTER_FROM = SYNC_MAX_NOTE_LENGTH - 40;
const SYNC_MAX_NAME_LENGTH = 20;
const SYNC_CONFLICT_DATES_SHOWN = 4;

function isReadOnly() {
  return syncEngine.isReadOnly();
}

// The app's maps (entries/splitOrder/notes) reshaped as the sync items the
// server stores: one item per day plus one for the settings.
function syncSnapshot() {
  const items = {};
  const dates = new Set([...Object.keys(state.entries), ...Object.keys(state.notes)]);
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const value = {};
    const owner = state.entries[date];
    if (VALID_OWNERS.has(owner)) value.o = owner;
    const split = state.splitOrder[date];
    if (value.o === "both" && (split === "p1" || split === "p2")) value.s = split;
    const note = state.notes[date];
    if (typeof note === "string" && note.trim()) value.n = note.trim().slice(0, SYNC_MAX_NOTE_LENGTH);
    if (value.o || value.n) items[`d:${date}`] = value;
  }
  const { p1Name, p2Name, p1Color, p2Color } = state.settings;
  items.settings = {
    p1Name: p1Name.trim().slice(0, SYNC_MAX_NAME_LENGTH),
    p2Name: p2Name.trim().slice(0, SYNC_MAX_NAME_LENGTH),
    p1Color: p1Color.toLowerCase(),
    p2Color: p2Color.toLowerCase(),
  };
  return items;
}

// A remote change must not yank the screen out from under a gesture or an
// open dialog (the settings form, for one, would overwrite it on close).
function isSyncApplyBlocked() {
  return Boolean(paintDrag) || isViewportSliding() || document.querySelector("dialog[open]") !== null;
}

function syncApply(items, { replace = false, force = false } = {}) {
  if (!replace && !force && isSyncApplyBlocked()) return false;
  if (replace) {
    state.entries = {};
    state.notes = {};
    state.splitOrder = {};
    undoStack = [];
  }
  const changedDays = new Set();
  for (const { key, value } of items) {
    if (key === "settings") {
      if (value) {
        state.settings = { ...state.settings, ...value };
        sanitizeSettings(state.settings);
      }
      continue;
    }
    const match = SYNC_DAY_KEY_RE.exec(key);
    if (!match) continue;
    const date = match[1];
    changedDays.add(date);
    delete state.entries[date];
    delete state.splitOrder[date];
    delete state.notes[date];
    if (!value) continue;
    if (VALID_OWNERS.has(value.o)) {
      state.entries[date] = value.o;
      if (value.s === "p1" || value.s === "p2") state.splitOrder[date] = value.s;
    }
    if (typeof value.n === "string" && value.n) state.notes[date] = value.n;
  }
  // Undoing a day the other parent has changed since would push my old value
  // as a fresh edit and silently overwrite theirs.
  undoStack = undoStack.map((batch) => batch.filter(({ key }) => !changedDays.has(key))).filter((batch) => batch.length);
  saveJSON("entries");
  saveJSON("splitOrder");
  saveJSON("notes");
  saveSettings();
  populateSettingsForm();
  render();
  // The handover list the push reminders are based on derives from this data.
  syncPushHandoversDebounced();
  return true;
}

// --- Focus return -------------------------------------------------------------
// Closing a sheet or alert puts focus back on the control that opened it
// (WCAG 2.4.3), so keyboard and VoiceOver users continue where they were.
// Chromium restores the previously focused element by itself, but WebKit
// doesn't focus a button on a tap, so there is nothing to restore to on an
// iPhone: the opener is remembered explicitly. `returnTo` is an element or a
// function finding it at close time (a day cell is rebuilt by render()).
//
// After a tap the returned focus is "quiet": WebKit draws :focus-visible on
// any script focus, which would ring the gear or the day after every touch.
// .quiet-focus hides the ring until the next key press (VoiceOver draws its
// own cursor, so it isn't affected); closing with Escape/Enter keeps it.
const dialogReturnFocus = new WeakMap();
let lastInputWasPointer = false;

function trackInputModality() {
  document.addEventListener("pointerdown", () => (lastInputWasPointer = true), true);
  document.addEventListener(
    "keydown",
    () => {
      lastInputWasPointer = false;
      document.activeElement?.classList.remove("quiet-focus");
    },
    true
  );
}

/** Focuses `el` the way the user's last input warrants (see .quiet-focus above). */
function focusQuietlyAfterPointer(el, quiet = lastInputWasPointer) {
  if (quiet) {
    el.classList.add("quiet-focus");
    el.addEventListener("blur", () => el.classList.remove("quiet-focus"), { once: true });
  }
  el.focus({ preventScroll: true });
}

function showModalFrom(dialog, returnTo = document.activeElement) {
  dialogReturnFocus.set(dialog, typeof returnTo === "function" ? returnTo : () => returnTo);
  dialog.showModal();
}

function returnFocusAfterClose(dialog) {
  let target = dialogReturnFocus.get(dialog)?.();
  // Opened from a dialog that has closed since (an alert asked from a sheet
  // that is gone now): hand on to that dialog's opener.
  for (let hops = 0; target?.closest?.("dialog:not([open])") && hops < 4; hops++) {
    target = dialogReturnFocus.get(target.closest("dialog"))?.();
  }
  if (!target?.isConnected || target === document.body || target.disabled) return;
  // Another dialog opened meanwhile (e.g. an error alert after a share):
  // it keeps the focus; its own close brings it back here.
  const open = [...document.querySelectorAll("dialog[open]")];
  if (open.length && !open.some((d) => d.contains(target))) return;
  focusQuietlyAfterPointer(target);
}

function showDialogAndWait(dialog) {
  return new Promise((resolve) => {
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
    showModalFrom(dialog);
    dialog.focus();
  });
}

// kind "alert": a centred question the app asks (restore, open a calendar).
// kind "sheet": an action sheet from the bottom for a destructive step the
// user started themselves (delete a note, disconnect); its red row is the
// accept button and Abbrechen sits apart, last.
async function askConfirm({ title, text, accept, danger = false, kind = "alert" }) {
  const dialog = document.getElementById("confirmDialog");
  const acceptBtn = document.getElementById("confirmAcceptBtn");
  const cancelBtn = dialog.querySelector('button[value="decline"]');
  const sheet = kind === "sheet";
  // Two buttons share a 270px alert only while the label fits half of it.
  const stacked = !sheet && accept.length > 13;
  document.getElementById("confirmDialogTitle").textContent = title;
  document.getElementById("confirmDialogText").textContent = text;
  acceptBtn.textContent = accept;
  acceptBtn.classList.toggle("danger", danger);
  // The bold button is the one to take without thinking: the action itself,
  // unless that destroys something — then Abbrechen.
  acceptBtn.classList.toggle("preferred", !danger);
  cancelBtn.classList.toggle("preferred", danger);
  dialog.classList.toggle("alert", !sheet);
  dialog.classList.toggle("action-sheet", sheet);
  dialog.classList.toggle("stacked", stacked);
  // Side by side Abbrechen is on the left; stacked or in a sheet it is last.
  if (sheet || stacked) acceptBtn.after(cancelBtn);
  else acceptBtn.before(cancelBtn);
  return (await showDialogAndWait(dialog)) === "accept";
}

// A one-button alert for errors and notices; window.alert() shows nothing in
// an iOS home-screen app. `detail` is shown selectable (e.g. a link to copy).
function askInfo({ title, text = "", detail = "" }) {
  document.getElementById("infoDialogTitle").textContent = title;
  document.getElementById("infoDialogText").textContent = text;
  const detailEl = document.getElementById("infoDialogDetail");
  detailEl.textContent = detail;
  detailEl.hidden = !detail;
  return showDialogAndWait(document.getElementById("infoDialog"));
}

function describeSyncKey(key) {
  const match = SYNC_DAY_KEY_RE.exec(key);
  return match ? formatFullDate(parseDateKey(match[1])) : t("dialog.conflict.settings");
}

function describeSyncValue(value) {
  const owner = ownerLabelText(value?.o);
  return value?.n ? t("dialog.conflict.valueWithNote", { owner, note: singleLine(value.n) }) : owner;
}

// Dismissing the dialog (Escape) counts as "keep the other version": that
// never overwrites anybody's data.
async function resolveSyncConflicts(conflicts) {
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const shown = conflicts.slice(0, SYNC_CONFLICT_DATES_SHOWN);
  const items = shown.map((c) => {
    const item = el("li", "");
    item.append(el("span", describeSyncKey(c.key), "dialog-list-title"));
    if (c.key !== "settings") {
      item.append(
        el("span", t("dialog.conflict.mine", { value: describeSyncValue(c.mine) })),
        el("span", t("dialog.conflict.theirs", { value: describeSyncValue(c.theirs) }))
      );
    }
    return item;
  });
  if (conflicts.length > shown.length) {
    items.push(el("li", t("dialog.conflict.more", { count: conflicts.length - shown.length })));
  }
  const list = el("ul", "", "dialog-list");
  list.append(...items);
  document
    .getElementById("conflictDialogText")
    .replaceChildren(el("p", t("dialog.conflict.intro")), list, el("p", t("dialog.conflict.question")));
  const choice = await showDialogAndWait(document.getElementById("conflictDialog"));
  return choice === "mine" ? "mine" : "theirs";
}

// Every poll passes through "syncing"; the status line keeps showing the last
// settled state meanwhile, so a standing problem isn't cleared and re-announced
// on each poll — only a success clears it.
let settledSyncState = "idle";

function isSyncProblem(state) {
  return state === "unauthorized" || state === "offline" || state === "error";
}

// A one-off notice must not keep hiding a problem (offline, revoked link) behind it.
function onSyncStateChange() {
  const { state } = syncEngine.status();
  if (state !== "syncing") settledSyncState = state;
  if (isSyncProblem(state)) syncNotice = "";
  updateSyncUi();
}

const syncEngine = KKSync.createSyncEngine({
  apiBase: window.KK_API_BASE ?? KKSync.DEFAULT_API_BASE,
  storage: localStorage,
  adapter: {
    snapshot: syncSnapshot,
    apply: syncApply,
    resolveConflicts: resolveSyncConflicts,
    onChange: onSyncStateChange,
    onKeyRecovered: onSyncKeyRecovered,
  },
});

// Called after every local edit: reminders and the shared calendar both
// follow what is stored on this device.
function onLocalChange() {
  syncPushHandoversDebounced();
  syncEngine.schedule();
}

// One-off messages ("Link kopiert") that take the status line's place until
// the next status change. Kept as a dictionary key (not text) so a language
// switch re-words a notice that is still showing.
let syncNotice = "";

function setSyncNotice(key) {
  syncNotice = key;
  updateSyncUi();
}

// A link reset whose answer got lost (it said "failed" then) turned out to
// have gone through, usually noticed at the next app start: say so the next
// time the settings are seen, since the old link no longer works.
let recoveredKeyNotice = "";

function onSyncKeyRecovered(which) {
  const notice = which === "write" ? "notice.resetParentDone" : "notice.resetDone";
  if (document.getElementById("settingsDialog").open) setSyncNotice(notice);
  else recoveredKeyNotice = notice;
}

function formatSyncTime(iso) {
  return new Date(iso).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
}

function syncStatusText() {
  const status = settledSyncState;
  // The key was refused: the link was reset or the calendar deleted. A parent
  // gets the new link from the other parent, a child from the parents.
  if (status === "unauthorized") return t(isReadOnly() ? "notice.unauthorizedChild" : "notice.unauthorizedParent");
  if (status === "offline") {
    if (!isReadOnly()) return t("notice.offlineParent");
    const last = syncEngine.lastSyncAt();
    return last ? t("notice.offlineAsOf", { time: formatSyncTime(last) }) : t("notice.offlineLast");
  }
  if (status === "error") return t("notice.syncError");
  return "";
}

// #syncStatus is a live region: written only when its text changes, or the
// same text would be announced again. Synced reads as a value row
// ("Synchronisiert   11:56"); notices and problems as plain text.
function renderSyncStatus(text, syncedAt) {
  const status = document.getElementById("syncStatus");
  const label = t("settings.synced");
  const value = syncedAt ? formatSyncTime(syncedAt) : "";
  const next = text || (value ? `${label} ${value}` : "");
  if (status.textContent === next) return;
  if (text || !value) {
    status.textContent = next;
    return;
  }
  const labelEl = document.createElement("span");
  labelEl.className = "row-label";
  labelEl.textContent = label;
  const valueEl = document.createElement("span");
  valueEl.className = "row-value";
  valueEl.textContent = value;
  status.replaceChildren(labelEl, " ", valueEl);
}

const SYNC_HINTS = {
  viewer: "settings.syncHintChild",
  parent: "settings.syncHintParent",
  local: "settings.syncHintLocal",
};
const DATA_HINTS = {
  viewer: "settings.dataHintShared",
  parent: "settings.dataHintShared",
  local: "settings.dataHintLocal",
};

function updateSyncUi() {
  const enabled = syncEngine.isEnabled();
  const readOnly = isReadOnly();
  const isParent = enabled && !readOnly;
  document.body.classList.toggle("read-only", readOnly);
  for (const cell of document.querySelectorAll(".day-cell")) setCellReadOnlyState(cell, readOnly);

  const statusText = syncNotice ? t(syncNotice) : enabled ? syncStatusText() : "";
  const lastSync = syncEngine.lastSyncAt();
  const syncedAt = enabled && settledSyncState === "idle" ? lastSync : null;
  const note = document.getElementById("readOnlyNote");
  const hasProblem = enabled && isSyncProblem(settledSyncState);
  // Parents see this line only when something is wrong; the brush bar stays.
  const noteText = hasProblem
    ? syncStatusText()
    : readOnly
      ? lastSync
        ? t("notice.viewOnlyAsOf", { time: formatSyncTime(lastSync) })
        : t("notice.viewOnly")
      : "";
  // Rewriting identical text would still re-announce the live region.
  if (note.textContent !== noteText) note.textContent = noteText;

  // Non-live and separate from syncStatus: it states the role, not the latest poll.
  const access = document.getElementById("syncAccess");
  access.hidden = !enabled;
  access.querySelector(".row-value").textContent = t(readOnly ? "settings.roleChild" : "settings.roleParent");
  document.getElementById("syncCreateActions").hidden = enabled;
  document.getElementById("syncParentActions").hidden = !isParent;
  document.getElementById("syncKeyActions").hidden = !isParent;
  document.getElementById("syncLeaveGroup").hidden = !enabled;
  document.getElementById("syncDeleteBtn").hidden = !isParent;
  renderSyncStatus(statusText, syncedAt);
  const role = readOnly ? "viewer" : enabled ? "parent" : "local";
  document.getElementById("syncHint").textContent = t(SYNC_HINTS[role]);
  document.getElementById("dataHint").textContent = t(DATA_HINTS[role]);

  // A kid's device can't change names, colors or the data.
  for (const { inputId } of SETTINGS_FIELDS) document.getElementById(inputId).disabled = readOnly;
  document.getElementById("personsGroup").hidden = readOnly;
  document.getElementById("backupGroup").hidden = readOnly;
  updateNotificationsUi();
}

function syncPageUrl() {
  return `${location.origin}${location.pathname}`;
}

// Resolves to what happened, so callers can word their feedback.
async function shareUrl(url, title) {
  if (navigator.share) {
    try {
      await navigator.share({ title, url });
      return "shared";
    } catch (err) {
      if (err.name === "AbortError") return "cancelled";
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    return "copied";
  } catch {
    await askInfo({ title: t("dialog.copyLink.title"), text: t("dialog.copyLink.text"), detail: url });
    return "manual";
  }
}

async function shareSyncLink(kind) {
  const readKey = syncEngine.readKey();
  if (kind === "kids" && !readKey) {
    setSyncNotice("notice.noChildLink");
    return;
  }
  const url =
    kind === "kids"
      ? KKSync.buildLink(syncPageUrl(), { key: readKey })
      : KKSync.buildLink(syncPageUrl(), { key: syncEngine.key(), readKey });
  const title = t(kind === "kids" ? "share.linkTitleView" : "share.linkTitleEdit");
  const outcome = await shareUrl(url, title);
  if (outcome === "copied") setSyncNotice("notice.linkCopied");
}

async function createOnlineCalendar() {
  const createBtn = document.getElementById("syncCreateBtn");
  // A second tap while the POST is in flight would create a second calendar
  // and overwrite the first one's keys.
  createBtn.disabled = true;
  setSyncNotice("notice.creating");
  let failure = null;
  try {
    await syncEngine.createCalendar();
  } catch (err) {
    failure = err;
  } finally {
    createBtn.disabled = false;
  }
  if (!failure) {
    setSyncNotice("notice.created");
    return;
  }
  setSyncNotice("");
  // 429: the server's per-network limit on new calendars (server/src/limits.js).
  await askInfo({
    title: t("dialog.create.failedTitle"),
    text: t(failure.status === 429 ? "dialog.create.limitText" : "dialog.create.failedText"),
  });
}

async function rotateKidsLink() {
  const ok = await askConfirm({
    title: t("dialog.rotate.title"),
    text: t("dialog.rotate.text"),
    accept: t("dialog.rotate.accept"),
  });
  if (!ok) return;
  try {
    await syncEngine.rotateReadKey();
  } catch {
    setSyncNotice("notice.resetFailed");
    return;
  }
  setSyncNotice("");
  await shareSyncLink("kids");
  if (!syncNotice) setSyncNotice("notice.resetDone");
}

// The parent link is the only way in for parents (no accounts): resetting it
// locks out every device that still has the old one, the other parent's too.
// This device switches to the new key and offers it for sending right away.
async function rotateParentLink() {
  const ok = await askConfirm({
    title: t("dialog.rotateParent.title"),
    text: t("dialog.rotateParent.text"),
    accept: t("dialog.rotate.accept"),
    danger: true,
  });
  if (!ok) return;
  try {
    await syncEngine.rotateWriteKey();
  } catch {
    setSyncNotice("notice.resetFailed");
    return;
  }
  setSyncNotice("");
  await shareSyncLink("parent");
  if (!syncNotice) setSyncNotice("notice.resetParentDone");
}

// Deletes the online calendar for everyone (data protection). Only once the
// server confirmed does this device let go; a failure changes nothing here.
async function deleteOnlineCalendar() {
  const ok = await askConfirm({
    title: t("dialog.deleteShared.title"),
    text: t("dialog.deleteShared.text"),
    accept: t("dialog.deleteShared.accept"),
    danger: true,
    kind: "sheet",
  });
  if (!ok) return;
  const deleteBtn = document.getElementById("syncDeleteBtn");
  deleteBtn.disabled = true;
  try {
    await syncEngine.deleteCalendar();
  } catch {
    await askInfo({ title: t("dialog.deleteShared.failedTitle"), text: t("dialog.deleteShared.failedText") });
    return;
  } finally {
    deleteBtn.disabled = false;
  }
  // The server dropped this device's subscription with the calendar; this
  // removes the browser's side and the local switch.
  if (localStorage.getItem(PUSH_ENABLED_KEY) === "1") await disablePushNotifications();
  setSyncNotice("notice.deleted");
}

async function leaveOnlineCalendar() {
  const ok = await askConfirm({
    title: t("dialog.leave.title"),
    text: t("dialog.leave.text"),
    accept: t("dialog.leave.accept"),
    danger: true,
    kind: "sheet",
  });
  if (!ok) return;
  // Must run before leave(): the unsubscribe request needs the calendar key,
  // and afterwards the settings UI can no longer switch reminders off.
  if (localStorage.getItem(PUSH_ENABLED_KEY) === "1") await disablePushNotifications();
  syncEngine.leave();
  setSyncNotice("");
}

// A link with `#k=…` opens a shared calendar. The key is stripped from the
// address bar once handled, so it doesn't linger in history or screenshots --
// but only then: a reload (e.g. for an app update, see init()) in the middle
// of joining must find the link still there to try again.
async function handleIncomingSyncLink() {
  const link = KKSync.parseLinkHash(location.hash);
  if (!link) return;
  let keepLink = false;
  try {
    // A device whose key was refused (link reset, calendar deleted) is
    // re-joined by the new link -- and the old link, opened again, is invalid
    // rather than "already connected".
    const rejected = syncEngine.isEnabled() && syncEngine.wasRejected();
    if (rejected && syncEngine.key() === link.key) {
      askInfo({ title: t("dialog.join.invalidTitle"), text: t("dialog.join.invalidText") });
      return;
    }
    const alreadyJoined =
      syncEngine.isEnabled() && (syncEngine.key() === link.key || syncEngine.readKey() === link.key);
    if (alreadyJoined) {
      // Silence would look like the link worked: say why nothing changed.
      openSettings();
      setSyncNotice(
        !isReadOnly() && link.key === syncEngine.readKey()
          ? "notice.alreadyParent"
          : "notice.alreadyJoined"
      );
      return;
    }

    const hasLocalData = Object.keys(state.entries).length > 0 || Object.keys(state.notes).length > 0;
    if (hasLocalData || syncEngine.isEnabled()) {
      const ok = await askConfirm(
        rejected
          ? { title: t("dialog.rejoin.title"), text: t("dialog.rejoin.text"), accept: t("dialog.rejoin.accept"), danger: true }
          : { title: t("dialog.join.title"), text: t("dialog.join.text"), accept: t("dialog.join.accept"), danger: true }
      );
      if (!ok) return;
    }
    try {
      await syncEngine.join(link.key, link.readKey);
    } catch (err) {
      // Offline is not the link's fault: keep it so opening the app again retries.
      keepLink = err.kind === "offline";
      // Not awaited: an invalid link is dropped now, not once the alert is answered.
      askInfo(
        keepLink
          ? { title: t("dialog.join.offlineTitle"), text: t("dialog.join.offlineText") }
          : { title: t("dialog.join.invalidTitle"), text: t("dialog.join.invalidText") }
      );
      return;
    }
    setSyncNotice("");
    syncEngine.sync();
  } finally {
    if (!keepLink) history.replaceState(null, "", location.pathname + location.search);
  }
}

// --- Push-Benachrichtigungen ----------------------------------------------
// Reminders belong to the online calendar: a device subscribes to the shared
// backend under its calendar key (read-only devices too, so the children's
// phones get the countdown), and parents' devices keep the calendar's list of
// upcoming handovers current. The backend sends from that list, so every
// device of one calendar shows the same reminders.
const VAPID_PUBLIC_KEY = "BP1LSAYsFOHjHTaXt8IhM2HUUecMrYauH-7dgfwVn_RY5xhDiTrGB3c1q1jnFvd2tBTYP4lI-VrcShQN8m9Av48";
// Distinct from the pre-calendar keys: those subscriptions live on the old
// backend, so such an install has to enable reminders again.
const PUSH_SUBSCRIPTION_ID_KEY = "kk.push.subscriptionId.v2";
const PUSH_ENABLED_KEY = "kk.push.enabled.v2";
// The language the backend writes this device's notifications in, as far as
// this device knows (set when it was sent, cleared when sending failed).
const PUSH_LANG_KEY = "kk.push.lang.v2";
const PUSH_SYNC_DEBOUNCE_MS = 1500;

function isPushEnabled() {
  return localStorage.getItem(PUSH_ENABLED_KEY) === "1" && syncEngine.isEnabled();
}

// iOS only exposes Notification/PushManager to a PWA launched from its
// home-screen icon, not to a page open in a regular Safari tab.
function isStandaloneInstall() {
  return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const base64Safe = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64Safe);
  return Uint8Array.from([...raw].map((char) => char.charCodeAt(0)));
}

function buildHandoverPayload() {
  return listUpcomingHandovers(new Date()).map((h) => {
    const key = dateKey(h.date);
    const note = state.notes[key];
    return {
      date: key,
      toOwnerName: state.settings[`${h.toOwner}Name`],
      // The push banner is one line.
      ...(note ? { note: singleLine(note) } : {}),
    };
  });
}

let pushSyncTimer = null;

// Fire-and-forget: offline or an unreachable backend must never block or
// surface an error in the calendar UI -- this is a best-effort reminder
// layered on an app that has to keep working fully offline. Only parents'
// devices write the handover list; a read-only device has nothing to add.
function syncPushHandoversDebounced() {
  if (!isPushEnabled() || syncEngine.role() !== "write") return;
  clearTimeout(pushSyncTimer);
  pushSyncTimer = setTimeout(() => {
    syncEngine.api("POST", "/api/handovers", { handovers: buildHandoverPayload() }).catch(() => {
      // Offline or backend unreachable -- the next save or sync retries.
    });
  }, PUSH_SYNC_DEBOUNCE_MS);
}

// The reminder group's footer: what the reminder does, plus why it can't be
// switched on here (instead of an alert after a tap), per blocker.
const NOTIFICATIONS_HINTS = {
  "": "settings.reminderHint",
  "no-calendar": "settings.reminderHintNoCalendar",
  "not-installed": "settings.reminderHintNotInstalled",
  unsupported: "settings.reminderHintUnsupported",
};

function notificationsBlocker() {
  if (!syncEngine.isEnabled()) return "no-calendar";
  if (!isStandaloneInstall()) return "not-installed";
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return "unsupported";
  return "";
}

async function enablePushNotifications() {
  try {
    if (notificationsBlocker()) return;
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      await askInfo({ title: t("dialog.push.deniedTitle"), text: t("dialog.push.deniedText") });
      return;
    }
    // Two steps that fail for different reasons, so the message names the one
    // that did: the browser's push subscription, then the backend.
    let subscription;
    try {
      const registration = await navigator.serviceWorker.ready;
      subscription = await subscribeBrowserPush(registration.pushManager);
    } catch (err) {
      console.error("Push: browser subscription failed", err);
      await askInfo({ title: t("dialog.push.failedTitle"), text: t("dialog.push.failedDevice") });
      return;
    }
    try {
      const lang = I18n.lang();
      const { id } = await syncEngine.api("POST", "/api/push/subscribe", { subscription: subscription.toJSON(), lang });
      localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, id);
      localStorage.setItem(PUSH_LANG_KEY, lang);
      localStorage.setItem(PUSH_ENABLED_KEY, "1");
      syncPushHandoversDebounced();
    } catch (err) {
      console.error("Push: backend subscribe failed", err);
      // No half-state: a browser subscription the backend doesn't know about
      // would only get in the way of the next try.
      await subscription.unsubscribe().catch(() => {});
      // 413: the calendar has the most reminder devices the server allows.
      const text = err?.status === 413 ? "dialog.push.failedFull" : "dialog.push.failedServer";
      await askInfo({ title: t("dialog.push.failedTitle"), text: t(text) });
    }
  } finally {
    updateNotificationsUi();
  }
}

// A subscription left on the device (made with an earlier VAPID key, or by an
// earlier try) makes subscribe() with the current key throw InvalidStateError,
// so it is dropped first — and once more if subscribe() still says so.
async function subscribeBrowserPush(pushManager) {
  const options = { userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) };
  await dropBrowserPushSubscription(pushManager);
  try {
    return await pushManager.subscribe(options);
  } catch (err) {
    if (err?.name !== "InvalidStateError") throw err;
    await dropBrowserPushSubscription(pushManager);
    return pushManager.subscribe(options);
  }
}

async function dropBrowserPushSubscription(pushManager) {
  const old = await pushManager.getSubscription();
  if (!old) return;
  await old.unsubscribe();
  forgetBackendSubscription();
}

// The backend record is useless once the browser subscription is gone;
// removing it is best-effort.
function forgetBackendSubscription() {
  const id = localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY);
  if (id) syncEngine.api("POST", "/api/push/unsubscribe", { id }).catch(() => {});
  localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
  localStorage.removeItem(PUSH_LANG_KEY);
}

// The backend writes the notifications, so it has to know the app language.
// Runs on every language switch and at start (catches a device language that
// changed under "Automatic" while the app was closed, a failed earlier try,
// and installs that enabled reminders before the backend knew languages).
// Best-effort and silent like the handover sync; sends only when the
// effective language differs from what the backend was last told.
function syncPushLanguage() {
  const id = localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY);
  const lang = I18n.lang();
  if (!isPushEnabled() || !id || localStorage.getItem(PUSH_LANG_KEY) === lang) return;
  localStorage.setItem(PUSH_LANG_KEY, lang);
  syncEngine.api("POST", "/api/push/language", { id, lang }).catch(() => {
    // Forget it unless a newer switch has been sent since: the next start retries.
    if (localStorage.getItem(PUSH_LANG_KEY) === lang) localStorage.removeItem(PUSH_LANG_KEY);
  });
}

async function disablePushNotifications() {
  try {
    // getRegistration() settles even without a service worker (then there is
    // no subscription to drop); `ready` would wait forever and hold up the
    // flags below -- and leaving or deleting the calendar behind them.
    const sw = navigator.serviceWorker;
    const registration = await (sw.getRegistration ? sw.getRegistration() : sw.ready);
    const subscription = await registration.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch {
    // Best-effort only -- clearing the local flags below is what actually
    // stops this device from showing the button as enabled.
  }
  forgetBackendSubscription();
  localStorage.removeItem(PUSH_ENABLED_KEY);
  updateNotificationsUi();
}

function updateNotificationsUi() {
  const on = isPushEnabled();
  const blocker = on ? "" : notificationsBlocker();
  const toggle = document.getElementById("notificationsBtn");
  toggle.checked = on;
  toggle.disabled = Boolean(blocker);
  document.getElementById("notificationsHint").textContent = t(NOTIFICATIONS_HINTS[blocker]);
}

function populateSettingsForm() {
  for (const { settingsKey, inputId } of SETTINGS_FIELDS) {
    document.getElementById(inputId).value = state.settings[settingsKey];
  }
}

function openSettings() {
  populateSettingsForm();
  setSyncNotice(recoveredKeyNotice);
  recoveredKeyNotice = "";
  const dialog = document.getElementById("settingsDialog");
  showModalFrom(dialog, document.getElementById("settingsBtn"));
  // Avoid auto-focusing the name text input (default first-focusable
  // behaviour of showModal()), which would pop the mobile keyboard over
  // the backup/restore actions. Focus the dialog itself instead.
  dialog.focus();
}

// Only updates state.settings; does not save or render, so callers can
// commit several fields and pay for one save+render instead of one each.
// Returns whether the field's value actually changed, which both lets
// callers skip the save+render entirely and de-duplicates the "input"/
// "change" pair below (the second of the two is always a no-op commit).
function commitSettingField(settingsKey, inputId, isName) {
  const input = document.getElementById(inputId);
  const value = input.value;
  let next = isName ? value.trim() || defaultName(settingsKey) : value;
  const otherColorKey = OTHER_OWNER_COLOR_KEY[settingsKey];
  if (otherColorKey) {
    next = resolveOwnerColorCollision(next, state.settings[otherColorKey]);
    // Keep the color well's swatch honest about what actually got committed
    // when the pick got nudged away from a collision.
    if (next !== value) input.value = next;
  }
  if (next === state.settings[settingsKey]) return false;
  state.settings[settingsKey] = next;
  return true;
}

function wireSettingsInputs() {
  for (const { settingsKey, inputId, isName } of SETTINGS_FIELDS) {
    const input = document.getElementById(inputId);
    // Saved on every keystroke/color pick, not just on dialog close: closing
    // a <dialog> relies on a "close" event that a background app-kill (e.g.
    // iOS suspending the PWA before the user's tap on "Fertig" is fully
    // processed) can skip entirely, which used to silently drop the change.
    const commit = () => {
      if (!commitSettingField(settingsKey, inputId, isName)) return;
      saveSettings();
      onLocalChange();
      // Not render(): settings never change which days are painted, so a
      // grid rebuild here is dead weight — the color wheel fires "input"
      // continuously while dragging, and render()'s innerHTML reset made
      // that visibly stutter even though the grid sits behind the modal.
      applyOwnerColorVars();
      refreshSplitCellColors();
      refreshChrome();
    };
    // Some WebKit versions are inconsistent about firing "input" for
    // <input type="color">'s native swatch sheet — "change" is the one
    // event every browser reliably fires once a color is picked, so both
    // are bound rather than betting on just one.
    input.addEventListener("input", commit);
    input.addEventListener("change", commit);
  }
}

function closeSettings() {
  let changed = false;
  for (const { settingsKey, inputId, isName } of SETTINGS_FIELDS) {
    if (commitSettingField(settingsKey, inputId, isName)) changed = true;
  }
  if (changed) {
    saveSettings();
    onLocalChange();
    render();
  }
}

function formatFullDate(date) {
  return date.toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

// "Sa., 12. Dez."
function formatShortDate(date) {
  return date.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short" });
}

/** Notes may hold line breaks; labels, the push banner and the conflict list are one line. */
function singleLine(text) {
  return String(text).replace(/\s*[\r\n]+\s*/g, " ");
}

/** The note field's text as stored: LF line breaks, trimmed, within the server's limit. */
function normalizeNote(text) {
  return text.replace(/\r\n?/g, "\n").trim().slice(0, SYNC_MAX_NOTE_LENGTH);
}

function updateNoteCounter() {
  const length = document.getElementById("noteInput").value.length;
  const counter = document.getElementById("noteCounter");
  counter.hidden = isReadOnly() || length < NOTE_COUNTER_FROM;
  if (!counter.hidden) counter.textContent = t("note.remaining", { count: Math.max(0, SYNC_MAX_NOTE_LENGTH - length) });
}

// iOS lays the soft keyboard over the bottom of the page without resizing
// it, so a bottom sheet's lower part would sit under the keys. While the
// note sheet is open it follows the visual viewport instead: --vvh is the
// visible height, --vv-bottom how much the keyboard covers. Where the visual
// viewport is the window (desktop, no keyboard) both change nothing.
let stopNoteViewportTracking = null;

function trackNoteViewport(dialog) {
  const vv = window.visualViewport;
  if (!vv) return;
  const update = () => {
    const covered = Math.max(0, window.innerHeight - vv.offsetTop - vv.height);
    dialog.style.setProperty("--vvh", `${vv.height}px`);
    dialog.style.setProperty("--vv-bottom", `${covered}px`);
    // The home indicator is under the keyboard then: no safe-area padding.
    dialog.classList.toggle("keyboard-up", covered > 0);
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  stopNoteViewportTracking = () => {
    vv.removeEventListener("resize", update);
    vv.removeEventListener("scroll", update);
    dialog.style.removeProperty("--vvh");
    dialog.style.removeProperty("--vv-bottom");
    dialog.classList.remove("keyboard-up");
    stopNoteViewportTracking = null;
  };
}

function openNoteDialog(date) {
  const readOnly = isReadOnly();
  const note = state.notes[dateKey(date)] || "";
  // Read-only viewers can read a note but have nothing to do on an empty day.
  if (readOnly && !note) return;
  noteEditingDate = date;
  const dialog = document.getElementById("noteDialog");
  const input = document.getElementById("noteInput");
  input.readOnly = readOnly;
  input.value = note;
  updateNoteCounter();
  // A viewer gets the note as plain (wrapping) text, not a field.
  input.closest(".row").hidden = readOnly;
  const readText = document.getElementById("noteReadText");
  readText.textContent = note;
  readText.hidden = !readOnly;
  dialog.querySelector('button[value="save"]').hidden = readOnly;
  // Reading a note needs no tall sheet: it fits its content.
  dialog.classList.toggle("sheet-fit", readOnly);
  // Nothing to cancel for a viewer: the only button is "Fertig", on the right.
  const cancelBtn = dialog.querySelector('button[value="cancel"]');
  cancelBtn.textContent = t(readOnly ? "nav.done" : "dialog.cancel");
  cancelBtn.classList.toggle("nav-btn-start", !readOnly);
  // Escape-to-cancel leaves returnValue untouched, so it must be cleared
  // here — otherwise a stale "save" from a previous visit would replay.
  dialog.returnValue = "";
  document.getElementById("noteDialogTitle").textContent = formatShortDate(date);
  const deleteBtn = document.getElementById("noteDeleteBtn");
  deleteBtn.hidden = readOnly || !note;
  document.getElementById("noteDeleteGroup").hidden = deleteBtn.hidden;
  // A viewer's sheet holds only text: focusable so a long note can be
  // scrolled with the keyboard.
  const body = dialog.querySelector(".note-body");
  if (readOnly) {
    body.tabIndex = 0;
    body.setAttribute("role", "region");
    body.setAttribute("aria-labelledby", "noteDialogTitle");
  } else {
    for (const attr of ["tabindex", "role", "aria-labelledby"]) body.removeAttribute(attr);
  }
  const key = dateKey(date);
  showModalFrom(dialog, () => document.querySelector(`#dayGrid [data-date="${key}"]`));
  // The field autofocuses for editing; a viewer has nothing to type into.
  if (readOnly) dialog.focus();
  else trackNoteViewport(dialog);
}

function closeNoteDialog() {
  stopNoteViewportTracking?.();
  if (isReadOnly()) return;
  const dialog = document.getElementById("noteDialog");
  const key = dateKey(noteEditingDate);
  if (dialog.returnValue === "delete") {
    delete state.notes[key];
  } else if (dialog.returnValue === "save") {
    const text = normalizeNote(document.getElementById("noteInput").value);
    if (text) {
      state.notes[key] = text;
    } else {
      delete state.notes[key];
    }
  }
  saveJSON("notes");
  onLocalChange();
  render();
}

async function exportBackup() {
  const payload = {
    version: 2,
    entries: state.entries,
    notes: state.notes,
    splitOrder: state.splitOrder,
    settings: state.settings,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  await shareOrDownloadFile(blob, "kinder-kalender-backup.json", t("share.backupTitle"));
}

function triggerRestore() {
  document.getElementById("restoreInput").click();
}

function handleRestoreFile(event) {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file || isReadOnly()) return;

  const reader = new FileReader();
  reader.onload = async () => {
    let data;
    try {
      data = JSON.parse(reader.result);
    } catch {
      data = null;
    }
    if (!data || typeof data.entries !== "object") {
      await askInfo({ title: t("dialog.restore.invalidTitle"), text: t("dialog.restore.invalidText") });
      return;
    }
    const ok = await askConfirm({
      title: t("dialog.restore.title"),
      text: t(syncEngine.isEnabled() ? "dialog.restore.textShared" : "dialog.restore.text"),
      accept: t("dialog.restore.accept"),
      danger: true,
    });
    if (!ok) return;
    const prevEntries = state.entries;
    const prevNotes = state.notes;
    const prevSplitOrder = state.splitOrder;
    const prevSettings = state.settings;

    state.entries = migrateLegacyOwnerMap(data.entries || {});
    // Unlike entries/splitOrder, notes aren't run through a migration map that
    // implicitly drops non-object input, so a bogus type (e.g. a bare number
    // or an array, which also passes typeof === "object") must be rejected
    // here, or it lands in state.notes and JSON.stringify later drops every
    // note written to it.
    state.notes = asPlainObjectOrFallback(data.notes, {});
    state.splitOrder = migrateLegacyOwnerMap(data.splitOrder || {});
    mergeLegacySettings(data.settings || {});
    // Undo records reference pre-restore values by key; replaying one now
    // would silently overwrite freshly restored data with stale state.
    undoStack = [];
    try {
      saveEntryState();
      saveJSON("notes");
      saveSettings();
    } catch {
      // A backup that's merely well-formed JSON can still blow the localStorage
      // quota partway through these four writes; without rolling state back,
      // the in-memory data and localStorage would end up permanently out of
      // sync and every later save (e.g. the next applyBrush) would keep throwing.
      state.entries = prevEntries;
      state.notes = prevNotes;
      state.splitOrder = prevSplitOrder;
      state.settings = prevSettings;
      render();
      await askInfo({
        title: t("dialog.restore.failedTitle"),
        text: t("dialog.restore.failedText"),
      });
      return;
    }
    populateSettingsForm();
    // Close the dialog before rendering: its ::backdrop covers the whole
    // viewport, so leaving it open would hide the very calendar the restore
    // just updated, and the user would have no way to tell anything changed.
    document.getElementById("settingsDialog").close();
    render();
    askInfo({ title: t("dialog.restore.doneTitle") });
  };
  reader.readAsText(file);
}

// --- Monat als Link teilen -------------------------------------------------
// Complements shareCalendar() (a flattened PNG): this hands over the *data*
// for one month as a link, so whoever opens it (e.g. from WhatsApp) gets the
// days written into their own localStorage instead of a picture they'd have
// to retype by hand.
const SHARE_HASH_PREFIX = "#share=";

// atob/btoa only handle Latin1 byte strings, so a note containing e.g. "ä"
// would throw InvalidCharacterError without going through UTF-8 bytes first.
function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(encoded) {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function buildShareMonthPayload(month) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const entries = {};
  const notes = {};
  const splitOrder = {};
  for (let day = 1; day <= daysInMonth; day++) {
    const key = dateKey(new Date(year, monthIndex, day));
    if (state.entries[key]) entries[key] = state.entries[key];
    if (state.notes[key]) notes[key] = state.notes[key];
    if (state.splitOrder[key]) splitOrder[key] = state.splitOrder[key];
  }
  return { v: 1, y: year, m: monthIndex + 1, entries, notes, splitOrder };
}

async function shareMonthLink() {
  const payload = buildShareMonthPayload(state.displayedMonth);
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const url = `${location.origin}${location.pathname}${SHARE_HASH_PREFIX}${encoded}`;
  const title = t("share.monthLinkTitle", { month: monthTitle(state.displayedMonth) });

  const outcome = await shareUrl(url, title);
  if (outcome === "copied") await askInfo({ title: t("dialog.linkCopied.title"), text: t("dialog.linkCopied.text") });
}

function parseShareHash() {
  if (!location.hash.startsWith(SHARE_HASH_PREFIX)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(location.hash.slice(SHARE_HASH_PREFIX.length)));
    if (!payload || typeof payload !== "object") return null;
    if (!Number.isInteger(payload.y) || !Number.isInteger(payload.m) || payload.m < 1 || payload.m > 12) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// Overwrites the whole target month, not just the keys the payload lists: a
// day the sender cleared back to "none" simply has no `entries` key at all,
// so leaving the recipient's own old value for that day untouched would
// silently keep stale data around instead of replacing it as intended.
// `monthKeys.has(key)` also guards against a payload's own maps claiming
// dates outside the month it says it covers.
function mergeSharedMonth(payload) {
  const monthIndex = payload.m - 1;
  const daysInMonth = new Date(payload.y, monthIndex + 1, 0).getDate();
  const monthKeys = new Set();
  for (let day = 1; day <= daysInMonth; day++) {
    monthKeys.add(dateKey(new Date(payload.y, monthIndex, day)));
  }
  for (const key of monthKeys) {
    delete state.entries[key];
    delete state.notes[key];
    delete state.splitOrder[key];
  }

  const sanitizedEntries = migrateLegacyOwnerMap(asPlainObjectOrFallback(payload.entries, {}));
  const sanitizedSplitOrder = migrateLegacyOwnerMap(asPlainObjectOrFallback(payload.splitOrder, {}));
  const sanitizedNotes = asPlainObjectOrFallback(payload.notes, {});

  for (const [key, value] of Object.entries(sanitizedEntries)) {
    if (monthKeys.has(key)) state.entries[key] = value;
  }
  for (const [key, value] of Object.entries(sanitizedSplitOrder)) {
    if (monthKeys.has(key)) state.splitOrder[key] = value;
  }
  for (const [key, value] of Object.entries(sanitizedNotes)) {
    if (monthKeys.has(key) && typeof value === "string" && value) state.notes[key] = value;
  }

  saveEntryState();
  saveJSON("notes");
}

// Set for the duration of an open #importDialog, so closeImportDialog() has
// the payload to merge without re-decoding the (already stripped) hash.
let pendingSharePayload = null;

// window.confirm() silently no-ops in an iOS "Add to Home Screen" standalone
// app - there's no browser chrome left to host the native dialog, so a
// confirm() call there just returns false without ever showing anything to
// the user. A same-page <dialog> (like every other prompt in this app) has
// no such dependency on browser chrome and works the same in standalone mode.
function handleIncomingShare() {
  const payload = parseShareHash();
  if (!payload) return;
  if (isReadOnly()) {
    history.replaceState(null, "", location.pathname + location.search);
    return;
  }
  // The hash is stripped only once the dialog is answered (closeImportDialog):
  // a reload before that must find the link still there.
  pendingSharePayload = payload;
  const monthLabel = monthTitle(new Date(payload.y, payload.m - 1, 1));
  const dayCount = Object.keys(asPlainObjectOrFallback(payload.entries, {})).length;
  document.getElementById("importDialogTitle").textContent = t("dialog.import.title", { month: monthLabel });
  document.getElementById("importDialogText").textContent = t(
    syncEngine.isEnabled() ? "dialog.import.textShared" : "dialog.import.text",
    { count: dayCount }
  );
  const dialog = document.getElementById("importDialog");
  dialog.returnValue = "";
  showModalFrom(dialog);
  dialog.focus();
}

function closeImportDialog() {
  // Whatever the answer, strip the hash so reloading (or the PWA relaunching
  // on this URL later) can't re-trigger the prompt or re-apply the import.
  history.replaceState(null, "", location.pathname + location.search);
  const dialog = document.getElementById("importDialog");
  if (dialog.returnValue === "accept" && pendingSharePayload) {
    const payload = pendingSharePayload;
    mergeSharedMonth(payload);
    state.displayedMonth = startOfMonth(new Date(payload.y, payload.m - 1, 1));
    render();
  }
  pendingSharePayload = null;
}

// The data link only helps someone who keeps their own calendar: with a
// shared calendar (or on a kid's read-only device) everybody already has the
// data, so the picture is the only thing left to share.
function onShareBtnClick() {
  if (syncEngine.isEnabled()) shareCalendar();
  else openShareDialog();
}

function openShareDialog() {
  const dialog = document.getElementById("shareDialog");
  dialog.returnValue = "";
  document.getElementById("shareDialogTitle").textContent = t("share.titleMonth", { month: monthTitle(state.displayedMonth) });
  showModalFrom(dialog, document.getElementById("shareBtn"));
  // Avoid auto-focusing "Als Bild" (default first-focusable behaviour of
  // showModal()), which draws a :focus-visible ring around it even though
  // the user never interacted with it - focus the dialog itself instead,
  // same as openSettings().
  dialog.focus();
}

function closeShareDialog() {
  const choice = document.getElementById("shareDialog").returnValue;
  if (choice === "image") shareCalendar();
  else if (choice === "link") shareMonthLink();
}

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

/** First-run discoverability hint for the tap/long-press gestures — shown
 * until the user dismisses it once, same pattern as #paintModeHint but
 * persisted across sessions via localStorage instead of a live toggle. */
function initNotesHint() {
  const hint = document.getElementById("notesHint");
  hint.hidden = localStorage.getItem(NOTES_HINT_DISMISSED_STORAGE_KEY) === "1";
  document.getElementById("notesHintDismiss").addEventListener("click", () => {
    // Hiding the focused button would drop focus to <body>.
    document.getElementById(state.activeBrush === "p1" ? "p1Brush" : "p2Brush").focus();
    hint.hidden = true;
    localStorage.setItem(NOTES_HINT_DISMISSED_STORAGE_KEY, "1");
  });
}

/** An app left open (or resumed from the background) past midnight still shows yesterday as today. */
function refreshIfDayChanged() {
  if (document.visibilityState === "visible" && dateKey(new Date()) !== renderedDayKey) render();
}

/** Device-local opt-in for non-color owner cues and stronger contrast
 * (body.a11y-aids, see styles.css and ownerGlyph()). Read before the first
 * render so the initials are there from the start. */
function initA11yAids() {
  const input = document.getElementById("a11yAidsInput");
  const apply = (on) => {
    document.body.classList.toggle("a11y-aids", on);
    if (on) localStorage.setItem(A11Y_AIDS_STORAGE_KEY, "1");
    else localStorage.removeItem(A11Y_AIDS_STORAGE_KEY);
  };
  input.checked = localStorage.getItem(A11Y_AIDS_STORAGE_KEY) === "1";
  apply(input.checked);
  input.addEventListener("change", () => {
    apply(input.checked);
    render(); // adds/removes the .owner-mark initials
  });
}

/** "Auswählen" / "Fertig": the select-mode toggle names what a tap does next. That visible word is also its accessible name (WCAG 2.5.3, see index.html); "Mehrere Tage auswählen" is its description and aria-pressed carries the state. */
function updatePaintModeButton() {
  document.getElementById("paintModeBtn").textContent = t(paintModeActive ? "nav.done" : "nav.select");
}

// --- Sprache ---------------------------------------------------------------
// Device-local like the Barrierefreiheit-Hilfen (I18n keeps it under its own
// localStorage key): never synced, backed up or restored. The Settings row
// shows the active language in its own name; the picker sheet lists
// "Automatic" (follow the device) and every language in its own name.

function updateLanguageUi() {
  const active = I18n.languages.find((l) => l.code === I18n.lang());
  const value = document.getElementById("languageValue");
  value.textContent = active.name;
  value.lang = active.code;
  value.dir = active.dir;
  const choice = I18n.choice();
  for (const option of document.querySelectorAll("#languageList .choice-row")) {
    const checked = option.dataset.lang === choice;
    option.setAttribute("aria-checked", String(checked));
    option.tabIndex = checked ? 0 : -1; // roving tabindex: one tab stop, the chosen row
  }
  document.querySelector('#languageList [data-lang="auto"] .row-label').textContent = t("settings.languageAutomatic");
}

function buildLanguageList() {
  const options = [{ code: "auto" }, ...I18n.languages];
  document.getElementById("languageList").replaceChildren(
    ...options.map(({ code, name, dir }) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "row row-btn choice-row";
      option.setAttribute("role", "radio");
      option.dataset.lang = code;
      const label = document.createElement("span");
      label.className = "row-label";
      if (code !== "auto") {
        // Each language's name is in that language: pronounce and lay it out so.
        label.textContent = name;
        label.lang = code;
        label.dir = dir;
      }
      const check = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      check.setAttribute("class", "row-check");
      check.setAttribute("viewBox", "0 0 24 24");
      check.setAttribute("fill", "none");
      check.setAttribute("stroke", "currentColor");
      check.setAttribute("stroke-linecap", "round");
      check.setAttribute("stroke-linejoin", "round");
      check.setAttribute("aria-hidden", "true");
      const tick = document.createElementNS("http://www.w3.org/2000/svg", "path");
      tick.setAttribute("d", "M5 12.5l4.5 4.5L19 7");
      check.append(tick);
      option.append(label, check);
      option.addEventListener("click", () => {
        if (I18n.choice() !== code) I18n.setLanguage(code);
      });
      return option;
    })
  );
}

// Radiogroup keyboard pattern: arrows move to the previous/next row and
// choose it (selection follows focus), Home/End to the first/last.
function onLanguageListKeydown(event) {
  const options = [...document.querySelectorAll("#languageList .choice-row")];
  const index = options.indexOf(document.activeElement);
  if (index === -1) return;
  const last = options.length - 1;
  const target = {
    ArrowUp: Math.max(0, index - 1),
    ArrowLeft: Math.max(0, index - 1),
    ArrowDown: Math.min(last, index + 1),
    ArrowRight: Math.min(last, index + 1),
    Home: 0,
    End: last,
  }[event.key];
  if (target === undefined) return;
  event.preventDefault();
  options[target].click();
  options[target].focus();
}

function openLanguagePicker() {
  updateLanguageUi();
  const dialog = document.getElementById("languageDialog");
  showModalFrom(dialog, document.getElementById("languageBtn"));
  dialog.focus();
}

/** A language switch re-words everything on screen in place (no reload): I18n.apply() has already redone the static markup, this redoes what the app writes itself. */
function onLanguageChange() {
  render(); // month title, weekday row, day-cell labels, handover and stats
  updateSyncUi(); // role, status, hints, reminder footer
  updatePrivacyUi();
  updatePaintModeButton();
  updateLanguageUi();
  syncPushLanguage();
}

// --- Datenschutz -------------------------------------------------------------
// A read-only sheet saying plainly what the online calendar stores. The
// static lines are data-i18n markup; this fills in what depends on state.

// Mirrors CALENDAR_EXPIRE_DAYS in server/src/calendars.js: the cron deletes a
// calendar nobody has opened for this many days. Keep both in step.
const CALENDAR_EXPIRE_DAYS = 400;

function updatePrivacyUi() {
  document.getElementById("privacyStatus").textContent = t(
    syncEngine.isEnabled() ? "privacy.statusShared" : "privacy.statusLocal"
  );
  document.getElementById("privacyExpire").textContent = t("privacy.expire", { count: CALENDAR_EXPIRE_DAYS });
}

function openPrivacy() {
  updatePrivacyUi();
  const dialog = document.getElementById("privacyDialog");
  showModalFrom(dialog, document.getElementById("privacyBtn"));
  dialog.focus();
}

function initLanguage() {
  I18n.apply(document);
  buildLanguageList();
  updateLanguageUi();
  updatePaintModeButton();
  document.getElementById("languageBtn").addEventListener("click", openLanguagePicker);
  document.getElementById("languageList").addEventListener("keydown", onLanguageListKeydown);
  I18n.onChange(onLanguageChange);
}

function init() {
  initLanguage();
  loadState();
  initA11yAids();
  render();
  // iOS Safari only applies :active styles once some touchstart listener exists.
  document.addEventListener("touchstart", () => {}, { passive: true });
  document.addEventListener("visibilitychange", refreshIfDayChanged);
  window.addEventListener("focus", refreshIfDayChanged);
  updateSyncUi();
  syncPushLanguage();
  handleIncomingSyncLink();
  handleIncomingShare();
  // A link opened in a tab that is already open only changes the hash.
  window.addEventListener("hashchange", () => {
    handleIncomingSyncLink();
    handleIncomingShare();
  });
  initNotesHint();
  initSwipeNavigation();
  initPaintDragTracking();
  window.addEventListener("resize", fitMonthTitle);

  document.getElementById("prevMonth").addEventListener("click", () => {
    if (!isViewportSliding()) slideToMonth(-1);
  });
  document.getElementById("nextMonth").addEventListener("click", () => {
    if (!isViewportSliding()) slideToMonth(1);
  });
  document.getElementById("todayBtn").addEventListener("click", goToToday);

  document.getElementById("paintModeBtn").addEventListener("click", () => {
    paintModeActive = !paintModeActive;
    const btn = document.getElementById("paintModeBtn");
    btn.classList.toggle("active", paintModeActive);
    btn.setAttribute("aria-pressed", String(paintModeActive));
    updatePaintModeButton();
    document.getElementById("dayGrid").classList.toggle("paint-mode", paintModeActive);
    document.getElementById("paintModeHint").hidden = !paintModeActive;
  });
  document.getElementById("undoBtn").addEventListener("click", undoLastAction);
  document.getElementById("dayGrid").addEventListener("keydown", onDayGridArrowKey);

  document.getElementById("p1Brush").addEventListener("click", () => setActiveBrush("p1"));
  document.getElementById("p2Brush").addEventListener("click", () => setActiveBrush("p2"));
  document.querySelector(".brush-group").addEventListener("keydown", (event) => {
    // Left/right follow the screen: in RTL p1 is the right-hand segment.
    const [left, right] = isRtl() ? ["p2", "p1"] : ["p1", "p2"];
    const target = { ArrowUp: "p1", ArrowLeft: left, Home: "p1", ArrowDown: "p2", ArrowRight: right, End: "p2" }[event.key];
    if (!target) return;
    event.preventDefault();
    // Selection follows focus (roving tabindex, WAI-ARIA radiogroup pattern);
    // with two radios, previous/first is p1 and next/last is p2.
    setActiveBrush(target);
    document.getElementById(state.activeBrush === "p1" ? "p1Brush" : "p2Brush").focus();
  });

  document.getElementById("settingsBtn").addEventListener("click", openSettings);
  wireSettingsInputs();
  const settingsDialog = document.getElementById("settingsDialog");
  settingsDialog.addEventListener("close", closeSettings);
  // Sheets and action sheets close on a tap on the dimmed backdrop, which
  // lands on the <dialog> itself (their content covers the dialog box).
  // Alerts don't: they wait for an answer.
  for (const dialog of document.querySelectorAll("dialog")) {
    dialog.addEventListener("click", (event) => {
      const dismissable = dialog.classList.contains("sheet") || dialog.classList.contains("action-sheet");
      if (event.target === dialog && dismissable) dialog.close();
    });
  }
  document.getElementById("shareBtn").addEventListener("click", onShareBtnClick);
  document.getElementById("shareDialog").addEventListener("close", closeShareDialog);
  document.getElementById("importDialog").addEventListener("close", closeImportDialog);

  document.getElementById("noteDialog").addEventListener("close", closeNoteDialog);
  const noteInput = document.getElementById("noteInput");
  noteInput.maxLength = SYNC_MAX_NOTE_LENGTH;
  noteInput.addEventListener("input", updateNoteCounter);
  // Enter adds a line (it's a textarea); Cmd/Ctrl+Enter saves like "Sichern".
  noteInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.isComposing) return;
    event.preventDefault();
    document.getElementById("noteDialog").close("save");
  });
  // Löschen is destructive and instant (no undo support for notes), so
  // require an explicit confirmation before letting the submit close the
  // dialog and delete the note.
  document.getElementById("noteDeleteBtn").addEventListener("click", async (event) => {
    event.preventDefault();
    const ok = await askConfirm({
      title: t("dialog.noteDelete.title"),
      text: t("dialog.noteDelete.text"),
      accept: t("dialog.noteDelete.accept"),
      danger: true,
      kind: "sheet",
    });
    if (ok) document.getElementById("noteDialog").close("delete");
  });
  // The switch flips at once; enable/disable then set it to what really
  // happened (permission refused, subscribe failed).
  document.getElementById("notificationsBtn").addEventListener("change", (event) => {
    if (event.target.checked) enablePushNotifications();
    else disablePushNotifications();
  });
  document.getElementById("syncCreateBtn").addEventListener("click", createOnlineCalendar);
  document.getElementById("shareParentLinkBtn").addEventListener("click", () => shareSyncLink("parent"));
  document.getElementById("shareKidsLinkBtn").addEventListener("click", () => shareSyncLink("kids"));
  document.getElementById("rotateKidsLinkBtn").addEventListener("click", rotateKidsLink);
  document.getElementById("rotateParentLinkBtn").addEventListener("click", rotateParentLink);
  document.getElementById("syncDeleteBtn").addEventListener("click", deleteOnlineCalendar);
  document.getElementById("syncLeaveBtn").addEventListener("click", leaveOnlineCalendar);
  document.getElementById("privacyBtn").addEventListener("click", openPrivacy);
  syncEngine.start();
  document.getElementById("exportBtn").addEventListener("click", exportBackup);
  document.getElementById("restoreBtn").addEventListener("click", triggerRestore);
  document.getElementById("restoreInput").addEventListener("change", handleRestoreFile);
  // Focus goes back the moment a dialog loses its `open` attribute (a
  // microtask), not on its "close" event: that comes a task later, by when
  // the user may have moved on, or the same alert may be open again.
  trackInputModality();
  const closedDialogs = new MutationObserver((records) => {
    for (const { target } of records) if (!target.open) returnFocusAfterClose(target);
  });
  for (const dialog of document.querySelectorAll("dialog")) {
    closedDialogs.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").then((registration) => {
      // iOS home-screen installs are slow to notice a changed sw.js on their
      // own — nudge an update check on every launch instead of waiting for
      // whatever interval WebKit decides on internally.
      registration.update().catch(() => {});
    }).catch(() => {});
    // Once a newly-installed service worker takes over, the page it took
    // over on is still running the old cached app.js — reload once so the
    // new version actually shows up instead of waiting for the next launch.
    // Not on a first install (nothing old to replace), and never while a
    // dialog is open: the reload would close it and drop what it was asking.
    // Not right after it closes either: the answer may have started async work
    // (share sheet, retried push, join) a reload would kill — so wait until the
    // page is backgrounded.
    let reloadedForNewVersion = false;
    const hadController = Boolean(navigator.serviceWorker.controller);
    const reloadWhenIdle = () => {
      if (!document.querySelector("dialog[open]")) {
        window.location.reload();
        return;
      }
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") window.location.reload();
      });
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloadedForNewVersion) return;
      reloadedForNewVersion = true;
      reloadWhenIdle();
    });
  }
}

init();

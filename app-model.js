// app-model.js: the core model. i18n/number/date formatting helpers, default settings, ink
// contrast colors, the global `state` and interaction flags, date math and the per-day owner
// logic (describeCell, month cells, stats, handovers). Loaded first; no DOM wiring here.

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

// A day key that names a real calendar day ("2026-02-31" does not) in a sane
// range. The server refuses impossible days, and with them the whole batch of
// changes they travel in, so keys from storage or a backup are checked here.
const MIN_DATE_KEY_YEAR = 1970;
const MAX_DATE_KEY_YEAR = 2100;

function isValidDateKey(key) {
  if (typeof key !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const year = Number(key.slice(0, 4));
  return year >= MIN_DATE_KEY_YEAR && year <= MAX_DATE_KEY_YEAR && dateKey(parseDateKey(key)) === key;
}

// Text as the server stores it: trimmed, at most `max` UTF-16 units (what the
// server and the fields' maxlength count), cut between characters, never
// inside an emoji's surrogate pair, and without a space left at the cut.
function clampText(text, max) {
  let out = "";
  for (const char of text.trim()) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out.trimEnd();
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

function formatFullDate(date) {
  return date.toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

// "Sa., 12. Dez."
function formatShortDate(date) {
  return date.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short" });
}

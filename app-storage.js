// app-storage.js: persistence. localStorage load/save, legacy-format migration, settings
// sanitizing, and the JSON backup export/restore.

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
    // reach classList.add later, where a stray space would throw and brick
    // render(), or the sync, where the server refuses an impossible day.
    if (VALID_OWNERS.has(owner) && isValidDateKey(key)) {
      // defineProperty (not migrated[key] = owner) so a "__proto__" key from
      // an imported backup lands as a plain own property instead of invoking
      // the accessor and re-parenting `migrated` into an undeletable entry.
      Object.defineProperty(migrated, key, { value: owner, writable: true, enumerable: true, configurable: true });
    }
  }
  return migrated;
}

// Notes from localStorage or a backup: only real days, only text, within the
// server's limit (see clampText); anything else is dropped like a bad owner.
function sanitizeNotes(map) {
  const notes = {};
  for (const [key, value] of Object.entries(asPlainObjectOrFallback(map, {}))) {
    if (!isValidDateKey(key) || typeof value !== "string") continue;
    const note = clampText(value, SYNC_MAX_NOTE_LENGTH);
    if (note) notes[key] = note;
  }
  return notes;
}

const LEGACY_SETTINGS_KEYS = {
  mineName: "p1Name",
  exName: "p2Name",
  mineColor: "p1Color",
  exColor: "p2Color",
};

// What CSS takes as a hex colour (and the server, server/src/validate.js):
// 3, 4, 6 or 8 digits. The color well itself only ever gives #rrggbb.
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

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
    // Only text (or a number) counts: String() of an object from a
    // hand-edited file can throw ({"toString": ""}) or read "[object Object]".
    const value = settings[key];
    const name = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
    settings[key] = name || defaultName(key);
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

// Each stored map is cleaned on load like a restored backup. Only entries and
// splitOrder hold owner values ("mine"/"ex"/"p1"/"p2"); notes are free-form
// user text and must not be run through the owner migration.
const LOAD_SANITIZERS = {
  entries: migrateLegacyOwnerMap,
  splitOrder: migrateLegacyOwnerMap,
  notes: sanitizeNotes,
};

function loadState() {
  for (const [stateKey, storageKey] of Object.entries(JSON_FIELDS)) {
    state[stateKey] = LOAD_SANITIZERS[stateKey](loadJSON(storageKey, {}));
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
    // A bogus notes type (a bare number, or an array, which also passes
    // typeof === "object") ends up as no notes; so do impossible days and
    // non-text values inside it.
    state.notes = sanitizeNotes(data.notes);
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

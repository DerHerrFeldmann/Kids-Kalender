// app-settings.js: the Settings sheet. Names/colors form, the a11y-aids opt-in, the
// language picker and the privacy sheet.

// `isName` marks name fields, which get trimmed and defaulted; color
// inputs always yield a valid hex value, so they're taken as-is.
const SETTINGS_FIELDS = [
  { settingsKey: "p1Name", inputId: "p1NameInput", isName: true },
  { settingsKey: "p1Color", inputId: "p1ColorInput" },
  { settingsKey: "p2Name", inputId: "p2NameInput", isName: true },
  { settingsKey: "p2Color", inputId: "p2ColorInput" },
];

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

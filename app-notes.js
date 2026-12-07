// app-notes.js: the day-note sheet. Note text normalizing, the character counter, keeping
// the sheet above the on-screen keyboard, open/close/save of a note.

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

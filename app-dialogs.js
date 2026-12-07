// app-dialogs.js: dialog infrastructure. Focus return after sheets/alerts, showModalFrom(),
// and the promise-based askConfirm()/askInfo() alerts.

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

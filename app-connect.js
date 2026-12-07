// app-connect.js: connecting by hand. The "Mit Einladungslink verbinden" sheet (paste a link
// or key), the "Eltern-/Kinder-Link kopieren" rows and the first-launch tip of the installed app.

// An app added to the Home Screen has its own storage, separate from Safari's,
// and opening a link starts Safari, not the app: so a calendar joined in
// Safari is missing in the installed app. Copying the link in Safari and
// pasting it here connects it (the key never goes into the address bar).

// Device-local like the notes tip: never synced, backed up or restored.
const CONNECT_HINT_DISMISSED_KEY = "kk.connectHint.dismissed";

let connectBusy = false;

/** Shows or hides the setup/connect rows, the storage footer and the tip; called by updateSyncUi(). */
function updateConnectUi() {
  const enabled = syncEngine.isEnabled();
  // A refused key (link reset) can only be replaced by a new link: in the
  // installed app that has to be pasted too.
  const offerConnect = !enabled || syncEngine.wasRejected();
  document.getElementById("syncCreateActions").hidden = !offerConnect;
  document.getElementById("syncCreateBtn").hidden = enabled;
  document.getElementById("connectStorageHint").hidden = enabled;
  // Once connected (or set up here) the tip has done its job for good.
  const dismissed = localStorage.getItem(CONNECT_HINT_DISMISSED_KEY) === "1";
  if (enabled && !dismissed) localStorage.setItem(CONNECT_HINT_DISMISSED_KEY, "1");
  const hint = document.getElementById("connectHint");
  const show = !enabled && !dismissed && isStandaloneInstall();
  // Hiding the focused button would drop focus to <body>.
  if (!show && hint.contains(document.activeElement)) focusActiveBrush();
  hint.hidden = !show;
}

function setConnectError(key) {
  const input = document.getElementById("connectInput");
  const error = document.getElementById("connectError");
  const text = key ? t(key) : "";
  // An alert region: rewriting the same text would announce it again.
  if (error.textContent !== text) error.textContent = text;
  if (key) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

/** The field's text as { key, readKey }, or null with the reason shown under it. */
function readConnectInput() {
  const text = document.getElementById("connectInput").value;
  if (!text.trim()) {
    setConnectError("connect.errorEmpty");
    return null;
  }
  const link = KKSync.parseLinkInput(text);
  setConnectError(link ? "" : "connect.errorInvalid");
  return link;
}

function openConnectSheet(opener) {
  const dialog = document.getElementById("connectDialog");
  // The opener may be gone by the time the sheet closes (connected): then
  // the Settings sheet it was in, or the gear, is where to continue from.
  showModalFrom(dialog, () => {
    if (opener.offsetParent) return opener;
    return opener.closest("dialog[open]") || document.getElementById("settingsBtn");
  });
  // The sheet, not the field: no keyboard over "Einfügen" right away.
  dialog.focus();
}

function closeConnectSheet() {
  document.getElementById("connectInput").value = "";
  setConnectError("");
}

async function pasteConnectLink() {
  const input = document.getElementById("connectInput");
  let text;
  try {
    // iOS asks with its own "Paste" bubble; refused or missing: type/paste by hand.
    text = await navigator.clipboard.readText();
  } catch {
    // stays undefined
  }
  if (typeof text !== "string") {
    input.focus();
    return;
  }
  input.value = text.trim();
  if (input.value) readConnectInput();
  else input.focus();
}

async function submitConnectLink() {
  if (connectBusy) return;
  const link = readConnectInput();
  if (!link) {
    document.getElementById("connectInput").focus();
    return;
  }
  connectBusy = true;
  let outcome;
  try {
    outcome = await joinSyncLink(link, { offlineText: "connect.offlineText" });
  } finally {
    connectBusy = false;
  }
  if (outcome !== "joined" && outcome !== "already") return;
  // Cancelled while the calendar was loading: the join went through anyway.
  const dialog = document.getElementById("connectDialog");
  if (dialog.open) dialog.close();
  if (outcome === "joined") setSyncNotice("connect.done");
}

/** Copies an invite link for pasting into the installed app (or a message); quiet unless it fails. */
async function copySyncLink(kind) {
  const url = syncLinkUrl(kind);
  if (url && (await copyUrl(url)) === "copied") setSyncNotice("notice.linkCopied");
}

function initConnect() {
  const row = document.getElementById("connectLinkBtn");
  row.addEventListener("click", () => openConnectSheet(row));
  const hintBtn = document.getElementById("connectHintBtn");
  hintBtn.addEventListener("click", () => openConnectSheet(hintBtn));
  document.getElementById("connectHintDismiss").addEventListener("click", () => {
    localStorage.setItem(CONNECT_HINT_DISMISSED_KEY, "1");
    updateConnectUi();
  });
  document.getElementById("connectDialog").addEventListener("close", closeConnectSheet);
  document.getElementById("connectPasteBtn").addEventListener("click", pasteConnectLink);
  document.getElementById("connectSubmitBtn").addEventListener("click", submitConnectLink);
  const input = document.getElementById("connectInput");
  input.addEventListener("input", () => setConnectError(""));
  // A link has no line breaks: Return connects (the key says "Go").
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    submitConnectLink();
  });
  document.getElementById("copyParentLinkBtn").addEventListener("click", () => copySyncLink("parent"));
  document.getElementById("copyKidsLinkBtn").addEventListener("click", () => copySyncLink("kids"));
}

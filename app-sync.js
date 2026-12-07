// app-sync.js: the online calendar (glue to sync.js). Snapshot/apply adapter, conflict
// dialog, the syncEngine, status line and notices, and creating/joining (#k=), rotating,
// leaving and deleting a shared calendar.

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
// server stores: one item per day plus one for the settings. Every item must
// pass the server's validation (server/src/validate.js) unchanged: a refused
// item fails the whole batch it is sent in, and a value the server would
// still normalise differs from what this device keeps as synced.
function syncSnapshot() {
  const items = {};
  const dates = new Set([...Object.keys(state.entries), ...Object.keys(state.notes)]);
  for (const date of dates) {
    if (!isValidDateKey(date)) continue;
    const value = {};
    const owner = state.entries[date];
    if (VALID_OWNERS.has(owner)) value.o = owner;
    const split = state.splitOrder[date];
    if (value.o === "both" && (split === "p1" || split === "p2")) value.s = split;
    const note = state.notes[date];
    if (typeof note === "string") {
      const text = clampText(note, SYNC_MAX_NOTE_LENGTH);
      if (text) value.n = text;
    }
    if (value.o || value.n) items[`d:${date}`] = value;
  }
  // This is the boundary to the server: only valid values leave, whatever
  // path filled state.settings (a copy, state itself stays as it is).
  const { p1Name, p2Name, p1Color, p2Color } = sanitizeSettings({ ...state.settings });
  items.settings = {
    p1Name: clampText(p1Name, SYNC_MAX_NAME_LENGTH),
    p2Name: clampText(p2Name, SYNC_MAX_NAME_LENGTH),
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
    const date = SYNC_DAY_KEY_RE.exec(key)?.[1];
    if (!isValidDateKey(date)) continue;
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
  updateConnectUi();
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
  return copyUrl(url);
}

/** To the clipboard; where that is refused, shown for copying by hand. Resolves to "copied" or "manual". */
async function copyUrl(url) {
  try {
    await navigator.clipboard.writeText(url);
    return "copied";
  } catch {
    await askInfo({ title: t("dialog.copyLink.title"), text: t("dialog.copyLink.text"), detail: url });
    return "manual";
  }
}

/** The invite link of this calendar ("parent" or "kids"); null (and a notice) when there is no kids link here. */
function syncLinkUrl(kind) {
  const readKey = syncEngine.readKey();
  if (kind === "kids" && !readKey) {
    setSyncNotice("notice.noChildLink");
    return null;
  }
  return kind === "kids"
    ? KKSync.buildLink(syncPageUrl(), { key: readKey })
    : KKSync.buildLink(syncPageUrl(), { key: syncEngine.key(), readKey });
}

async function shareSyncLink(kind) {
  const url = syncLinkUrl(kind);
  if (!url) return;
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

// Joins the calendar behind `link` ({ key, readKey }): from an opened link
// (#k=…) or one pasted in by hand (app-connect.js). Asks before replacing
// local entries, says what went wrong in an alert (never showing the key).
// `offlineText`: what to do once online (open the link again / tap again).
// Resolves to "joined", "already", "cancelled", "invalid" or "offline".
async function joinSyncLink(link, { offlineText = "dialog.join.offlineText" } = {}) {
  // A device whose key was refused (link reset, calendar deleted) is
  // re-joined by the new link -- and the old link, opened again, is invalid
  // rather than "already connected".
  const rejected = syncEngine.isEnabled() && syncEngine.wasRejected();
  if (rejected && syncEngine.key() === link.key) {
    askInfo({ title: t("dialog.join.invalidTitle"), text: t("dialog.join.invalidText") });
    return "invalid";
  }
  const alreadyJoined =
    syncEngine.isEnabled() && (syncEngine.key() === link.key || syncEngine.readKey() === link.key);
  if (alreadyJoined) {
    // Silence would look like the link worked: say why nothing changed.
    if (!document.getElementById("settingsDialog").open) openSettings();
    setSyncNotice(
      !isReadOnly() && link.key === syncEngine.readKey() ? "notice.alreadyParent" : "notice.alreadyJoined"
    );
    return "already";
  }

  const hasLocalData = Object.keys(state.entries).length > 0 || Object.keys(state.notes).length > 0;
  if (hasLocalData || syncEngine.isEnabled()) {
    const ok = await askConfirm(
      rejected
        ? { title: t("dialog.rejoin.title"), text: t("dialog.rejoin.text"), accept: t("dialog.rejoin.accept"), danger: true }
        : { title: t("dialog.join.title"), text: t("dialog.join.text"), accept: t("dialog.join.accept"), danger: true }
    );
    if (!ok) return "cancelled";
  }
  try {
    await syncEngine.join(link.key, link.readKey);
  } catch (err) {
    const offline = err.kind === "offline";
    // Not awaited: the caller goes on (drops an invalid link) right away.
    askInfo(
      offline
        ? { title: t("dialog.join.offlineTitle"), text: t(offlineText) }
        : { title: t("dialog.join.invalidTitle"), text: t("dialog.join.invalidText") }
    );
    return offline ? "offline" : "invalid";
  }
  setSyncNotice("");
  syncEngine.sync();
  return "joined";
}

// A link with `#k=…` opens a shared calendar. The key is stripped from the
// address bar once handled, so it doesn't linger in history or screenshots --
// but only then: a reload (e.g. for an app update, see init()) in the middle
// of joining must find the link still there to try again. Offline is not the
// link's fault either: kept, so opening the app again retries.
async function handleIncomingSyncLink() {
  const link = KKSync.parseLinkHash(location.hash);
  if (!link) return;
  let outcome = null;
  try {
    outcome = await joinSyncLink(link);
  } finally {
    if (outcome !== "offline") history.replaceState(null, "", location.pathname + location.search);
  }
}

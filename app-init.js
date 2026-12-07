// app-init.js: startup. Notes hint, day-change refresh, and init(): event wiring, first
// render, incoming links, service worker registration. Must be loaded LAST (calls init()).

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

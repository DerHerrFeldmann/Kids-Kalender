// app-push.js: push notifications (handover reminders). Subscribe/unsubscribe, the
// debounced handover upload, push language, and the reminder toggle in Settings.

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

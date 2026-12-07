// Server-side shape of the synced data. The client sends one item per key:
//   "d:YYYY-MM-DD"  { o?: "p1"|"p2"|"both", s?: "p1"|"p2", n?: string }
//   "settings"      { p1Name, p2Name, p1Color, p2Color }
// Values are rebuilt field by field in a fixed order, so unknown fields never
// reach the database and equal values serialize to identical strings (the
// server relies on that to recognise a retried, already-applied change).

import { MAX_SUBSCRIPTION_FIELD_LENGTH } from "./limits.js";
import { isPushLanguage } from "./push-messages.js";
import { isWellFormedKey } from "./util.js";

export const MAX_NOTE_LENGTH = 200;
export const MAX_NAME_LENGTH = 20;
export const MAX_HANDOVERS = 90;

const DAY_KEY_RE = /^d:(\d{4})-(\d{2})-(\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// CSS hex colours only: 3, 4, 6 or 8 digits (the app's color well gives #rrggbb).
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const OWNERS = new Set(["p1", "p2", "both"]);
const SPLIT_ORDERS = new Set(["p1", "p2"]);

export function isValidDateString(text) {
  if (typeof text !== "string" || !DATE_RE.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/**
 * Trimmed, at most `max` UTF-16 units, cut between characters (never inside
 * an emoji's surrogate pair) and without a space left at the cut. The same
 * rule as the app's clampText() (webapp/app-model.js).
 */
export function clampText(text, max) {
  let out = "";
  for (const char of text.trim()) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out.trimEnd();
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeDay(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  if (value.o !== undefined) {
    if (!OWNERS.has(value.o)) return null;
    out.o = value.o;
  }
  if (value.s !== undefined) {
    // A split order only means something on a day shared by both parents.
    if (value.o !== "both" || !SPLIT_ORDERS.has(value.s)) return null;
    out.s = value.s;
  }
  if (value.n !== undefined) {
    if (typeof value.n !== "string") return null;
    const note = value.n.trim();
    if (note.length > MAX_NOTE_LENGTH) return null;
    if (note) out.n = note;
  }
  // A day with neither owner nor note carries no information; clients send
  // a deletion for that instead.
  return out.o === undefined && out.n === undefined ? null : out;
}

function normalizeSettings(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const key of ["p1Name", "p2Name"]) {
    if (typeof value[key] !== "string") return null;
    const name = value[key].trim();
    if (!name || name.length > MAX_NAME_LENGTH) return null;
    out[key] = name;
  }
  for (const key of ["p1Color", "p2Color"]) {
    if (typeof value[key] !== "string" || !HEX_COLOR_RE.test(value[key])) return null;
    out[key] = value[key].toLowerCase();
  }
  return out;
}

export function isValidItemKey(key) {
  if (key === "settings") return true;
  const match = typeof key === "string" ? DAY_KEY_RE.exec(key) : null;
  return match !== null && isValidDateString(key.slice(2));
}

/**
 * Returns the normalized value for `key`, or `undefined` if either the key or
 * the value is invalid. `null` is a valid value for any valid key: it means
 * "delete this item".
 */
export function normalizeItemValue(key, value) {
  if (!isValidItemKey(key)) return undefined;
  if (value === null) return null;
  const normalized = key === "settings" ? normalizeSettings(value) : normalizeDay(value);
  return normalized ?? undefined;
}

export function sanitizeHandovers(handovers) {
  if (!Array.isArray(handovers)) return [];
  return handovers
    .filter(
      (h) =>
        isPlainObject(h) &&
        isValidDateString(h.date) &&
        typeof h.toOwnerName === "string" &&
        h.toOwnerName.trim().length > 0
    )
    .slice(0, MAX_HANDOVERS)
    .map((h) => {
      const note = typeof h.note === "string" ? clampText(h.note, MAX_NOTE_LENGTH) : "";
      return { date: h.date, toOwnerName: clampText(h.toOwnerName, MAX_NAME_LENGTH), ...(note ? { note } : {}) };
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

const isBoundedString = (value) => typeof value === "string" && value.length <= MAX_SUBSCRIPTION_FIELD_LENGTH;

export function isValidSubscription(subscription) {
  return (
    isPlainObject(subscription) &&
    isBoundedString(subscription.endpoint) &&
    subscription.endpoint.startsWith("https://") &&
    isPlainObject(subscription.keys) &&
    isBoundedString(subscription.keys.p256dh) &&
    isBoundedString(subscription.keys.auth)
  );
}

/**
 * A client-proposed key for POST /api/keys/rotate: `undefined` when none was
 * sent (the server generates one, as for older clients), the key when it has
 * exactly the generated format (32 random bytes, base64url without padding),
 * `null` when it is malformed.
 */
export function parseProposedKey(newKey) {
  if (newKey === undefined) return undefined;
  return isWellFormedKey(newKey) ? newKey : null;
}

/** The language code if the push texts exist in it (exact app code, e.g. "zh-Hans"), else null. */
export function normalizeLang(lang) {
  return isPushLanguage(lang) ? lang : null;
}

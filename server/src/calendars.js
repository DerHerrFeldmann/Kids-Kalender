import { MAX_ITEMS_PER_CALENDAR } from "./limits.js";
import { generateKey, sha256Hex } from "./util.js";

const ACTIVITY_REFRESH_MS = 24 * 60 * 60 * 1000;
// Documented to users in the app's privacy sheet (CALENDAR_EXPIRE_DAYS in app.js).
export const CALENDAR_EXPIRE_DAYS = 400;

function parseRow(row) {
  return {
    key: row.key,
    value: row.deleted ? null : JSON.parse(row.value),
    rev: row.rev,
    deleted: row.deleted === 1,
  };
}

export async function createCalendar(env, now = new Date()) {
  const writeKey = generateKey();
  const readKey = generateKey();
  const iso = now.toISOString();
  await env.DB.prepare(
    "INSERT INTO calendars (write_hash, read_hash, created_at, last_active_at) VALUES (?1, ?2, ?3, ?3)"
  )
    .bind(await sha256Hex(writeKey), await sha256Hex(readKey), iso)
    .run();
  return { writeKey, readKey, rev: 0 };
}

/** Resolves a bearer key to `{ id, role, rev }`, or `null` for an unknown key. */
export async function authenticate(env, key, now = new Date()) {
  const hash = await sha256Hex(key);
  const row = await env.DB.prepare(
    "SELECT id, rev, write_hash, last_active_at FROM calendars WHERE write_hash = ?1 OR read_hash = ?1"
  )
    .bind(hash)
    .first();
  if (!row) return null;
  // Read polling must not turn into a database write per request, so the
  // activity stamp (used only for expiring abandoned calendars) is
  // refreshed at most once a day.
  if (now.getTime() - new Date(row.last_active_at).getTime() > ACTIVITY_REFRESH_MS) {
    await env.DB.prepare("UPDATE calendars SET last_active_at = ?2 WHERE id = ?1")
      .bind(row.id, now.toISOString())
      .run();
  }
  return { id: row.id, role: row.write_hash === hash ? "write" : "read", rev: row.rev };
}

// Items changed after `since`. A first full sync (since = 0) has nothing to
// delete, so tombstones would only be dead weight there.
const CHANGED_SINCE = "FROM items WHERE calendar_id = ?1 AND rev > ?2 AND (?2 > 0 OR deleted = 0)";

/**
 * Without `limit`: everything after `since` and the calendar's revision
 * (`{ rev, items }`, the response older clients expect).
 *
 * With `limit`: one page in revision order, `{ rev, items, hasMore, cursor }`.
 * A page holds the first `limit` items plus the rest of the last revision
 * among them -- items written by one request share a revision, and a page
 * boundary inside one would make the next page (`since = cursor`) skip
 * the rest. `cursor` is the highest revision on the page (`since` if empty).
 * `rev` is the calendar's revision on the last page and `cursor` before
 * that, so a client storing `rev` after any page resumes correctly.
 * Everything is read in one D1 batch, i.e. one consistent snapshot.
 */
export async function listChanges(env, calendarId, since, limit = null) {
  const revQuery = env.DB.prepare("SELECT rev FROM calendars WHERE id = ?1").bind(calendarId);
  if (limit === null) {
    const [revResult, itemsResult] = await env.DB.batch([
      revQuery,
      env.DB.prepare(`SELECT key, value, rev, deleted ${CHANGED_SINCE} ORDER BY rev, key`).bind(calendarId, since),
    ]);
    return { rev: revResult.results[0].rev, items: itemsResult.results.map(parseRow) };
  }
  // The revision of the limit-th item; NULL when fewer are left (last page).
  // The fallback is a constant so the index range has an upper bound.
  const boundary = `(SELECT rev ${CHANGED_SINCE} ORDER BY rev LIMIT 1 OFFSET ?3 - 1)`;
  const [revResult, itemsResult, moreResult] = await env.DB.batch([
    revQuery,
    env.DB.prepare(
      `SELECT key, value, rev, deleted ${CHANGED_SINCE} AND rev <= COALESCE(${boundary}, 9007199254740991) ORDER BY rev, key`
    ).bind(calendarId, since, limit),
    // Later pages ask with since > 0, so tombstones count from here on.
    env.DB.prepare(
      `SELECT EXISTS (SELECT 1 FROM items WHERE calendar_id = ?1 AND rev > ${boundary}) AS more`
    ).bind(calendarId, since, limit),
  ]);
  const items = itemsResult.results.map(parseRow);
  const hasMore = moreResult.results[0].more === 1;
  const cursor = items.length ? items[items.length - 1].rev : since;
  return { rev: hasMore ? cursor : revResult.results[0].rev, items, hasMore, cursor };
}

/**
 * Applies a batch of `{ key, value, baseRev }` changes (value `null` deletes).
 *
 * A change is a conflict when the item was modified after the revision the
 * client based its edit on (`items.rev > baseRev`) -- unless `force` is set,
 * or the stored value already equals the incoming one (a retry of a request
 * whose response got lost). Conflicting changes are left untouched and
 * returned with the current server state.
 *
 * Everything runs in one D1 batch (a single transaction), so the check and
 * the write can't be interleaved with another request.
 */
export async function applyChanges(env, calendarId, changes, force, now = new Date()) {
  const { n: existingCount } = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM items WHERE calendar_id = ?1"
  )
    .bind(calendarId)
    .first();
  if (existingCount + changes.length > MAX_ITEMS_PER_CALENDAR) {
    return { error: "calendar_full" };
  }

  const newRev = "(SELECT rev FROM calendars WHERE id = ?1)";
  const statements = [
    env.DB.prepare("UPDATE calendars SET rev = rev + 1, last_active_at = ?2 WHERE id = ?1").bind(
      calendarId,
      now.toISOString()
    ),
  ];
  for (const change of changes) {
    const serialized = change.value === null ? null : JSON.stringify(change.value);
    statements.push(
      env.DB.prepare(
        `INSERT INTO items (calendar_id, key, value, rev, deleted)
         VALUES (?1, ?2, ?3, ${newRev}, ?4)
         ON CONFLICT (calendar_id, key) DO UPDATE
           SET value = excluded.value, rev = excluded.rev, deleted = excluded.deleted
           WHERE ?5 = 1 OR items.rev <= ?6 OR (items.value IS excluded.value AND items.deleted = excluded.deleted)`
      ).bind(calendarId, change.key, serialized, serialized === null ? 1 : 0, force ? 1 : 0, change.baseRev)
    );
  }
  statements.push(
    // Anything of ours not stamped with the new revision lost the check.
    env.DB.prepare(
      `SELECT key, value, rev, deleted FROM items
       WHERE calendar_id = ?1 AND key IN (SELECT value FROM json_each(?2)) AND rev <> ${newRev}`
    ).bind(calendarId, JSON.stringify(changes.map((c) => c.key))),
    env.DB.prepare("SELECT rev FROM calendars WHERE id = ?1").bind(calendarId)
  );

  const results = await env.DB.batch(statements);
  const conflictRows = results[results.length - 2].results;
  const rev = results[results.length - 1].results[0].rev;
  const conflicts = conflictRows.map(parseRow);
  const conflicted = new Set(conflicts.map((c) => c.key));
  return {
    rev,
    applied: changes.map((c) => c.key).filter((key) => !conflicted.has(key)),
    conflicts,
  };
}

/**
 * Replaces one of the two keys; the old one stops working immediately.
 * Returns the new key, or `null` if `key` (client-proposed) is already in use
 * anywhere else: as another calendar's key, or as this calendar's other key
 * (one key must never authenticate as two roles or calendars).
 *
 * Setting a key to the value it already has is a no-op success, so a client
 * can safely retry a rotation whose response got lost.
 */
export async function rotateKey(env, calendarId, which, key = generateKey()) {
  const column = which === "write" ? "write_hash" : "read_hash";
  const hash = await sha256Hex(key);
  try {
    // Check and write in one statement, so no other rotation can slip in between.
    const { meta } = await env.DB.prepare(
      `UPDATE calendars SET ${column} = ?2 WHERE id = ?1 AND NOT EXISTS (
         SELECT 1 FROM calendars
         WHERE (write_hash = ?2 OR read_hash = ?2) AND NOT (id = ?1 AND ${column} = ?2)
       )`
    )
      .bind(calendarId, hash)
      .run();
    return meta.changes ? key : null;
  } catch (err) {
    // The UNIQUE constraints are the last line of defence for the same case.
    if (/UNIQUE constraint failed/i.test(String(err?.message))) return null;
    throw err;
  }
}

export async function setHandovers(env, calendarId, handovers, now = new Date()) {
  await env.DB.prepare("UPDATE calendars SET handovers = ?2, handovers_synced_at = ?3 WHERE id = ?1")
    .bind(calendarId, JSON.stringify(handovers), now.toISOString())
    .run();
}

/**
 * Deletes a calendar for good. Its items and push subscriptions go with it:
 * D1 enforces foreign keys, so ON DELETE CASCADE applies (covered by a test).
 */
export async function deleteCalendar(env, calendarId) {
  await env.DB.prepare("DELETE FROM calendars WHERE id = ?1").bind(calendarId).run();
}

export async function deleteExpiredCalendars(env, now = new Date()) {
  const cutoff = new Date(now.getTime() - CALENDAR_EXPIRE_DAYS * 86400000).toISOString();
  const result = await env.DB.prepare("DELETE FROM calendars WHERE last_active_at < ?1").bind(cutoff).run();
  return result.meta.changes;
}

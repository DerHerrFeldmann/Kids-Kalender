// Per-IP throttle for POST /api/calendars, the only endpoint that needs no
// key. Counts creations per IP and fixed UTC hour in D1. The IP is stored
// only as SHA-256(salt + IP) with a random salt per UTC day; salts and counts
// are purged after THROTTLE_RETENTION_DAYS (see purgeThrottle, run by the cron).
import { CALENDAR_CREATIONS_PER_HOUR, THROTTLE_RETENTION_DAYS } from "./limits.js";
import { generateKey, sha256Hex } from "./util.js";

// An IPv6 home network gets a whole /64, so any address in it counts as one.
export function throttleSubject(ip) {
  if (!ip.includes(":")) return ip;
  let groups;
  if (ip.includes("::")) {
    const [head, tail] = ip.split("::");
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  } else {
    groups = ip.split(":");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => (parseInt(g, 16) || 0).toString(16))
    .join(":")}::/64`;
}

function limitFor(env) {
  const configured = Number.parseInt(env.CALENDAR_CREATE_LIMIT ?? "", 10);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : CALENDAR_CREATIONS_PER_HOUR;
}

/**
 * Counts one creation attempt for `ip` and returns `null` if it may go
 * ahead, else the seconds until the window ends (for Retry-After).
 * Without an IP (never on Cloudflare's edge, which always sets
 * CF-Connecting-IP; only local tests) there is nothing to count.
 */
export async function countCreation(env, ip, now = new Date()) {
  if (!ip) return null;
  const iso = now.toISOString();
  const day = iso.slice(0, 10);
  const hour = iso.slice(0, 13);
  const [, saltResult] = await env.DB.batch([
    env.DB.prepare("INSERT INTO throttle_salts (day, salt) VALUES (?1, ?2) ON CONFLICT (day) DO NOTHING").bind(
      day,
      generateKey()
    ),
    env.DB.prepare("SELECT salt FROM throttle_salts WHERE day = ?1").bind(day),
  ]);
  const ipHash = await sha256Hex(`${saltResult.results[0].salt}:${throttleSubject(ip)}`);
  const { count } = await env.DB.prepare(
    `INSERT INTO calendar_creations (ip_hash, hour, count) VALUES (?1, ?2, 1)
     ON CONFLICT (ip_hash, hour) DO UPDATE SET count = count + 1
     RETURNING count`
  )
    .bind(ipHash, hour)
    .first();
  if (count <= limitFor(env)) return null;
  const windowEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1);
  return Math.max(1, Math.ceil((windowEnd - now.getTime()) / 1000));
}

export async function purgeThrottle(env, now = new Date()) {
  const cutoff = new Date(now.getTime() - THROTTLE_RETENTION_DAYS * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM calendar_creations WHERE hour < ?1").bind(cutoff.slice(0, 13)),
    env.DB.prepare("DELETE FROM throttle_salts WHERE day < ?1").bind(cutoff.slice(0, 10)),
  ]);
}

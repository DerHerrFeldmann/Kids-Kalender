import { env, exports } from "cloudflare:workers";

export const ORIGIN = "https://apartogether.de";

export async function api(method, path, { key, body, origin, headers } = {}) {
  const res = await exports.default.fetch(
    new Request(`https://api.test${path}`, {
      method,
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

export async function newCalendar() {
  const { status, body } = await api("POST", "/api/calendars");
  if (status !== 201) throw new Error(`calendar creation failed: ${status}`);
  return body;
}

export function day(date, value) {
  return { key: `d:${date}`, value, baseRev: 0 };
}

export async function write(key, changes, extra = {}) {
  return api("POST", "/api/changes", { key, body: { changes, ...extra } });
}

export async function read(key, since = 0) {
  return api("GET", `/api/changes?since=${since}`, { key });
}

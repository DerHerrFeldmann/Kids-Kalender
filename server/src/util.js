// Every API answer, errors and 404 included: never cached (they carry
// calendar data or state that changes any moment), never MIME-sniffed.
export function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 256 bits of randomness as 43 base64url characters: not guessable, so the
// key itself is the credential and only its hash needs to be stored.
export function generateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedKey(key) {
  return typeof key === "string" && KEY_RE.test(key);
}

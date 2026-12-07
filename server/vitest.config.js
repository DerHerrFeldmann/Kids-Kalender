import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { webcrypto } from "node:crypto";

// A real throwaway VAPID key pair, so push payload encryption and signing
// really run in the tests; only the final HTTP call to the push service is mocked.
async function generateVapidKeys() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateJwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  const publicRaw = await webcrypto.subtle.exportKey("raw", pair.publicKey);
  return {
    privateKey: privateJwk.d,
    publicKey: Buffer.from(publicRaw).toString("base64url"),
  };
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const vapid = await generateVapidKeys();
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            VAPID_PRIVATE_KEY: vapid.privateKey,
            VAPID_PUBLIC_KEY: vapid.publicKey,
            // Replay/tuning of the fast-check properties (test/properties.test.js).
            FC_SEED: process.env.FC_SEED ?? "",
            FC_RUNS: process.env.FC_RUNS ?? "",
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.js"],
      setupFiles: ["./test/setup.js"],
      coverage: {
        provider: "istanbul",
        include: ["src/**"],
        reporter: ["text", "lcov"],
        thresholds: { statements: 95, branches: 90, functions: 95, lines: 95 },
      },
    },
  };
});

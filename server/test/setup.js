import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// No storage isolation between tests: start each one from an empty database.
// Deleting calendars cascades to items and push subscriptions.
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM calendars"),
    env.DB.prepare("DELETE FROM calendar_creations"),
    env.DB.prepare("DELETE FROM throttle_salts"),
    env.DB.prepare("DELETE FROM meta"),
  ]);
});

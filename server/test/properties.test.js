// Property-based tests (fast-check) of the push texts and the Berlin date
// logic, in the Workers runtime (workerd's Intl: plural rules, time zones).
//
// | function                    | invariant                                                       | generator                         | bug found |
// |-----------------------------|-----------------------------------------------------------------|-----------------------------------|-----------|
// | buildCountdownNotification  | for all 14 languages (and an unknown one = English): no         | names/notes with {name}, {note},  | no        |
// |                             | "undefined", no unreplaced {placeholder}; name and note appear  | $&, $1, emoji, RTL; handovers     |           |
// |                             | verbatim (single-pass fill: the body with the real texts equals | through sanitizeHandovers; 0..    |           |
// |                             | the body with neutral stand-ins, stand-ins swapped back); the   | 40000 days ahead, past ones mixed |           |
// |                             | plural template exists; the count appears formatted in the      | in                                |           |
// |                             | language; badge = days left (> 0); body length bounded          |                                   |           |
// | daysBetweenDateKeys         | equals a day count from integer civil-date arithmetic           | any two days 1970-2100            | no        |
// | berlinClock/berlinDateKey   | equal a reference from the EU DST rule (last Sunday of March/   | instants 2000-2099, half of them  | no        |
// |                             | October, 01:00 UTC) and UTC arithmetic                          | within 3 h of a DST switch        |           |
// | cron countdown slot starts  | over hourly runs: starts 11, 12 or 13 h apart (11/13 only      | 4-day windows of hourly runs,     | no (**)   |
// |                             | across the March/October switch), every half day exactly once,  | starts near DST switches          |           |
// |                             | so any 13 consecutive hourly runs contain a start               |                                   |           |
//
// (**) "never two starts within 12 h" does not hold and isn't the design:
// the slots start at 00:00 and 12:00 Berlin wall-clock time, and on the
// March switch day those are 11 real hours apart (13 in October). Each
// half day still starts exactly once, which is what cron.js promises.
//
// Replay: FC_SEED=<seed> npx vitest run test/properties.test.js (the seed
// is in fast-check's failure message). FC_RUNS overrides the run counts.
// Runs: 500-1000 each (~2 s in total).
import { env } from "cloudflare:workers";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CRON_TASKS, pushSlot } from "../src/cron.js";
import { berlinClock, berlinDateKey, buildCountdownNotification, daysBetweenDateKeys } from "../src/push.js";
import { PUSH_LANGUAGES, PUSH_MESSAGES } from "../src/push-messages.js";
import { MAX_NAME_LENGTH, MAX_NOTE_LENGTH, sanitizeHandovers } from "../src/validate.js";

// Mirrors tests/support/property.js (other runner, no seed annotation:
// fast-check's failure message carries the seed).
function check(property, numRuns, examples = []) {
  const seed = env.FC_SEED ? Number(env.FC_SEED) : Date.now() ^ (Math.random() * 2 ** 31);
  return fc.assert(property, { numRuns: env.FC_RUNS ? Number(env.FC_RUNS) : numRuns, seed, examples });
}

const DAY = 86400000;
const keyOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayKey = fc.integer({ min: Date.UTC(1970, 0, 1) / DAY, max: Date.UTC(2100, 11, 31) / DAY }).map((d) => keyOf(d * DAY));

// ------------------------------------------------------------ push texts --

const tricky = fc.constantFrom("{name}", "{note}", "{count}", "$&", "$1", "$$", "$'", "undefined", "😀", "عربي", "{", "}");
const text = (max) =>
  fc
    .array(fc.oneof(tricky, fc.string({ unit: "grapheme", maxLength: 6 })), { maxLength: 12 })
    .map((parts) => parts.join("").slice(0, max));
const lang = fc.oneof(fc.constantFrom(...PUSH_LANGUAGES), fc.constantFrom("xx", "de-AT", "", "__proto__"));

const allTemplates = Object.values(PUSH_MESSAGES).flatMap((d) => [
  ...Object.values(d).filter((v) => typeof v === "string"),
  ...Object.values(d.inDays),
]);
const BODY_MAX = Math.max(...allTemplates.map((t) => t.length)) + MAX_NAME_LENGTH + MAX_NOTE_LENGTH + 20;

// Neutral stand-ins: no braces, no "$", nothing a template contains.
const NAME_STANDIN = "\u0001N\u0001";
const NOTE_STANDIN = "\u0002T\u0002";

describe("buildCountdownNotification", () => {
  it("fills every language's texts completely and verbatim", () => {
    check(
      fc.property(
        lang,
        dayKey,
        fc.integer({ min: 0, max: 40000 }),
        text(30),
        fc.option(text(250), { nil: undefined }),
        fc.boolean(),
        (language, today, ahead, rawName, rawNote, withPast) => {
          const date = keyOf(Date.parse(`${today}T00:00:00Z`) + ahead * DAY);
          const past = keyOf(Date.parse(`${today}T00:00:00Z`) - DAY);
          const raw = [{ date, toOwnerName: rawName, note: rawNote }];
          if (withPast) raw.push({ date: past, toOwnerName: "Old", note: "old" });
          const handovers = sanitizeHandovers(raw);
          const next = handovers.find((h) => h.date >= today);
          const dict = PUSH_MESSAGES[Object.hasOwn(PUSH_MESSAGES, language) ? language : "en"];

          const real = buildCountdownNotification(handovers, today, language);
          expect(typeof real.body).toBe("string");
          expect(real.body.length).toBeLessThanOrEqual(BODY_MAX);
          if (!next) {
            expect(real).toEqual({ title: "Apartogether", body: dict.none, badge: null });
            return;
          }
          const daysLeft = daysBetweenDateKeys(today, next.date);
          expect(daysLeft).toBe(ahead);
          expect(real.badge).toBe(daysLeft > 0 ? daysLeft : null);
          expect(real.title).toBe(daysLeft <= 1 ? dict.titleHandover : dict.titleCountdown);

          const standIn = buildCountdownNotification(
            [{ ...next, toOwnerName: NAME_STANDIN, ...(next.note ? { note: NOTE_STANDIN } : {}) }],
            today,
            language
          );
          expect(standIn.body).not.toMatch(/undefined|\{\w+\}/);
          expect(standIn.body).toContain(NAME_STANDIN);
          const showsNote = daysLeft === 1 && Boolean(next.note);
          expect(standIn.body.includes(NOTE_STANDIN)).toBe(showsNote);
          const swapped = standIn.body.split(NAME_STANDIN).join(next.toOwnerName).split(NOTE_STANDIN).join(next.note);
          expect(real.body).toBe(swapped);
          if (daysLeft >= 2) {
            // The plural form exists; it shows the number unless the word
            // carries it (Arabic dual "يومين" = two days).
            const code = Object.hasOwn(PUSH_MESSAGES, language) ? language : "en";
            const template = dict.inDays[new Intl.PluralRules(code).select(daysLeft)];
            expect(typeof template).toBe("string");
            if (template.includes("{count}")) expect(real.body).toContain(new Intl.NumberFormat(code).format(daysLeft));
          }
        }
      ),
      1000,
      // Shrunk counterexample of a first, wrong version of the property
      // (the Arabic dual names no number), kept as a fixed case.
      [["ar", "1970-01-01", 2, "!", undefined, false]]
    );
  }, 60_000);
});

// ------------------------------------------------------------ Berlin time --

// Days since 1970-01-01 of a civil date, integer arithmetic only
// (H. Hinnant's days_from_civil).
function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
const parseKey = (key) => key.split("-").map(Number);

// Last Sunday of a month at 01:00 UTC: when the EU switches (since 1996).
function lastSunday0100Utc(year, month) {
  const last = daysFromCivil(year, month + 1, 1) - 1; // the month's last day (month is 3 or 10)
  const weekday = (((last + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday (4); 0 = Sunday
  return (last - weekday) * DAY + 3600000;
}
function referenceBerlin(ms) {
  const year = new Date(ms).getUTCFullYear();
  const summer = ms >= lastSunday0100Utc(year, 3) && ms < lastSunday0100Utc(year, 10);
  const local = new Date(ms + (summer ? 2 : 1) * 3600000);
  return { dateKey: local.toISOString().slice(0, 10), hour: local.getUTCHours() };
}

const switchInstant = fc
  .record({ year: fc.integer({ min: 2000, max: 2099 }), month: fc.constantFrom(3, 10), minutes: fc.integer({ min: -180, max: 180 }) })
  .map(({ year, month, minutes }) => lastSunday0100Utc(year, month) + minutes * 60000);
const instant = fc.oneof(fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2099, 11, 31) }), switchInstant);

describe("Berlin dates", () => {
  it("daysBetweenDateKeys counts calendar days", () => {
    check(
      fc.property(dayKey, dayKey, (from, to) => {
        expect(daysBetweenDateKeys(from, to)).toBe(daysFromCivil(...parseKey(to)) - daysFromCivil(...parseKey(from)));
      }),
      1000
    );
  });

  it("berlinClock and berlinDateKey follow the EU DST rule", () => {
    expect(referenceBerlin(Date.UTC(2026, 2, 29, 0, 59)).hour).toBe(1); // reference sanity: 01:59 CET
    expect(referenceBerlin(Date.UTC(2026, 2, 29, 1, 0)).hour).toBe(3); // 03:00 CEST
    check(
      fc.property(instant, (ms) => {
        const expected = referenceBerlin(ms);
        expect(berlinClock(new Date(ms))).toEqual(expected);
        expect(berlinDateKey(new Date(ms))).toBe(expected.dateKey);
      }),
      1000
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it("the countdown starts each half day exactly once, 11-13 hours apart", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {}); // one "push run" line per start
    const countdown = CRON_TASKS.find((t) => t.name === "countdown").run;
    // A database with nothing due: each call of runCountdown is one batch.
    let runs = [];
    const emptyDb = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => {
        runs.push(true);
        return [{ meta: { changes: 0 } }, { results: [{ n: 0 }] }, { results: [] }];
      },
    };
    const startHour = fc.oneof(
      fc.integer({ min: Date.UTC(2000, 0, 1) / 3600000, max: Date.UTC(2099, 11, 28) / 3600000 }),
      switchInstant.map((ms) => Math.floor(ms / 3600000) - 48)
    );
    await check(
      fc.asyncProperty(startHour, async (first) => {
        let state = {};
        const starts = [];
        for (let h = first; h < first + 96; h++) {
          const now = new Date(h * 3600000);
          const clock = berlinClock(now);
          runs = [];
          const result = await countdown({ DB: emptyDb }, { now, clock, state, send: async () => "sent" });
          if (runs.length) starts.push({ hour: h, slot: pushSlot(clock) });
          state = { ...state, ...result.meta };
        }
        expect(new Set(starts.map((s) => s.slot)).size).toBe(starts.length);
        for (let i = 1; i < starts.length; i++) {
          const gap = starts[i].hour - starts[i - 1].hour;
          expect([11, 12, 13]).toContain(gap);
          if (gap !== 12) {
            // Only across a switch: the UTC offset differs between the two starts.
            const offset = (h) => (referenceBerlin(h * 3600000).hour - new Date(h * 3600000).getUTCHours() + 24) % 24;
            expect(offset(starts[i].hour)).not.toBe(offset(starts[i - 1].hour));
          }
        }
        // At most 12 hours before the first start and after the last one.
        expect(starts[0].hour - first).toBeLessThanOrEqual(12);
        expect(first + 95 - starts[starts.length - 1].hour).toBeLessThanOrEqual(12);
      }),
      500
    );
  }, 60_000); // ~2 s alone (48 000 cron hours); generous for a loaded CI runner
});

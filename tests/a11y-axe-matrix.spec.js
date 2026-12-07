// Accessibility matrix: every UI language x {light, dark} x every screen.
//
// Per language and color scheme two tests walk the app the way a person
// would: a local device (main screen, select mode, Settings, the language
// picker, Privacy, the connect sheet, the installed app's connect tip, a
// note, the share action sheet and every kind of alert, then
// prefers-contrast: more and the in-app "accessibility aids"), and a
// shared calendar (the online parent's Settings, a kid's read-only device:
// main screen, a note, Settings). On each screen they:
//   1. run axe-core with the WCAG 2.0/2.1/2.2 A+AA tags plus best-practice
//      on the reference phone (390x844), and the layout-dependent rules
//      again on a 320x568 phone, where more sheets scroll;
//   2. measure every visible, enabled control at 320px: the tappable area
//      must be at least 44x44 pt (Apple HIG; stricter than WCAG 2.2's 24px
//      in 2.5.8). Day cells are the one documented exception (DAY_CELL_MIN).
// axe's "incomplete" contrast cases (labels on the segmented control's
// pseudo-element thumb) are measured by hand. No axe rule is disabled; the
// experimental ones that fall under these tags are switched on, and the one
// documented false positive is filtered narrowly (dropOwnerMarkFalsePositive).
// All findings of a test are collected first and asserted together, so one
// run lists everything wrong in that language.
//
// Animations are off (reduced motion) so sheets are measured where they
// stop, and the clock is fixed so every run sees the same month.
const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;

const { API_BASE: API } = require("./support/env");
// A stuck step should fail on its own line, not as a whole-test timeout.
test.use({ actionTimeout: 20000 });

const LANGUAGES = ["en", "de", "es", "fr", "it", "pt", "ru", "tr", "id", "ko", "ja", "zh-Hans", "hi", "ar"];
const SCHEMES = ["light", "dark"];
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];
// axe ships these off as "experimental"; they fall under the tags above
// (2.5.3 Label in Name, 1.3.4 Orientation, 1.3.1 fake headings, focusable
// elements without a role), so they are switched on here.
const EXPERIMENTAL_ON = Object.fromEntries(
  ["label-content-name-mismatch", "css-orientation-lock", "p-as-heading", "focus-order-semantics"].map((id) => [id, { enabled: true }])
);
const MIN_TARGET = 44;
// A month is 7 columns wide: at 320px a day cell is ~40pt wide (and ~49pt
// tall). It can't reach 44pt without dropping the inset card, so cells are
// held to WCAG 2.2 AA 2.5.8 (24px) in width and to 44pt in height.
const DAY_CELL_MIN = { width: 24, height: MIN_TARGET };

// iPhone SE (1st gen) and iPhone 13/14: the narrowest and the reference phone.
const SMALL = { width: 320, height: 568 };
const REGULAR = { width: 390, height: 844 };

const NOW = new Date("2026-08-12T12:00:00");
const SEED = {
  entries: { "2026-08-10": "p1", "2026-08-11": "p1", "2026-08-12": "p2", "2026-08-13": "both", "2026-08-14": "p2" },
  // Many short lines: on a small phone a viewer's note sheet has to scroll.
  notes: { "2026-08-14": Array.from({ length: 16 }, (_, i) => `${i + 1}. Kinderarzt 15 Uhr`).join("\n").slice(0, 200) },
};
const NOTE_DATE = "2026-08-14";

async function newDevice(browser, { lang, scheme, url = "/index.html", seed = true }) {
  const context = await browser.newContext({
    viewport: REGULAR,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    colorScheme: scheme,
    reducedMotion: "reduce",
    locale: lang === "zh-Hans" ? "zh-CN" : lang,
  });
  await context.clock.setFixedTime(NOW);
  await context.addInitScript(
    ({ api, lang, seed }) => {
      window.KK_API_BASE = api;
      navigator.share = async (data) => {
        window.__shared = data;
      };
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("kk.lang", lang);
        if (seed) {
          localStorage.setItem("kk.entries", JSON.stringify(seed.entries));
          localStorage.setItem("kk.notes", JSON.stringify(seed.notes));
        }
      }
    },
    { api: API, lang, seed: seed ? SEED : null }
  );
  const page = await context.newPage();
  page.on("dialog", (d) => d.dismiss());
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page };
}

/**
 * Documented false positive: with the accessibility aids on, a day shows its
 * owner's initial ("P", "PM") next to the number. axe's experimental
 * label-content-name-mismatch reads "10P" as the visible label and misses it
 * in "Montag, 10. August 2026, Papa". The label is the number; the initial
 * is a status glyph standing for the owner, who is named in full (WCAG
 * Understanding 2.5.3: symbolic text that isn't the label needn't be in the
 * name). Only nodes whose number really is in the name are dropped; any
 * other mismatch on a day still fails.
 */
async function dropOwnerMarkFalsePositive(page, results) {
  const rule = results.violations.find((v) => v.id === "label-content-name-mismatch");
  if (!rule) return;
  const keep = [];
  for (const node of rule.nodes) {
    const fine = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el?.matches(".day-cell") || !el.querySelector(".owner-mark")) return false;
      return el.getAttribute("aria-label").includes(el.querySelector(".num").textContent);
    }, node.target.join(" "));
    if (!fine) keep.push(node);
  }
  rule.nodes = keep;
  if (!keep.length) results.violations.splice(results.violations.indexOf(rule), 1);
}

/**
 * What axe leaves "incomplete" because the background is a pseudo-element:
 * the segmented control's labels sit on its sliding thumb (::before) or on
 * the track. Measured by hand: text 4.5:1 against the surface under it.
 */
async function segmentLabelContrast(page) {
  return page.evaluate(() => {
    // rgb()/rgba(), or color(srgb r g b / a) with 0..1 channels (what a
    // translucent color-mix resolves to).
    const parse = (c) => {
      const m = c.match(/[\d.]+/g).map(Number);
      const k = c.startsWith("color(") ? 255 : 1;
      return { r: m[0] * k, g: m[1] * k, b: m[2] * k, a: m.length > 3 ? m[3] : 1 };
    };
    const over = (t, b) => ({ r: t.r * t.a + b.r * (1 - t.a), g: t.g * t.a + b.g * (1 - t.a), b: t.b * t.a + b.b * (1 - t.a), a: 1 });
    const lum = ({ r, g, b }) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (x, y) => (Math.max(lum(x), lum(y)) + 0.05) / (Math.min(lum(x), lum(y)) + 0.05);
    let page = parse(getComputedStyle(document.body).backgroundColor);
    if (page.a === 0) page = parse(getComputedStyle(document.documentElement).backgroundColor);
    const bar = over(parse(getComputedStyle(document.querySelector(".brush-bar")).backgroundColor), page);
    const group = document.querySelector(".brush-group");
    const track = over(parse(getComputedStyle(group).backgroundColor), bar);
    const thumb = over(parse(getComputedStyle(group, "::before").backgroundColor), track);
    const out = [];
    for (const id of ["p1Label", "p2Label"]) {
      const label = document.getElementById(id);
      const selected = label.closest("[role=radio]").getAttribute("aria-checked") === "true";
      const surface = selected ? thumb : track;
      const contrast = ratio(over(parse(getComputedStyle(label).color), surface), surface);
      if (contrast < 4.5) out.push(`#${id} (${selected ? "on thumb" : "on track"}) ${contrast.toFixed(2)}:1`);
    }
    return out;
  });
}

/** Runs axe on the whole page; returns flat findings. */
async function axe(page, rules) {
  const builder = new AxeBuilder({ page });
  if (rules) builder.withRules(rules);
  else builder.options({ runOnly: { type: "tag", values: TAGS }, rules: EXPERIMENTAL_ON });
  const results = await builder.analyze();
  await dropOwnerMarkFalsePositive(page, results);
  return results.violations.map((v) => ({
    rule: v.id,
    impact: v.impact,
    nodes: v.nodes.map((n) => `${n.target.join(" ")} :: ${n.failureSummary.replace(/\s+/g, " ").slice(0, 220)}`),
  }));
}

/** Controls whose tappable area is smaller than allowed, measured at 320px. A control inside a <label> (the switches) is tapped through its whole row, so the label is measured. Only controls a finger can actually reach count: visible, enabled, not covered (elementFromPoint), and in the top-most open dialog if any. */
async function smallTargets(page) {
  await page.setViewportSize(SMALL);
  await settle(page);
  const found = await page.evaluate(
    ({ min, cellMin }) => {
      const out = [];
      const sel = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="radio"], [role="switch"], [tabindex]:not([tabindex="-1"])';
      for (const el of document.querySelectorAll(sel)) {
        if (el.matches("dialog")) continue;
        if (el.disabled || el.closest("[hidden], [inert]")) continue;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (!el.getClientRects().length) continue;
        const target = el.closest("label") || el;
        target.scrollIntoView({ block: "center", inline: "center" });
        const r = target.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit || !(target.contains(hit) || hit.contains(target))) continue;
        const isCell = el.classList.contains("day-cell");
        const need = isCell ? cellMin : { width: min, height: min };
        if (r.width + 0.5 < need.width || r.height + 0.5 < need.height) {
          const name = el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}${el.dataset.date ? `[${el.dataset.date}]` : el.value ? `[value=${el.value}]` : ""}`;
          out.push(`${name} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      window.scrollTo(0, 0);
      return out;
    },
    { min: MIN_TARGET, cellMin: DAY_CELL_MIN }
  );
  return [...new Set(found)];
}

// Two frames for layout to settle; bounded, in case frames are throttled
// on a loaded machine.
async function settle(page) {
  await page.evaluate(() => new Promise((r) => {
    requestAnimationFrame(() => requestAnimationFrame(r));
    setTimeout(r, 250);
  }));
}

// Layout-dependent rules re-checked on the small phone: what scrolls there
// and how big targets end up. Everything else is width-independent and
// already covered by the full pass on the reference phone.
const SMALL_PHONE_RULES = ["scrollable-region-focusable", "target-size", "nested-interactive", "region"];

/** A collector: check(page, screen) adds this screen's findings. */
function collector() {
  const findings = [];
  const check = async (page, screen, { targets = true } = {}) => {
    await settle(page);
    const seen = new Set();
    const add = (size, v) => {
      const key = `${v.rule} ${v.nodes.join("|")}`;
      if (seen.has(key)) return; // seen on both phones: once
      seen.add(key);
      findings.push({ screen, size, ...v });
    };
    for (const v of await axe(page)) add("390", v);
    if (targets) {
      const small = await smallTargets(page);
      if (small.length) add("320", { rule: "target-size-44", impact: "serious", nodes: small });
      for (const v of await axe(page, SMALL_PHONE_RULES)) add("320", v);
      await page.setViewportSize(REGULAR);
      await settle(page);
    }
  };
  return { findings, check };
}

function report(findings, label) {
  if (findings.length) console.log(`A11Y-FINDINGS ${label} ${JSON.stringify(findings)}`);
  expect(findings, `accessibility findings: ${label}`).toEqual([]);
}

async function openSettings(page) {
  await page.click("#settingsBtn");
  await page.waitForSelector("#settingsDialog[open]");
  await settle(page);
}

for (const lang of LANGUAGES) {
  for (const scheme of SCHEMES) {
    test(`axe + target size, local device: ${lang} ${scheme}`, { tag: "@matrix" }, async ({ browser }) => {
      test.setTimeout(120000);
      const { findings, check } = collector();

      const { context, page } = await newDevice(browser, { lang, scheme });

      await test.step("main screen", async () => {
        await check(page, "main");
        const low = await segmentLabelContrast(page);
        if (low.length) findings.push({ screen: "main", size: "390", rule: "segment-label-contrast", impact: "serious", nodes: low });
      });

      await test.step("main screen in select mode", async () => {
        await page.click("#paintModeBtn");
        await check(page, "main/select-mode");
        await page.click("#paintModeBtn");
      });

      await test.step("settings sheet (offline parent)", async () => {
        await openSettings(page);
        await check(page, "settings/offline");
      });

      await test.step("language picker", async () => {
        await page.click("#languageBtn");
        await page.waitForSelector("#languageDialog[open]");
        await check(page, "language-picker");
        await page.keyboard.press("Escape");
      });

      await test.step("privacy sheet", async () => {
        await page.click("#privacyBtn");
        await page.waitForSelector("#privacyDialog[open]");
        await check(page, "privacy");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(page.locator("dialog[open]")).toHaveCount(0);
      });

      await test.step("connect sheet (empty, then with the inline error)", async () => {
        await openSettings(page);
        await page.click("#connectLinkBtn");
        await page.waitForSelector("#connectDialog[open]");
        await check(page, "connect-sheet");
        await page.fill("#connectInput", "https://example.org/#foo=bar");
        await page.click("#connectSubmitBtn");
        await expect(page.locator("#connectError")).not.toBeEmpty();
        await check(page, "connect-sheet/error", { targets: false });
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(page.locator("dialog[open]")).toHaveCount(0);
      });

      await test.step("connect tip (installed app, not connected)", async () => {
        await page.evaluate(() => {
          Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
          updateSyncUi();
        });
        await expect(page.locator("#connectHint")).toBeVisible();
        await check(page, "main/connect-tip");
      });

      await test.step("note sheet (parent, with note)", async () => {
        await page.locator(`.day-cell[data-date="${NOTE_DATE}"]`).focus();
        await page.keyboard.press(" ");
        await page.waitForSelector("#noteDialog[open]");
        await check(page, "note/parent");
        await page.keyboard.press("Escape");
      });

      await test.step("share action sheet", async () => {
        await page.click("#shareBtn");
        await page.waitForSelector("#shareDialog[open]");
        await check(page, "share-action-sheet");
        await page.keyboard.press("Escape");
      });

      await test.step("confirm alert", async () => {
        await page.evaluate(() => {
          askConfirm({ title: t("dialog.noteDelete.title"), text: t("dialog.noteDelete.text"), accept: t("dialog.noteDelete.accept"), danger: true });
        });
        await page.waitForSelector("#confirmDialog[open]");
        await check(page, "confirm-alert");
        await page.keyboard.press("Escape");
      });

      await test.step("confirm action sheet", async () => {
        await page.evaluate(() => {
          askConfirm({ title: t("dialog.noteDelete.title"), text: t("dialog.noteDelete.text"), accept: t("dialog.noteDelete.accept"), danger: true, kind: "sheet" });
        });
        await page.waitForSelector("#confirmDialog[open]");
        await check(page, "confirm-action-sheet");
        await page.keyboard.press("Escape");
      });

      await test.step("conflict alert", async () => {
        await page.evaluate(() => {
          resolveSyncConflicts([
            { key: "d:2026-08-14", mine: { o: "p1" }, theirs: { o: "both", n: "Arzt" } },
            { key: "settings", mine: {}, theirs: {} },
          ]);
        });
        await page.waitForSelector("#conflictDialog[open]");
        await check(page, "conflict-alert");
        await page.keyboard.press("Escape");
      });

      await test.step("info alert", async () => {
        await page.evaluate(() => {
          askInfo({ title: t("settings.title"), text: t("privacy.links"), detail: "https://example.org/#k=abc" });
        });
        await page.waitForSelector("#infoDialog[open]");
        await check(page, "info-alert");
        await page.keyboard.press("Escape");
      });

      await test.step("prefers-contrast: more and the accessibility aids", async () => {
        await page.emulateMedia({ contrast: "more" });
        await check(page, "main/contrast-more", { targets: false });
        await openSettings(page);
        await check(page, "settings/contrast-more", { targets: false });
        await page.keyboard.press("Escape");
        await page.emulateMedia({ contrast: "no-preference" });
        await openSettings(page);
        await page.locator("#a11yAidsInput").check();
        await check(page, "settings/a11y-aids", { targets: false });
        await page.keyboard.press("Escape");
        await check(page, "main/a11y-aids", { targets: false });
      });

      await context.close();
      report(findings, `${lang} ${scheme} local`);
    });

    test(`axe + target size, shared calendar (parent and kid): ${lang} ${scheme}`, { tag: "@matrix" }, async ({ browser }) => {
      test.setTimeout(120000);
      const { findings, check } = collector();
      const { context, page } = await newDevice(browser, { lang, scheme });

      let kidsLink;
      await test.step("settings sheet (online parent)", async () => {
        await openSettings(page);
        await page.click("#syncCreateBtn");
        await expect(page.locator("#syncParentActions")).toBeVisible();
        await page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt());
        await check(page, "settings/online-parent");
        kidsLink = await page.evaluate(() => KKSync.buildLink(location.origin + "/index.html", { key: syncEngine.readKey() }));
        await page.keyboard.press("Escape");
      });

      const kid = await newDevice(browser, { lang, scheme, url: kidsLink, seed: false });
      await kid.page.waitForFunction(() => syncEngine.role() === "read" && syncEngine.lastSyncAt());
      await kid.page.waitForSelector(`.day-cell[data-date="${NOTE_DATE}"][data-has-note="1"]`);

      await test.step("kid: main screen (read-only)", () => check(kid.page, "kid/main"));

      await test.step("kid: note sheet (read-only)", async () => {
        await kid.page.locator(`.day-cell[data-date="${NOTE_DATE}"]`).click();
        await kid.page.waitForSelector("#noteDialog[open]");
        await check(kid.page, "kid/note");
        await kid.page.keyboard.press("Escape");
      });

      await test.step("kid: settings sheet", async () => {
        await openSettings(kid.page);
        await check(kid.page, "kid/settings");
        await kid.page.keyboard.press("Escape");
      });

      await kid.context.close();
      await context.close();
      report(findings, `${lang} ${scheme} shared`);
    });
  }
}

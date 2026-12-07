// The app's code is split over several classic scripts (app-*.js) that share
// one global scope; index.html loads them in a fixed order and app-init.js,
// which calls init(), comes last. These checks keep that split consistent:
// every file is loaded, precached for offline use and documented, no file
// grows into a new monolith, and no top-level name is declared twice (a
// duplicate let/const across classic scripts is a SyntaxError at load time).
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT, appFiles } = require("./support/app-source");

const INIT_FILE = "app-init.js";
const MAX_LINES = 600;

const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

// Top-level declarations start at column 0 in this (prettier-formatted) code.
function topLevelNames(source) {
  const names = [];
  for (const line of source.split("\n")) {
    const m =
      /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/.exec(line) ||
      /^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

test("the app is split into several app-*.js files and app.js is gone", () => {
  expect(appFiles().length).toBeGreaterThan(1);
  expect(scripts).not.toContain("app.js");
  expect(fs.existsSync(path.join(ROOT, "app.js"))).toBe(false);
});

test("every script listed in index.html exists and is precached by sw.js", () => {
  const sw = read("sw.js");
  for (const src of scripts) {
    expect(fs.existsSync(path.join(ROOT, src)), `${src} exists`).toBe(true);
    expect(sw, `${src} in sw.js ASSETS`).toContain(`"./${src}"`);
  }
});

test("i18n.js, the locales and sync.js load before the app files; app-init.js loads last", () => {
  const files = appFiles();
  const firstApp = scripts.indexOf(files[0]);
  expect(scripts.indexOf("i18n.js")).toBeGreaterThanOrEqual(0);
  expect(scripts.indexOf("i18n.js")).toBeLessThan(firstApp);
  expect(scripts.indexOf("sync.js")).toBeGreaterThanOrEqual(0);
  expect(scripts.indexOf("sync.js")).toBeLessThan(firstApp);
  for (const src of scripts.filter((s) => s.startsWith("locales/"))) {
    expect(scripts.indexOf(src), `${src} before the app files`).toBeLessThan(firstApp);
  }
  // The app files are one contiguous block, closed by the init file.
  expect(scripts.slice(firstApp)).toEqual(files);
  expect(files[files.length - 1]).toBe(INIT_FILE);
});

test("each app file starts with a comment naming its responsibility", () => {
  for (const file of appFiles()) {
    const lines = read(file).split("\n");
    expect(lines[0], `${file} header`).toMatch(new RegExp(`^// ${file.replace(".", "\\.")}: \\S`));
    const header = lines.slice(0, lines.indexOf(""));
    expect(header.length, `${file} header is 2-3 lines`).toBeGreaterThanOrEqual(2);
    expect(header.length, `${file} header is 2-3 lines`).toBeLessThanOrEqual(3);
    for (const line of header) expect(line, `${file} header`).toMatch(/^\/\/ /);
  }
});

test(`no app file exceeds ${MAX_LINES} lines`, () => {
  for (const file of appFiles()) {
    const lines = read(file).split("\n").length;
    expect(lines, `${file} has ${lines} lines`).toBeLessThanOrEqual(MAX_LINES);
  }
});

test("no top-level identifier is declared twice across the app files", () => {
  const seen = new Map();
  const dups = [];
  for (const file of appFiles()) {
    for (const name of topLevelNames(read(file))) {
      if (seen.has(name)) dups.push(`${name} (${seen.get(name)} and ${file})`);
      else seen.set(name, file);
    }
  }
  expect(dups).toEqual([]);
  // Guards the parser above against silently matching nothing.
  expect(seen.has("init") && seen.has("state") && seen.has("render")).toBe(true);
});

test("init() is only called from the init file", () => {
  for (const file of appFiles()) {
    const calls = read(file).split("\n").filter((line) => /^init\(\);/.test(line)).length;
    expect(calls, file).toBe(file === INIT_FILE ? 1 : 0);
  }
});

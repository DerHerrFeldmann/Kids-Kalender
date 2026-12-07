// The app's own scripts (app-*.js) in the order index.html loads them, and
// their source as one string - for the Node-level checks that read the app
// code (i18n keys used, code patterns, extracting pure functions).
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");

function appFiles() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  return [...html.matchAll(/<script src="([^"]+)"><\/script>/g)]
    .map((m) => m[1])
    .filter((src) => /^app-[a-z-]+\.js$/.test(src));
}

function readAppSource() {
  return appFiles()
    .map((file) => fs.readFileSync(path.join(ROOT, file), "utf8"))
    .join("\n");
}

module.exports = { ROOT, appFiles, readAppSource };

// Runs the given app scripts (in index.html order) in a fresh vm context with
// just enough stubs for their top-level code, for Node-level tests of the pure
// logic in them (no browser). Top-level const/let (e.g. `state`) are not
// properties of the context; read them with `evaluate("state")`.
function loadAppScripts(files, globals = {}) {
  const vm = require("node:vm");
  const context = {
    console,
    window: {},
    navigator: {},
    document: {
      documentElement: { style: { setProperty() {} } },
      querySelector: () => null,
      getElementById: () => null,
    },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    KKSync: { createSyncEngine: () => ({}), DEFAULT_API_BASE: "" },
    I18n: { t: (key) => key },
    ...globals,
  };
  vm.createContext(context);
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), context, { filename: file });
  }
  return { context, evaluate: (code) => vm.runInContext(code, context) };
}

module.exports.loadAppScripts = loadAppScripts;

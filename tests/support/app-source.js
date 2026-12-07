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

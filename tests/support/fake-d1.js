// The real worker (server/src/index.js) on an in-process SQLite database, for
// Node-level tests that need thousands of requests (property/model tests):
// the e2e worker on :8787 (wrangler dev + local D1) costs milliseconds per
// request, this costs microseconds.
//
// D1 is SQLite, so the worker's SQL runs unchanged on node:sqlite. Mapping of
// the D1 API the worker uses:
//   prepare(sql).bind(...args)   numbered parameters ?1, ?2 ... bound by position
//   .first()                     first row or null
//   .run()                       { meta: { changes } }
//   .all()                       { results: rows }
//   batch([stmts])               one transaction (D1: "batches are atomic"),
//                                every statement's { results, meta } in order
// Migrations are applied from server/migrations like `wrangler d1 migrations
// apply`, with foreign keys on (D1 enforces them; the cascades rely on it).
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");

const SERVER = path.join(__dirname, "..", "..", "server");
const MIGRATIONS = fs
  .readdirSync(path.join(SERVER, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => fs.readFileSync(path.join(SERVER, "migrations", f), "utf8"));

// Rows as plain objects (node:sqlite gives null-prototype ones).
const plainRow = (row) => (row ? { ...row } : null);

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.db, this.sql, params);
  }
  execute() {
    const stmt = this.db.prepare(this.sql);
    if (stmt.columns().length > 0) {
      return { results: stmt.all(...this.params).map(plainRow), meta: { changes: 0 } };
    }
    const { changes } = stmt.run(...this.params);
    return { results: [], meta: { changes: Number(changes) } };
  }
  async first() {
    return this.execute().results[0] ?? null;
  }
  async run() {
    return this.execute();
  }
  async all() {
    return this.execute();
  }
}

function createFakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const sql of MIGRATIONS) db.exec(sql);
  return {
    prepare: (sql) => new Statement(db, sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map((s) => s.execute());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    close: () => db.close(),
  };
}

let workerPromise = null;
function loadWorker() {
  workerPromise ??= import(pathToFileURL(path.join(SERVER, "src", "index.js")).href).then((m) => m.default);
  return workerPromise;
}

/**
 * A fresh worker + database. `fetch(url, init)` has the signature of the
 * global fetch (what sync.js's fetchImpl expects) and calls the worker's own
 * handler in process; `db` is the fake D1.
 */
async function createInProcessServer() {
  const worker = await loadWorker();
  const db = createFakeD1();
  // No CF-Connecting-IP in process, so the creation throttle never counts.
  const env = { DB: db, CLIENT_ORIGINS: "" };
  return {
    db,
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  };
}

module.exports = { createInProcessServer };

// Where the test servers listen. One place for playwright.config.js,
// scripts/e2e-api.sh (same env variables) and every spec that talks to the
// local API worker directly, so the ports can be moved (e.g. two checkouts
// running side by side) without editing specs.
const STATIC_PORT = Number(process.env.STATIC_PORT || 8934);
const API_PORT = Number(process.env.API_PORT || 8787);

// The static server for the app (python3 tests/support/static-server.py).
const BASE_URL = `http://localhost:${STATIC_PORT}`;
// The real worker on a local D1 database (scripts/e2e-api.sh).
const API_BASE = `http://127.0.0.1:${API_PORT}`;

module.exports = { STATIC_PORT, API_PORT, BASE_URL, API_BASE };

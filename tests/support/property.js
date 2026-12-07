// Shared runner for the fast-check property specs (tests/properties/).
// Every run's seed goes into the test report as an annotation, so a failure
// seen once (locally or in CI) can be replayed exactly:
//   FC_SEED=1234 npx playwright test tests/properties/<file>
// fast-check also prints the shrunk counterexample and its `path`.
const { test } = require("@playwright/test");
const fc = require("fast-check");

function seedFor() {
  return process.env.FC_SEED ? Number(process.env.FC_SEED) : Date.now() ^ (Math.random() * 2 ** 31);
}

/**
 * Runs a sync or async property; returns fc.assert's result (await it for
 * async ones). FC_RUNS overrides every property's run count (e.g. a quick
 * local loop with FC_RUNS=20, or a long hunt with FC_RUNS=20000).
 */
function assertProperty(property, numRuns) {
  if (process.env.FC_RUNS) numRuns = Number(process.env.FC_RUNS);
  const seed = seedFor();
  test.info().annotations.push({ type: "fast-check seed", description: String(seed) });
  return fc.assert(property, { numRuns, seed });
}

module.exports = { assertProperty };

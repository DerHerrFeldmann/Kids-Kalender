// "Nothing happened" checks need the app's pending timer to have fired first.
// A fixed sleep on the test side races that timer on a loaded machine; a
// timer queued *in the page* with at least the app's delay is ordered after
// the app's (timers of equal or smaller delay that were set earlier run
// first), so when this resolves the app's callback has run - however slow
// the machine is. Pass the app's own constant (e.g. the 500 ms long-press).
// Specs that install page.clock use page.clock.runFor() instead.
async function afterPageTimers(page, ms) {
  await page.evaluate((delay) => new Promise((resolve) => setTimeout(resolve, delay)), ms);
}

// Waits for `count` rendered frames in the page: for checks that something
// did NOT move (scrolling, animations), which only the rendering pipeline -
// not a wall-clock sleep - can settle. Frames slow down with the machine,
// and so does what they render.
async function afterFrames(page, count) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        const step = () => (n-- <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    count
  );
}

// Records every fetch() the page starts, synchronously, so a "no request"
// check does not depend on when Playwright's request event arrives.
async function spyOnFetch(page) {
  await page.evaluate(() => {
    if (window.__kkFetched) return;
    window.__kkFetched = [];
    const original = window.fetch;
    window.fetch = (input, init) => {
      window.__kkFetched.push(typeof input === "string" ? input : input.url);
      return original(input, init);
    };
  });
}

async function fetchedUrls(page) {
  return page.evaluate(() => window.__kkFetched);
}

// Records the file name of every <a download> the page clicks (the app's
// download fallback), synchronously - Playwright's "download" event arrives
// later, so it cannot prove that no download started.
async function spyOnDownloads(page) {
  await page.evaluate(() => {
    if (window.__kkDownloads) return;
    window.__kkDownloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.hasAttribute("download")) window.__kkDownloads.push(this.download);
      return click.call(this);
    };
  });
}

async function startedDownloads(page) {
  return page.evaluate(() => window.__kkDownloads);
}

// Replaces the Web Share API with one that counts its calls and settles as
// given ("resolve" or a DOMException name to reject with).
async function stubShare(page, outcome) {
  await page.evaluate((result) => {
    window.__kkShareCalls = 0;
    navigator.canShare = () => true;
    navigator.share = async () => {
      window.__kkShareCalls++;
      if (result !== "resolve") throw new DOMException(result, result);
    };
  }, outcome);
}

async function shareCalls(page) {
  return page.evaluate(() => window.__kkShareCalls);
}

module.exports = { afterPageTimers, afterFrames, spyOnFetch, fetchedUrls, spyOnDownloads, startedDownloads, stubShare, shareCalls };

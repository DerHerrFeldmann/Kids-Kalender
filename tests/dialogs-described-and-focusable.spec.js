// Dialogs that code focuses programmatically need tabindex="-1", and each
// should expose its explanation text via aria-describedby.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

for (const id of ["shareDialog", "importDialog", "conflictDialog", "confirmDialog", "infoDialog"]) {
  test(`#${id} has aria-describedby pointing at existing text`, async ({ page }) => {
    await page.goto("/index.html");
    const ok = await page.evaluate((id) => {
      const d = document.getElementById(id);
      const ref = d.getAttribute("aria-describedby");
      return !!ref && !!d.querySelector(`#${ref}`);
    }, id);
    expect(ok).toBe(true);
  });
}

for (const id of ["shareDialog", "importDialog", "conflictDialog", "confirmDialog", "infoDialog", "noteDialog"]) {
  test(`#${id} is programmatically focusable`, async ({ page }) => {
    await page.goto("/index.html");
    await expect(page.locator(`#${id}`)).toHaveAttribute("tabindex", "-1");
  });
}

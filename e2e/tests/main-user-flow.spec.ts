import { expect, test } from "@playwright/test";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required E2E environment variable: ${name}`);
  }
  return value;
}

const email = requireEnv("E2E_USER_EMAIL");
const password = requireEnv("E2E_USER_PASSWORD");
const appUrl = requireEnv("E2E_APP_URL");

test("main user flow: login, upload DXF, rooms, placement, plan, export DXF", async ({ page }) => {
  await page.goto(appUrl);
  await page.getByLabel("Електронна пошта").fill(email);
  await page.locator("#login-password").fill(password);
  await page.getByRole("button", { name: "Увійти" }).click();
  await expect(page).toHaveURL(/\/upload(?:\?|$)/, { timeout: 60_000 });

  const fixturePath = resolve(
    process.cwd(),
    "apps/api/tests/fixtures/test_drawing_dxf3/01_height_drop_and_exits_marked.dxf"
  );
  await page.locator('input[type="file"]').setInputFiles(fixturePath);
  await page.getByRole("button", { name: "Завантажити креслення" }).click();
  await expect(page).toHaveURL(/\/drawings\/[^/]+$/, { timeout: 90_000 });

  const processButton = page.getByRole("button", { name: /^Обробити$/ });
  if (await processButton.isVisible().catch(() => false)) {
    await processButton.click();
  }

  await expect(page.getByText(/101/).first()).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/102/).first()).toBeVisible();
  await expect(page.getByText(/103/).first()).toBeVisible();

  const placeButton = page.getByRole("button", { name: /^Розмістити$/ });
  await expect(placeButton).toBeEnabled({ timeout: 60_000 });
  await placeButton.click();

  const exportButton = page.getByRole("button", { name: "Завантажити DXF результату" });
  await expect(exportButton).toBeEnabled({ timeout: 120_000 });

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 60_000 }),
    exportButton.click(),
  ]);

  const outFile = resolve(process.cwd(), "test-results", download.suggestedFilename() || "result.dxf");
  await download.saveAs(outFile);

  const info = await stat(outFile);
  expect(info.size).toBeGreaterThan(0);

  const content = await readFile(outFile, "utf8");
  expect(content).toMatch(/\bSECTION\b/);
  expect(content).toMatch(/\bENTITIES\b/);
  expect(content).toMatch(/\bEOF\b/);
});

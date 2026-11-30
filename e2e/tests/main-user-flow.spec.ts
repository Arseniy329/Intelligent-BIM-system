import { expect, Page, test } from "@playwright/test";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

const email = process.env.E2E_USER_EMAIL;
const password = process.env.E2E_USER_PASSWORD;
const appUrl = process.env.E2E_APP_URL;

async function ensureSectionOpen(page: Page, headingPattern: RegExp) {
  const heading = page.getByText(headingPattern).first();
  await expect(heading).toBeVisible({ timeout: 60_000 });

  const container = heading.locator("xpath=ancestor::*[self::details or @aria-expanded or .//button or .//input][1]");
  const isDetails = await container.evaluate((el) => el.tagName.toLowerCase() === "details").catch(() => false);
  if (isDetails) {
    const isOpen = await container.evaluate((el) => (el as HTMLDetailsElement).open);
    if (!isOpen) {
      await heading.click();
    }
    return;
  }

  const toggle = container.locator("button, [role='button']").first();
  if (await toggle.count()) {
    const expanded = await toggle.getAttribute("aria-expanded");
    if (expanded === "false") {
      await toggle.click();
      return;
    }
  }

  await heading.click().catch(() => {});
}

test("main user flow: login, upload DXF, rooms, placement, plan, export DXF", async ({ page }) => {
  test.skip(
    !email || !password || !appUrl,
    "Set E2E_USER_EMAIL, E2E_USER_PASSWORD, and E2E_APP_URL to run E2E against target environment."
  );

  await page.goto(appUrl!);
  await page.getByLabel("Електронна пошта").fill(email!);
  await page.locator("#login-password").fill(password!);
  await page.getByRole("button", { name: "Увійти" }).click();
  await expect(page).toHaveURL(/\/upload(?:\?|$)/, { timeout: 60_000 });

  const fixturePath = resolve(
    process.cwd(),
    "apps/api/tests/fixtures/test_drawing_dxf3/01_height_drop_and_exits_marked.dxf"
  );
  await page.locator('input[type="file"]').setInputFiles(fixturePath);
  await page.getByRole("button", { name: "Завантажити креслення" }).click();
  await expect(page).toHaveURL(/\/drawings\/[^/]+$/, { timeout: 90_000 });

  await ensureSectionOpen(page, /Дії з кресленням/i);

  const processButton = page.getByRole("button", { name: /^Обробити$/ });
  const roomsHeading = page.getByText(/Приміщень:/);
  const alreadyProcessed = await roomsHeading.isVisible().catch(() => false);

  if (!alreadyProcessed) {
    await expect(processButton).toBeVisible({ timeout: 60_000 });
    await expect(processButton).toBeEnabled({ timeout: 60_000 });
    await processButton.click();
  }

  await ensureSectionOpen(page, /Результат обробки/i);
  await expect(roomsHeading).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/101/).first()).toBeVisible();
  await expect(page.getByText(/102/).first()).toBeVisible();
  await expect(page.getByText(/103/).first()).toBeVisible();

  await ensureSectionOpen(page, /Дії з кресленням/i);
  const placeButton = page.getByRole("button", { name: /^Розмістити$/ });
  await expect(placeButton).toBeVisible({ timeout: 60_000 });
  await expect(placeButton).toBeEnabled({ timeout: 60_000 });
  await placeButton.click();

  await ensureSectionOpen(page, /Результат обробки/i);
  await expect(page.getByText(/Сповіщувачів:/)).toBeVisible({ timeout: 120_000 });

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
});

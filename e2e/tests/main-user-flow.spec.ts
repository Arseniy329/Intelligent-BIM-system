import { expect, Locator, Page, test } from "@playwright/test";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

const email = process.env.E2E_USER_EMAIL;
const password = process.env.E2E_USER_PASSWORD;
const appUrl = process.env.E2E_APP_URL;

const ACTIONS_LABEL = "Дії з кресленням";
const RESULT_LABEL = "Результат обробки";

async function openDetailsSection(
  page: Page,
  ariaLabel: string,
  expectedInside?: Locator,
  timeout = 60_000
): Promise<Locator> {
  const details = page.locator(`details[aria-label="${ariaLabel}"]`);
  const summary =
    ariaLabel === ACTIONS_LABEL
      ? page.locator(`summary[aria-label="${ACTIONS_LABEL}"]`)
      : details.locator("> summary");

  await expect(details).toBeAttached({ timeout });
  await expect(summary).toBeVisible({ timeout });

  // Клікаємо лише якщо секція закрита
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) {
    await summary.click();
  }

  // Доводимо, що саме цей контейнер відкрився, а не просто дочекались таймауту
  await expect
    .poll(async () => details.evaluate((el) => (el as HTMLDetailsElement).open), { timeout })
    .toBe(true);

  if (expectedInside) {
    await expect(expectedInside).toBeVisible({ timeout });
  }

  return details;
}

function extractNumber(text: string): number {
  const match = text.match(/\d+/);
  return match ? Number(match[0]) : 0;
}

test("main user flow: login, upload DXF, rooms, placement, plan, export DXF", async ({ page }) => {
  // Загальний таймаут тесту має бути більшим за суму внутрішніх очікувань
  test.setTimeout(8 * 60_000);

  // У CI відсутні змінні середовища = помилка, а не тихий пропуск
  if (process.env.CI && (!email || !password || !appUrl)) {
    throw new Error("E2E_USER_EMAIL, E2E_USER_PASSWORD and E2E_APP_URL must be set in CI");
  }
  test.skip(
    !email || !password || !appUrl,
    "Set E2E_USER_EMAIL, E2E_USER_PASSWORD, and E2E_APP_URL to run E2E against target environment."
  );

  // 1. Логін
  await page.goto(appUrl!);
  await page.getByLabel("Електронна пошта").fill(email!);
  await page.locator("#login-password").fill(password!);
  await page.getByRole("button", { name: "Увійти" }).click();
  await expect(page).toHaveURL(/\/upload(?:\?|$)/, { timeout: 60_000 });

  // 2. Завантаження DXF
  const fixturePath = resolve(
    process.cwd(),
    "apps/api/tests/fixtures/test_drawing_dxf3/01_height_drop_and_exits_marked.dxf"
  );
  await page.locator('input[type="file"]').setInputFiles(fixturePath);
  await page.getByRole("button", { name: "Завантажити креслення" }).click();
  await expect(page).toHaveURL(/\/drawings\/[^/]+$/, { timeout: 90_000 });

  // 3. Обробка креслення
  const processButton = page.getByRole("button", { name: /^Обробити$/ });
  await openDetailsSection(page, ACTIONS_LABEL, processButton);
  await expect(processButton).toBeEnabled({ timeout: 60_000 });
  await processButton.click();

  // 4. Перевірка приміщень
  const resultDetails = page.locator(`details[aria-label="${RESULT_LABEL}"]`);
  const roomsCounter = resultDetails.getByText(/Приміщень:/);
  await openDetailsSection(page, RESULT_LABEL, roomsCounter, 120_000);
  await expect(resultDetails.getByText("101", { exact: true })).toBeVisible();
  await expect(resultDetails.getByText("102", { exact: true })).toBeVisible();
  await expect(resultDetails.getByText("103", { exact: true })).toBeVisible();

  // 5. Розміщення сповіщувачів
  const placeButton = page.getByRole("button", { name: /^Розмістити$/ });
  await openDetailsSection(page, ACTIONS_LABEL, placeButton);
  await expect(placeButton).toBeEnabled({ timeout: 60_000 });
  await placeButton.click();

  const detectorsCounter = resultDetails.getByText(/Сповіщувачів:/);
  await openDetailsSection(page, RESULT_LABEL, detectorsCounter, 120_000);

  // Реально розміщено хоча б один сповіщувач
  await expect
    .poll(async () => extractNumber(await detectorsCounter.innerText()), { timeout: 120_000 })
    .toBeGreaterThan(0);

  // 6. Експорт DXF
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
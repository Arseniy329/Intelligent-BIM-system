import { expect, Locator, Page, test } from "@playwright/test";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

const email = process.env.E2E_USER_EMAIL;
const password = process.env.E2E_USER_PASSWORD;
const appUrl = process.env.E2E_APP_URL;

const ACTIONS_LABEL = "Дії з кресленням";
const RESULT_LABEL = "Результат обробки";
const ROOM_NAMES = ["Evacuation Corridor", "Hall-Atrium", "Office"];

// Читає число після конкретної мітки: "Приміщень: 3 · Сповіщувачів: 0" -> 0 для "Сповіщувачів"
export function parseCounter(text: string, label: string): number | null {
  const match = text.match(new RegExp(`${label}:\\s*(\\d+)`));
  return match ? Number(match[1]) : null;
}

// "3 приміщення · 2 не підтверджено · 0 з неповними даними" -> 2
export function parseUnconfirmed(text: string): number | null {
  const match = text.match(/(\d+)\s+не підтверджено/);
  return match ? Number(match[1]) : null;
}

// Рахує сутності INSERT (вставки блоків) у текстовому DXF
export function countInserts(dxfText: string): number {
  return (dxfText.match(/^\s*0\s*\r?\n\s*INSERT\s*$/gm) ?? []).length;
}

type Section = { details: Locator; summary: Locator };

function getSection(page: Page, ariaLabel: string): Section {
  if (ariaLabel === ACTIONS_LABEL) {
    // У розмітці aria-label стоїть лише на summary, details — його безпосередній батько
    const summary = page.locator(`summary[aria-label="${ACTIONS_LABEL}"]`);
    const details = summary.locator("xpath=..");
    return { details, summary };
  }
  // Для результату aria-label стоїть на самому details
  const details = page.locator(`details[aria-label="${ariaLabel}"]`);
  const summary = details.locator("> summary");
  return { details, summary };
}

async function openDetailsSection(
  page: Page,
  ariaLabel: string,
  expectedInside?: Locator,
  timeout = 60_000
): Promise<Locator> {
  const { details, summary } = getSection(page, ariaLabel);

  await expect(summary).toBeVisible({ timeout });
  await expect(details).toBeAttached({ timeout });

  // Клікаємо лише якщо секція закрита
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) {
    await summary.click();
  }

  // Доводимо, що саме цей контейнер відкрився
  await expect
    .poll(async () => details.evaluate((el) => (el as HTMLDetailsElement).open), { timeout })
    .toBe(true);

  if (expectedInside) {
    await expect(expectedInside).toBeVisible({ timeout });
  }

  return details;
}

// Закриває секцію звичайним кліком по summary і перевіряє, що open більше немає
async function closeDetailsSection(page: Page, ariaLabel: string, timeout = 15_000): Promise<void> {
  const { details, summary } = getSection(page, ariaLabel);

  await expect(summary).toBeVisible({ timeout });
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (isOpen) {
    await summary.click({ timeout });
  }

  await expect
    .poll(async () => details.evaluate((el) => (el as HTMLDetailsElement).open), { timeout })
    .toBe(false);
}

// Вкладка сторінки креслення (План, Приміщення, ...): може бути tab, button або link
function pageTab(page: Page, name: string): Locator {
  return page
    .getByRole("tab", { name, exact: true })
    .or(page.getByRole("button", { name, exact: true }))
    .or(page.getByRole("link", { name, exact: true }));
}

// Відкриває вкладку "Приміщення" і підтверджує кожне приміщення
async function confirmAllRooms(page: Page) {
  // Відкрите меню "Дії з кресленням" перекриває таблицю приміщень
  await closeDetailsSection(page, ACTIONS_LABEL);

  await pageTab(page, "Приміщення").click();

  const summaryLine = page.getByText(/\d+\s+не підтверджено/);
  await expect(summaryLine).toBeVisible({ timeout: 60_000 });

  // Діагностика: стан вкладки до підтвердження (потрапляє в артефакти при падінні)
  await test.info().attach("rooms-before-confirm.png", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  console.log("ROOMS PANEL TEXT:\n" + (await page.locator("body").innerText()));

  for (const name of ROOM_NAMES) {
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toBeVisible({ timeout: 30_000 });
    const confirmButton = row.getByRole("button", { name: /Підтвердити/ });
    if ((await confirmButton.count()) > 0) {
      // Обмежений час на клік: повторне перекриття не з'їдає весь бюджет тесту
      await confirmButton.click({ timeout: 15_000 });
    }
  }

  // Доказ: застосунок сам показує, що непідтверджених приміщень не залишилось
  await expect
    .poll(async () => parseUnconfirmed(await summaryLine.innerText()), { timeout: 60_000 })
    .toBe(0);
}

// Перевірка парсера лічильників: не потребує застосунку і не пропускається в CI
test("counter parser distinguishes zero and non-zero detectors", () => {
  expect(parseCounter("Приміщень: 3 · Сповіщувачів: 0", "Сповіщувачів")).toBe(0);
  expect(parseCounter("Приміщень: 3 · Сповіщувачів: 1", "Сповіщувачів")).toBe(1);
  expect(parseCounter("Приміщень: 3 · Сповіщувачів: 0", "Приміщень")).toBe(3);
  expect(parseCounter("немає лічильників", "Сповіщувачів")).toBeNull();
});

// Перевірка підрахунку непідтверджених приміщень
test("unconfirmed counter reads the number before the label", () => {
  expect(parseUnconfirmed("3 приміщення · 0 не підтверджено · 0 з неповними даними")).toBe(0);
  expect(parseUnconfirmed("3 приміщення · 2 не підтверджено · 0 з неповними даними")).toBe(2);
  expect(parseUnconfirmed("немає лічильників")).toBeNull();
});

// Перевірка підрахунку вставок у DXF
test("insert counter counts INSERT entities", () => {
  const dxf = "0\nSECTION\n2\nENTITIES\n0\nINSERT\n8\n0\n0\nINSERT\n8\n0\n0\nENDSEC\n0\nEOF\n";
  expect(countInserts(dxf)).toBe(2);
  expect(countInserts("0\nSECTION\n0\nEOF\n")).toBe(0);
});

test("main user flow: login, upload DXF, rooms, placement, plan, export DXF", async ({ page }) => {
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
  // Один рядок з обома лічильниками: "Приміщень: N · Сповіщувачів: M"
  const countersLine = resultDetails.getByText(/Приміщень:/);
  await openDetailsSection(page, RESULT_LABEL, countersLine, 120_000);

  await expect
    .poll(async () => parseCounter(await countersLine.innerText(), "Приміщень"), { timeout: 120_000 })
    .toBeGreaterThanOrEqual(3);

  // Назви приміщень з відповіді обробки для цього DXF
  for (const name of ROOM_NAMES) {
    await expect(resultDetails.getByText(name, { exact: true })).toBeVisible();
  }

  // Зберігаємо фактичний вміст секції результату
  const resultSectionText = await resultDetails.innerText();
  console.log("RESULT SECTION TEXT:\n" + resultSectionText);
  await test.info().attach("result-section.txt", {
    body: resultSectionText,
    contentType: "text/plain",
  });

  // 5. Підтвердження приміщень (без цього "Розмістити" заблоковано)
  await confirmAllRooms(page);
  await pageTab(page, "План").click();

  // 6. Розміщення сповіщувачів
  const placeButton = page.getByRole("button", { name: /^Розмістити$/ });
  await openDetailsSection(page, ACTIONS_LABEL, placeButton);
  await expect(placeButton).toBeEnabled({ timeout: 60_000 });
  await placeButton.click();

  await openDetailsSection(page, RESULT_LABEL, countersLine, 120_000);

  // Читаємо саме число після "Сповіщувачів:", а не перше число в рядку
  await expect
    .poll(async () => parseCounter(await countersLine.innerText(), "Сповіщувачів"), {
      timeout: 120_000,
    })
    .toBeGreaterThan(0);

  // 7. Експорт DXF (кнопка лежить у меню "Дії з кресленням")
  const exportButton = page.getByRole("button", { name: "Завантажити DXF результату" });
  await openDetailsSection(page, ACTIONS_LABEL, exportButton);
  await expect(exportButton).toBeEnabled({ timeout: 120_000 });

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 60_000 }),
    exportButton.click(),
  ]);

  const outFile = resolve(process.cwd(), "test-results", download.suggestedFilename() || "result.dxf");
  await download.saveAs(outFile);

  const info = await stat(outFile);
  expect(info.size).toBeGreaterThan(0);

  // Скачаний файл — справжній DXF із результатом розміщення
  const resultText = await readFile(outFile, "utf8");
  const originalText = await readFile(fixturePath, "utf8");
  expect(resultText).toContain("EOF");
  expect(countInserts(resultText)).toBeGreaterThan(countInserts(originalText));
});
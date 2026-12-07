import { expect, test } from "@playwright/test";

const harnessBaseUrl = process.env.E2E_HARNESS_URL ?? "http://127.0.0.1:3000";

test.describe("2D floor plan violation marker real-click accessibility", () => {
  test.skip(
    Boolean(process.env.E2E_APP_URL && !process.env.E2E_HARNESS_URL),
    "Dev violation-markers harness is only served in development (set E2E_HARNESS_URL to target a dev server).",
  );

  test("clicks near-edge badges and merged co-located room+device badges without force", async ({ page }) => {
    await page.goto(`${harnessBaseUrl}/drawing-preview?harness=violation-markers`);

    const stage = page.getByTestId("harness-stage");
    await expect(stage).toBeVisible();

    const selectedFinding = page.getByTestId("selected-finding");
    const selectedDevice = page.getByTestId("selected-device");

    // Wait for FindingsOverlay container measurement to flip near-edge badges and cull off-viewport badges.
    const rightEdgeBadge = page.locator('[data-finding-marker="f-right-edge"]');
    const rightEdgeGroup = rightEdgeBadge.locator("xpath=ancestor::*[@data-finding-group]");
    await expect(rightEdgeGroup).toHaveAttribute("data-placement", "top-left");

    const topRightBadge = page.locator('[data-finding-marker="f-top-right"]');
    const topRightGroup = topRightBadge.locator("xpath=ancestor::*[@data-finding-group]");
    await expect(topRightGroup).toHaveAttribute("data-placement", "bottom-left");

    // Off-viewport devices (including one at the exact same Y as dev-right-edge) must NOT get clamped onto the frame.
    await expect(page.locator('[data-finding-marker="f-offscreen-right"]')).toHaveCount(0);
    await expect(page.locator('[data-finding-marker="f-offscreen-bottom"]')).toHaveCount(0);
    await expect(page.locator('[data-device-id="dev-offscreen-right"]')).toHaveCount(0);
    await expect(page.locator('[data-device-id="dev-offscreen-bottom"]')).toHaveCount(0);

    // Verify all near-edge badges render strictly inside the clipped stage bounding box.
    const stageBox = await stage.boundingBox();
    expect(stageBox).not.toBeNull();
    for (const markerId of ["f-right-edge", "f-top-right", "f-merged-room", "f-merged-device", "f-sounder"]) {
      const box = await page.locator(`[data-finding-marker="${markerId}"]`).boundingBox();
      expect(box, `Expected bounding box for ${markerId}`).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(stageBox!.x);
      expect(box!.y).toBeGreaterThanOrEqual(stageBox!.y);
      expect(box!.x + box!.width).toBeLessThanOrEqual(stageBox!.x + stageBox!.width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(stageBox!.y + stageBox!.height);
    }

    // 1. Device 5px from right edge: real pointer click (no force) succeeds and opens its violation.
    await rightEdgeBadge.click();
    await expect(selectedFinding).toContainText("f-right-edge");
    await expect(selectedFinding).toContainText("Порушення біля правого краю");

    // Top-right corner device: real pointer click (no force) succeeds and opens its violation.
    await topRightBadge.click();
    await expect(selectedFinding).toContainText("f-top-right");
    await expect(selectedFinding).toContainText("Порушення у верхньому правому куті");

    // 2. Two violations from different initial points (room center vs nearby device) snapped to the same device:
    // they must merge into ONE group with non-overlapping buttons, and each real click opens its own violation.
    const mergedRoomBadge = page.locator('[data-finding-marker="f-merged-room"]');
    const mergedDeviceBadge = page.locator('[data-finding-marker="f-merged-device"]');
    const mergedGroup = mergedRoomBadge.locator("xpath=ancestor::*[@data-finding-group]");
    await expect(mergedGroup.locator("[data-finding-marker]")).toHaveCount(2);

    const roomBadgeBox = await mergedRoomBadge.boundingBox();
    const deviceBadgeBox = await mergedDeviceBadge.boundingBox();
    expect(roomBadgeBox).not.toBeNull();
    expect(deviceBadgeBox).not.toBeNull();
    const separatedHorizontally =
      roomBadgeBox!.x + roomBadgeBox!.width <= deviceBadgeBox!.x + 0.5 ||
      deviceBadgeBox!.x + deviceBadgeBox!.width <= roomBadgeBox!.x + 0.5;
    expect(separatedHorizontally).toBe(true);

    await mergedRoomBadge.click();
    await expect(selectedFinding).toContainText("f-merged-room");
    await expect(selectedFinding).toContainText("Кімнатне порушення поруч із приладом");

    await mergedDeviceBadge.click();
    await expect(selectedFinding).toContainText("f-merged-device");
    await expect(selectedFinding).toContainText("Приладове порушення на тому самому приладі");

    // 3. Real click & hover on the underlying device icon and on the sounder + its violation badge (no force).
    const mergedDeviceButton = page.locator('[data-device-id="dev-merged"]');
    await mergedDeviceButton.hover();
    await expect(page.getByRole("tooltip")).toContainText("Димовий сповіщувач");
    await mergedDeviceButton.click();
    await expect(selectedDevice).toContainText("dev-merged");

    await page.locator('[data-finding-marker="f-sounder"]').click();
    await expect(selectedFinding).toContainText("f-sounder");
    await page.locator('[data-device-id="dev-sounder"]').click();
    await expect(selectedDevice).toContainText("dev-sounder");
  });
});

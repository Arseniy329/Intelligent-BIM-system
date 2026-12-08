// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DeviceRuleDetails } from "@/components/drawing/device-rule-details";
import { getRoomTypeName } from "@/lib/rooms/room-types-api";
import { DEMO_RESULT } from "@/lib/drawing/demo-drawing";
import type { Rule } from "@/lib/api/rules";

afterEach(cleanup);
const linked = { ...DEMO_RESULT.devices[0], ruleId: "uuid-1" };
const rule: Rule = { id: "uuid-1", rule: "Fixture", value: "5", room_type: "office, kitchen", document: "", clause: "", status: "needs_review" };

it("displays the linked record's scope, independently of current room type or textual code", () => {
  render(<DeviceRuleDetails device={linked} rules={[{ ...rule, id: "other", ruleId: linked.ruleId, room_type: "hall" }, rule]} />);
  expect(screen.getByText("Офіс, кабінет · Кухня")).toBeVisible();
  expect(screen.queryByText("Зала, хол, кафе")).toBeNull();
  expect(screen.getByText(/Ідентифікатор запису/)).toHaveTextContent(linked.ruleId);
  expect(screen.queryByText("Код правила")).toBeNull();
  expect(screen.getByText(/Треба перевірити/)).toBeVisible();
  expect(screen.getAllByText("Не підтверджено")).toHaveLength(2);
});

it("distinguishes a catalog-wide rule, missing scope, missing record, loading and failure", () => {
  const view = render(<DeviceRuleDetails device={linked} rules={[{ ...rule, room_type: null, ruleId: "TEST" }]} />);
  expect(screen.getByText("Усі типи приміщень")).toBeVisible();
  expect(screen.getByText("TEST")).toBeVisible();
  view.rerender(<DeviceRuleDetails device={linked} rules={[{ ...rule, room_type: undefined }]} />);
  expect(screen.getByText("Типи приміщень правила").nextElementSibling).toHaveTextContent("Не надано");
  view.rerender(<DeviceRuleDetails device={linked} loading />);
  expect(screen.getByRole("status")).toHaveTextContent("Завантаження");
  view.rerender(<DeviceRuleDetails device={linked} error />);
  expect(screen.getByRole("alert")).toHaveTextContent("Не вдалося");
  view.rerender(<DeviceRuleDetails device={linked} />);
  expect(screen.getByText(/запис правила не знайдено/)).toBeVisible();
  view.rerender(<DeviceRuleDetails device={{ ...linked, ruleId: null }} />);
  expect(screen.getByText("Правило не визначено")).toBeVisible();
  expect(screen.getByText(/Статус правила невідомий/)).toBeVisible();
});

it.each([null, undefined, "", "  ", " unknown "])("keeps an unassigned room type separate from contour confirmation (%s)", code => {
  expect(getRoomTypeName(code)).toBeNull();
});

it("retains new server codes and uses the live catalog", () => {
  expect(getRoomTypeName(" server_room ")).toBe("server_room");
  expect(getRoomTypeName("server_room", [{ code: "server_room", name: "Серверна", examples: [] }])).toBe("Серверна");
});

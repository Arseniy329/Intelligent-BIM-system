// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DrawingOverlay } from "@/components/drawing/drawing-overlay";
import { DeviceRuleDetails } from "@/components/drawing/device-rule-details";
import { getRoomTypeName } from "@/lib/rooms/room-types-api";
import { DEMO_RESULT } from "@/lib/drawing/demo-drawing";
import * as api from "@/lib/api";
import { fetchRules, type Rule } from "@/lib/api/rules";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const linked = { ...DEMO_RESULT.devices[0], ruleId: "uuid-1" };
const rule: Rule = { id: "uuid-1", rule: "Fixture", value: "5", room_type: "office, kitchen", document: "", clause: "", status: "needs_review" };

it("shows name, type and area once alongside a height zone and respects both visibility switches", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  const room = { ...DEMO_RESULT.rooms[0], name: " ", type: "unknown", confirmed: true };
  const zone = { id: "zone", roomId: room.id, drawingId: room.drawingId, name: "Зона А", height: 3.5, area: room.area, polygon: room.polygon };
  const controller = {
    worldToScreen: (p: { x: number; y: number }) => ({ x: p.x / 10, y: p.y / 10 }),
    screenToWorld: (p: { x: number; y: number }) => ({ x: p.x * 10, y: p.y * 10 }),
    getViewport: () => ({ center: { x: 0, y: 0 }, width: 5000 }),
    subscribeViewportChange: () => () => {}, fitToDrawing: vi.fn(), zoomBy: vi.fn(),
  };
  const props = { controller, rooms: [room], zones: [zone], devices: [{ ...linked, ruleId: null, roomId: room.id }], showDevices: true, showRooms: true };
  const view = render(<DrawingOverlay {...props} />);
  const label = () => view.container.querySelector<HTMLElement>("[data-room-label]");
  await waitFor(() => expect(label()).toBeVisible());
  expect(label()).toHaveTextContent("Приміщення без назви");
  expect(within(label()!).getByText("Недостатньо даних")).toBeVisible();
  expect(label()).toHaveTextContent("20 м²");
  expect(view.container.querySelector("[data-zone-id] text")).toHaveTextContent("3,50 м");
  view.rerender(<DrawingOverlay {...props} rooms={[{ ...room, type: "office" }]} />);
  expect(label()).toHaveTextContent("Офіс, кабінет");
  view.rerender(<DrawingOverlay {...props} showRoomLabels={false} />);
  expect(label()).toBeNull();
  expect(view.container.querySelector("[data-zone-id] text")).toBeNull();
  expect(view.container.querySelector("[data-zone-id] polygon")).toBeInTheDocument();
  view.rerender(<DrawingOverlay {...props} showRooms={false} />);
  expect(view.container.querySelector("[data-zone-id]")).toBeNull();
  expect(label()).toBeNull();
});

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

it("adapts both the deployed envelope and contract rows without turning absent scope into a general rule", async () => {
  vi.spyOn(api, "apiFetch").mockResolvedValue(Response.json({ items: [
    { id: "linked", rule: "Fixture", room_type: "office, kitchen", status: "needs_verification" },
    { id: "general", room_type: null }, { id: "missing" },
    { id: "contract", ruleId: "CODE", name: "Fixture", roomTypes: ["office", "hall"], verificationStatus: "verified", sourceUrl: "https://example.org/source" },
  ] }));
  const [linkedRule, general, missing, contract] = await fetchRules();
  expect(linkedRule).toMatchObject({ id: "linked", room_type: "office, kitchen", status: "needs_verification" });
  expect(linkedRule.ruleId).toBeUndefined();
  expect(general.room_type).toBeNull();
  expect(missing.room_type).toBeUndefined();
  expect(contract).toMatchObject({ id: "contract", ruleId: "CODE", room_type: "office, hall", status: "verified", link: "https://example.org/source" });
});

it("retains new server codes and uses the live catalog", () => {
  expect(getRoomTypeName(" server_room ")).toBe("server_room");
  expect(getRoomTypeName("server_room", [{ code: "server_room", name: "Серверна", examples: [] }])).toBe("Серверна");
});

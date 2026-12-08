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
  expect(view.container.querySelector("[data-zone-id] foreignObject")).toHaveTextContent("3,50 м");
  view.rerender(<DrawingOverlay {...props} rooms={[{ ...room, type: "office" }]} />);
  expect(label()).toHaveTextContent("Офіс, кабінет");
  view.rerender(<DrawingOverlay {...props} showRoomLabels={false} />);
  expect(label()).toBeNull();
  expect(view.container.querySelector("[data-zone-id] foreignObject")).toBeNull();
  expect(view.container.querySelector("[data-zone-id] polygon")).toBeInTheDocument();
  view.rerender(<DrawingOverlay {...props} showRooms={false} />);
  expect(view.container.querySelector("[data-zone-id]")).toBeNull();
  expect(label()).toBeNull();
});

const overlayController = {
  worldToScreen: (point: { x: number; y: number }) => point,
  screenToWorld: (point: { x: number; y: number }) => point,
  getViewport: () => ({ center: { x: 250, y: 250 }, width: 500 }),
  subscribeViewportChange: () => () => {}, fitToDrawing: vi.fn(), zoomBy: vi.fn(),
};
const overlayRoom = { ...DEMO_RESULT.rooms[0], polygon: [
  { x: 20, y: 20 }, { x: 200, y: 20 }, { x: 200, y: 240 }, { x: 20, y: 240 },
] as typeof DEMO_RESULT.rooms[number]["polygon"] };

it("keeps the room label clear of a visible exit even with devices hidden", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  const exit = { id: "exit", roomId: overlayRoom.id, drawingId: overlayRoom.drawingId,
    source: "manual" as const, name: "Двері", position: { x: 110, y: 130 } };
  const view = render(<DrawingOverlay controller={overlayController} rooms={[overlayRoom]} exits={[exit]} showRooms showDevices={false} />);
  const label = await waitFor(() => {
    const node = view.container.querySelector<HTMLElement>("[data-room-label]");
    expect(node).toBeVisible();
    return node!;
  });
  const symbol = view.container.querySelector("[data-exit-id] rect")!;
  expect(Math.abs(parseFloat(label.style.top) - exit.position.y)).toBeGreaterThanOrEqual(
    (parseFloat(label.style.height) + Number(symbol.getAttribute("height"))) / 2 + 4);
});

it("clips a long zone name to its reserved box and keeps the full name and height", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  const zone = { id: "zone", roomId: overlayRoom.id, drawingId: overlayRoom.drawingId, area: 10,
    name: "Технічне приміщення ".repeat(9).trim(), height: 3.5, polygon: overlayRoom.polygon };
  const view = render(<DrawingOverlay controller={overlayController} zones={[zone]} rooms={[overlayRoom]} showRooms showDevices={false} />);
  await waitFor(() => expect(view.container.querySelector("[data-zone-id] foreignObject")).toBeInTheDocument());
  const clip = view.container.querySelector("[data-zone-id] foreignObject");
  expect(clip).toHaveAttribute("overflow", "hidden");
  expect(clip).toHaveAttribute("width", "172");
  expect(clip).toHaveAttribute("height", "40");
  expect(clip).toHaveTextContent("3,50 м");
  expect(view.container.querySelector("[data-zone-id] title")).toHaveTextContent(zone.name);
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

// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import * as http from "@/lib/api";
import { drawingApi, isDrawingResult } from "@/lib/drawing/drawing-api";
import { DEMO_RESULT } from "@/lib/drawing/demo-drawing";
import { DrawingOverlay } from "@/components/drawing/drawing-overlay";
import { INITIAL_PLAN_LAYERS, PlanLayersPanel } from "@/components/drawing/plan-layers";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Device, DeviceCreateRequest, DeviceUpdateRequest, Room } from "@bim/contracts";
import { usePlanEditor } from "@/lib/drawing/use-plan-editor";
import { ApiHttpError } from "@/lib/api";
import { PlanEditorPanel, PlanWorkPanel } from "@/components/drawing/plan-editor-panel";
import { PlanEditOverlay } from "@/components/drawing/plan-edit-overlay";
import { roomAtPoint, validOutline } from "@/lib/drawing/edit-geometry";
import type { DrawingViewportController } from "@/lib/drawing/viewer-adapter";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const room: Room = { id: "room", drawingId: "drawing", name: "Office", type: "office", height: 3, area: 100, polygon: [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}], confirmed: false, source: "auto" };
const device: Device = { id: "device", drawingId: "drawing", roomId: "room", type: "smoke_detector", position: { x: 1, y: 1 }, layer: "SYS_FIRE_SENSORS" };
const deviceLayers: Record<Device["type"], string> = {
  smoke_detector: "SYS_FIRE_SENSORS", heat_detector: "SYS_FIRE_SENSORS", manual_call_point: "SYS_FIRE_MCP",
  sounder: "SYS_FIRE_SOUNDERS", facp: "SYS_FIRE_FACP",
};
function setup(refresh = vi.fn().mockResolvedValue(undefined)) {
  const records = new Map([[device.id, device]]);
  const api = {
    regenerateDevices: vi.fn().mockResolvedValue(undefined),
    createRoom: vi.fn().mockResolvedValue(room), updateRoom: vi.fn().mockResolvedValue(room),
    deleteRoom: vi.fn().mockResolvedValue(undefined), confirmRooms: vi.fn().mockResolvedValue([room]),
    createDevice: vi.fn(async (drawingId: string, body: DeviceCreateRequest) => {
      const saved = { ...body, drawingId, id: `device-${records.size}`, roomId: body.roomId ?? null, layer: deviceLayers[body.type], ruleId: null };
      records.set(saved.id, saved);
      return saved;
    }),
    updateDevice: vi.fn(async (id: string, body: DeviceUpdateRequest) => {
      const previous = records.get(id);
      if (!previous) throw new ApiHttpError(404);
      const saved = { ...previous, ...body, layer: deviceLayers[body.type ?? previous.type] };
      records.set(id, saved);
      return saved;
    }),
    deleteDevice: vi.fn().mockResolvedValue(undefined),
  };
  const selectRoom = vi.fn();
  const hook = renderHook(() => usePlanEditor({ drawingId: "drawing", rooms: [room], devices: [device], refresh, selectRoom, api }));
  return { ...hook, api, refresh, selectRoom };
}

it.each([true, false])("requires explicit confirmation after POST, including PATCH failure=%s", async (fail) => {
  const { result, api } = setup();
  api.createRoom.mockResolvedValueOnce({ ...room, confirmed: true });
  if (fail) api.updateRoom.mockRejectedValueOnce(new ApiHttpError(422));
  act(() => result.current.beginRoom());
  act(() => {
    result.current.setName("Office");
    room.polygon.forEach(result.current.addPoint);
  });
  act(() => result.current.save());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(api.updateRoom).toHaveBeenCalledWith(room.id, { confirmed: false });
  if (fail) {
    expect(result.current.uncertain).toBe(true);
    expect(result.current.error).toMatch(/автоматично/);
    act(() => result.current.save());
    await act(() => result.current.reconcile());
    expect(api.updateRoom).toHaveBeenCalledTimes(2);
  }
  expect(api.createRoom).toHaveBeenCalledOnce();
  expect(result.current.uncertain).toBe(false);
  expect(result.current.draft).toBeNull();
});

it("keeps a rejected FACP draft retryable without showing internal diagnostics", async () => {
  const { result, api } = setup();
  api.createDevice.mockRejectedValueOnce(new ApiHttpError(422, "internal details"));
  act(() => result.current.beginDevice("facp"));
  act(() => result.current.addPoint({ x: 2, y: 3 }));
  act(() => result.current.save());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(result.current.error).toMatch(/відхилив/);
  expect(result.current.error).not.toContain("internal");
  act(() => result.current.save());
  await waitFor(() => expect(result.current.selectedDeviceId).toBe("device-1"));
  expect(api.createDevice).toHaveBeenCalledTimes(2);
});

it("validates outlines and assigns devices to concave rooms or no room", () => {
  expect(validOutline(room.polygon)).toBe(true);
  expect(validOutline([{x:0,y:0},{x:10,y:10},{x:0,y:10},{x:10,y:0}])).toBe(false);
  expect(validOutline([...room.polygon, room.polygon[0]])).toBe(false);
  expect(validOutline([{x:0,y:0},{x:1,y:1},{x:2,y:2}])).toBe(false);
  expect(roomAtPoint([room], {x:5,y:5})).toBe("room");
  expect(roomAtPoint([room], {x:0,y:5})).toBe("room");
  expect(roomAtPoint([room], {x:15,y:5})).toBeNull();
});

it("cancels a moved vertex without making a request or mutating persisted rooms", () => {
  const { result, api } = setup();
  act(() => result.current.beginRoom(room));
  act(() => result.current.moveVertex(0, {x:2,y:2}));
  expect(room.polygon[0]).toEqual({x:0,y:0});
  act(() => result.current.cancel());
  expect(result.current.draft).toBeNull();
  expect(api.updateRoom).not.toHaveBeenCalled();
});

it("saves edited geometry, requires reconfirmation, refreshes and selects the room", async () => {
  const { result, api, refresh, selectRoom } = setup();
  act(() => result.current.beginRoom(room));
  act(() => result.current.moveVertex(0, {x:-1,y:0}));
  act(() => result.current.save());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(api.updateRoom).toHaveBeenCalledWith("room", {polygon:[{x:-1,y:0}, ...room.polygon.slice(1)], confirmed:false});
  expect(refresh).toHaveBeenCalledOnce();
  expect(selectRoom).toHaveBeenCalledWith("room");
});

it("creates a named room from clicked corners and rejects incomplete outlines", async () => {
  const { result, api } = setup();
  act(() => result.current.beginRoom());
  act(() => result.current.save());
  expect(api.createRoom).not.toHaveBeenCalled();
  act(() => { result.current.setName(" Нове "); room.polygon.forEach(p => result.current.addPoint(p)); });
  act(() => result.current.save());
  await waitFor(() => expect(result.current.draft).toBeNull());
  expect(api.createRoom).toHaveBeenCalledWith("drawing", {name:"Нове", polygon:room.polygon});
});

it("confirms one or all rooms through the dedicated endpoints", async () => {
  const { result, api } = setup();
  act(() => result.current.confirm("room"));
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(api.updateRoom).toHaveBeenCalledWith("room", {confirmed:true});
  act(() => result.current.confirmAll());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(api.confirmRooms).toHaveBeenCalledWith("drawing");
});

it("creates the selected device type and saves a moved device in DXF world coordinates", async () => {
  const { result, api } = setup();
  act(() => result.current.beginDevice());
  act(() => { result.current.setType("sounder"); result.current.setPosition({x:5,y:6}); });
  act(() => result.current.save());
  await waitFor(() => expect(result.current.draft).toBeNull());
  expect(api.createDevice).toHaveBeenCalledWith("drawing", {type:"sounder", position:{x:5,y:6}, roomId:"room"});
  act(() => result.current.beginDevice(device));
  act(() => result.current.setPosition({x:25,y:20}));
  act(() => result.current.save());
  await waitFor(() => expect(result.current.draft).toBeNull());
  expect(api.updateDevice).toHaveBeenCalledWith("device", {type:"smoke_detector",position:{x:25,y:20},roomId:null});
});

it("opens a FACP draft from the work panel and guards hidden or unavailable layers", async () => {
  const { result, api } = setup();
  const props = { rooms: [room], devices: [device], selectedRoomId: null, selectRoom: vi.fn(), devicesEditable: true, disabled: false, mode: "devices" as const };
  const panel = (ready: boolean) => <PlanWorkPanel {...props} viewerReady={ready} hiddenDeviceTypes={["facp"]} editor={result.current} />;
  const view = render(panel(false));
  const add = screen.getByRole("button", { name: "Додати ПКП" });
  expect(add).toBeDisabled();
  view.rerender(panel(true));
  fireEvent.click(add);
  view.rerender(panel(true));
  expect(result.current.draft).toMatchObject({ kind: "device", id: null, type: "facp", position: null });
  expect(add).toBeDisabled();
  expect(screen.getByText(/приховано/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Зберегти зміни" }));
  expect(result.current.error).toMatch(/указати місце/);
  expect(api.createDevice).not.toHaveBeenCalled();
  act(() => result.current.cancel());
  expect(api.createDevice).not.toHaveBeenCalled();
  act(() => result.current.beginDevice("facp"));
  act(() => result.current.addPoint({ x: 20, y: 12 }));
  act(() => { result.current.save(); result.current.save(); });
  await waitFor(() => expect(result.current.draft).toBeNull());
  expect(api.createDevice).toHaveBeenCalledExactlyOnceWith("drawing", { type: "facp", roomId: null, position: { x: 20, y: 12 } });
  const saved = await api.createDevice.mock.results[0].value;
  expect(saved).toMatchObject({ type: "facp", layer: "SYS_FIRE_FACP", roomId: null });
  act(() => result.current.beginDevice(saved));
  act(() => result.current.setPosition({ x: 2, y: 3 }));
  act(() => result.current.save());
  await waitFor(() => expect(result.current.draft).toBeNull());
  expect(api.updateDevice).toHaveBeenCalledWith(saved.id, { type: "facp", position: { x: 2, y: 3 }, roomId: room.id });
  await expect(api.updateDevice.mock.results[0].value).resolves.toMatchObject({ id: saved.id, type: "facp", layer: "SYS_FIRE_FACP" });
});

const controller: DrawingViewportController = {
  worldToScreen: p => ({ x: 100 + 2 * p.x, y: 200 - 2 * p.y }),
  screenToWorld: p => ({ x: (p.x - 100) / 2, y: (200 - p.y) / 2 }),
  subscribeViewportChange: () => () => {}, fitToDrawing: vi.fn(), zoomBy: vi.fn(),
  getViewport: () => ({ center: { x: 5, y: 5 }, width: 100 }),
};

function EditorWorkspace() {
  const [devices, setDevices] = useState<Device[]>([]);
  const rooms = [{ ...room, rule_status: "verified" as const }];
  const refresh = async () => {
    const data = await drawingApi.getDrawing(room.drawingId);
    if (!isDrawingResult(data)) throw new Error("Expected a drawing result");
    setDevices(data.devices);
  };
  const editor = usePlanEditor({ drawingId: room.drawingId, rooms, devices, refresh, selectRoom: vi.fn() });
  const props = { editor, rooms, devices, mode: "devices" as const, selectedRoomId: null,
    selectRoom: vi.fn(), devicesEditable: true, disabled: false };
  return <>
    <PlanWorkPanel {...props} />
    <DrawingOverlay controller={controller} rooms={rooms} devices={devices} showDevices showRooms />
    <PlanEditOverlay controller={controller} editor={editor} />
    <PlanEditorPanel {...props} />
    <PlanLayersPanel rooms={rooms} devices={devices} value={INITIAL_PLAN_LAYERS} onChange={vi.fn()} />
  </>;
}

it("hands keyboard focus from Add FACP to the plan, then to the movable marker", async () => {
  const user = userEvent.setup();
  render(<EditorWorkspace />);
  screen.getByRole("button", { name: "Додати ПКП" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByLabelText("Редактор плану")).toHaveFocus();
  await user.keyboard("{Enter}");
  const marker = screen.getByRole("button", { name: "Перемістити прилад" });
  expect(marker).toHaveFocus();
  expect(marker).toHaveAttribute("transform", "translate(110,190)");
  await user.keyboard("{ArrowRight}{Shift>}{ArrowUp}{/Shift}");
  expect(marker).toHaveAttribute("transform", "translate(111,180)");
  expect(marker).toHaveFocus();
});

it("creates, reloads, moves and deletes a FACP through the editor and drawing endpoints", async () => {
  const user = userEvent.setup();
  const panel: Device = { id: "saved-panel", type: "facp", roomId: room.id, drawingId: room.drawingId,
    layer: "SYS_FIRE_FACP", ruleId: null, position: { x: 5, y: 5 } };
  const moved = { ...panel, position: { x: 5.5, y: 5 } };
  const result = (devices: Device[]) => Response.json({ ...DEMO_RESULT,
    drawing: { ...DEMO_RESULT.drawing, id: room.drawingId }, rooms: [room], devices });
  const requests = vi.spyOn(http, "apiFetch")
    .mockResolvedValueOnce(Response.json(panel, { status: 201 })).mockResolvedValueOnce(result([panel]))
    .mockResolvedValueOnce(Response.json(moved)).mockResolvedValueOnce(result([moved]))
    .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(result([]));
  const view = render(<EditorWorkspace />);
  const button = (name: string) => screen.getByRole("button", { name });
  const saved = () => view.container.querySelector<HTMLElement>('[data-device-id="saved-panel"]');
  await user.click(button("Додати ПКП"));
  await user.pointer({ target: screen.getByLabelText("Редактор плану"), keys: "[MouseLeft]", coords: { x: 110, y: 190 } });
  await user.click(button("Зберегти зміни"));
  expect(await screen.findByRole("heading", { name: "Приймально-контрольний прилад (ПКП)" })).toBeVisible();
  expect(saved()?.querySelector('[data-device-symbol="facp"]')).toBeInTheDocument();
  expect(saved()).toHaveStyle({ left: "110px", top: "190px" });
  expect(saved()).toHaveAttribute("data-rule-state", "unknown");
  expect(screen.getByText("Правило не визначено")).toBeVisible();
  expect(screen.getByRole("checkbox", { name: "ПКП 1" })).toBeChecked();
  await user.click(button("Перемістити прилад"));
  fireEvent.keyDown(button("Перемістити прилад"), { key: "ArrowRight" });
  await user.click(button("Зберегти зміни"));
  await waitFor(() => expect(saved()).toHaveStyle({ left: "111px", top: "190px" }));
  expect(screen.getByRole("checkbox", { name: "ПКП 1" })).toBeChecked();
  await user.click(button("Видалити прилад"));
  await user.click(button("Підтвердити видалення"));
  await waitFor(() => expect(saved()).toBeNull());
  expect(screen.getByRole("checkbox", { name: "ПКП 0" })).toBeChecked();
  const drawingPath = "/api/v1/drawings/drawing", devicePath = "/api/v1/devices/saved-panel";
  expect(requests.mock.calls.map(([path, init]) => [init?.method, path])).toEqual([
    ["POST", drawingPath + "/devices"], ["GET", drawingPath], ["PATCH", devicePath], ["GET", drawingPath],
    ["DELETE", devicePath], ["GET", drawingPath],
  ]);
  for (const [index, expected] of [[0, panel], [2, moved]] as const) {
    expect(JSON.parse(String(requests.mock.calls[index][1]?.body))).toEqual({
      type: "facp", roomId: room.id, position: expected.position,
    });
  }
});

it.each(["ambiguous POST", "failed refresh"])("reconciles with GET and never repeats POST after %s", async failure => {
  const user = userEvent.setup();
  const panel: Device = { ...device, type: "facp", layer: "SYS_FIRE_FACP", ruleId: null };
  const refreshed = () => Response.json({ ...DEMO_RESULT,
    drawing: { ...DEMO_RESULT.drawing, id: room.drawingId }, rooms: [room], devices: [panel] });
  const requests = vi.spyOn(http, "apiFetch")
    .mockResolvedValueOnce(failure === "ambiguous POST" ? new Response(null, { status: 502 }) : Response.json(panel, { status: 201 }))
    .mockResolvedValueOnce(failure === "failed refresh" ? new Response(null, { status: 503 }) : refreshed())
    .mockResolvedValueOnce(refreshed());
  render(<EditorWorkspace />);
  await user.click(screen.getByRole("button", { name: "Додати ПКП" }));
  await user.keyboard("{Enter}");
  const save = screen.getByRole("button", { name: "Зберегти зміни" });
  await user.click(save);
  const reconcile = await screen.findByRole("button", { name: "Оновити дані після помилки" });
  expect(save).toBeDisabled();
  await user.click(save);
  await user.click(reconcile);
  await waitFor(() => expect(reconcile).not.toBeInTheDocument());
  expect(screen.getByRole("checkbox", { name: "ПКП 1" })).toBeChecked();
  expect(requests.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "GET"]);
});

it.each([400, 401, 403, 404, 422, 500, 502])("retains a FACP draft after HTTP %i and blocks ambiguous retries", async status => {
  const { result, api } = setup();
  api.createDevice.mockRejectedValue(new ApiHttpError(status));
  act(() => result.current.beginDevice("facp"));
  act(() => result.current.setPosition({ x: 2, y: 3 }));
  act(() => result.current.save());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(result.current.draft).toMatchObject({ type: "facp", position: { x: 2, y: 3 } });
  expect(result.current.uncertain).toBe(status >= 500);
  expect(result.current.notice).toBeNull();
  expect(api.createDevice).toHaveBeenCalledTimes(1);
});

it("does not delete until confirmed and can cancel deletion", async () => {
  const { result, api } = setup();
  act(() => result.current.requestDelete("room", "room"));
  expect(api.deleteRoom).not.toHaveBeenCalled();
  act(() => result.current.cancelDelete());
  act(() => result.current.deleteSelected());
  expect(api.deleteRoom).not.toHaveBeenCalled();
  act(() => result.current.requestDelete("device", "device"));
  act(() => result.current.deleteSelected());
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(api.deleteDevice).toHaveBeenCalledWith("device");
});

it("prevents double submission and reconciles ambiguous writes before allowing retry", async () => {
  const { result, api, refresh } = setup();
  api.createDevice.mockRejectedValue(new Error("Device change saved, but result DXF regeneration failed"));
  act(() => result.current.beginDevice("facp"));
  act(() => result.current.setPosition({x:2,y:3}));
  act(() => { result.current.save(); result.current.save(); });
  await waitFor(() => expect(result.current.uncertain).toBe(true));
  expect(api.createDevice).toHaveBeenCalledOnce();
  act(() => result.current.save());
  expect(api.createDevice).toHaveBeenCalledOnce();
  await act(() => result.current.reconcile());
  expect(result.current.uncertain).toBe(false);
  expect(result.current.draft).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("does not repeat a successful create when refreshing the plan fails", async () => {
  const refresh = vi.fn().mockRejectedValue(new Error("offline"));
  const { result, api } = setup(refresh);
  act(() => result.current.beginDevice("facp"));
  act(() => result.current.setPosition({x:2,y:3}));
  act(() => result.current.save());
  await waitFor(() => expect(result.current.uncertain).toBe(true));
  expect(result.current.draft).toBeNull();
  act(() => result.current.save());
  refresh.mockResolvedValueOnce(undefined);
  await act(() => result.current.reconcile());
  expect(result.current.uncertain).toBe(false);
  expect(api.createDevice).toHaveBeenCalledOnce();
});

it("shows the room and device controls and a real deletion confirmation", () => {
  const { result } = setup();
  const { rerender } = render(<PlanEditorPanel editor={result.current} rooms={[room]} devices={[device]} selectedRoomId="room" selectRoom={vi.fn()} devicesEditable disabled={false} />);
  fireEvent.click(screen.getByRole("button", {name:"Видалити приміщення"}));
  rerender(<PlanEditorPanel editor={result.current} rooms={[room]} devices={[device]} selectedRoomId="room" selectRoom={vi.fn()} devicesEditable disabled={false} />);
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Прилади залишаться");
});

it("uses inverse viewport projection when adding and moving corners with keyboard", () => {
  const { result } = setup();
  const controller: DrawingViewportController = {
    worldToScreen: p => ({x:p.x*2+100,y:200-p.y*2}), screenToWorld:p => ({x:(p.x-100)/2,y:(200-p.y)/2}),
    subscribeViewportChange: () => () => {}, fitToDrawing:vi.fn(),zoomBy:vi.fn(),getViewport:()=>({center:{x:0,y:0},width:100}),
  };
  act(() => result.current.beginRoom(room));
  render(<PlanEditOverlay controller={controller} editor={result.current} />);
  fireEvent.keyDown(screen.getByRole("button", {name:"Вершина 1"}), {key:"ArrowUp",shiftKey:true});
  expect(result.current.draft?.kind === "room" && result.current.draft.points[0]).toEqual({x:0,y:5});
});

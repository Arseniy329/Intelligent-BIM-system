"use client";

import { useEffect, useRef, useState } from "react";
import type { Device, Point, Room, RoomPolygon } from "@bim/contracts";
import { editApi, type PlanEditApi } from "./edit-api";
import { roomAtPoint, validOutline } from "./edit-geometry";
import { knownZoneMessage, planFeaturesApi, type RoomZone } from "./plan-features-api";
import { ApiHttpError } from "@/lib/api";

export type PlanDraft =
  | { kind: "zone"; id: string | null; roomId: string; name: string; height: string; points: Point[] }
  | { kind: "exit"; name: string; position: Point | null }
  | { kind: "room"; id: string | null; name: string; points: Point[] }
  | { kind: "device"; id: string | null; type: Device["type"]; position: Point | null };

export function usePlanEditor({ drawingId, rooms, refresh, selectRoom, api = editApi, featuresApi = planFeaturesApi }: {
  drawingId: string; rooms: Room[]; devices: Device[];
  refresh: () => Promise<unknown>; selectRoom: (id: string | null) => void; api?: PlanEditApi;
  featuresApi?: typeof planFeaturesApi;
}) {
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [selectedDeviceId, selectDevice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [deletion, setDeletion] = useState<{ kind: "room" | "device" | "zone" | "exit"; id: string } | null>(null);
  const lock = useRef(false);
  // POST currently confirms new rooms implicitly. Retry only the PATCH if it fails.
  const pendingRoom = useRef<string | null>(null);
  const requireConfirmation = async () => {
    if (!pendingRoom.current) return;
    const saved = await api.updateRoom(pendingRoom.current, { confirmed: false });
    if (saved.confirmed !== false) throw new Error("Unexpected room confirmation");
    pendingRoom.current = null;
  };

  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft]);

  const run = async (action: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(null); setNotice(null);
    let applied = false;
    try {
      await action();
      applied = true;
      setDraft(null); setDeletion(null); setUncertain(false);
    } catch (cause) {
      // A failed response can follow a committed write (including a DXF 502).
      // Require reconciliation before allowing another non-idempotent request.
      const status = cause instanceof ApiHttpError ? cause.statusCode : 0;
      setUncertain(!!pendingRoom.current || ![400, 401, 403, 404, 422].includes(status));
      if (pendingRoom.current) {
        setDraft(null);
        setError("Приміщення створено, але сервер автоматично його підтвердив. Оновіть дані, щоб зняти підтвердження.");
      } else if (status === 401 || status === 403) {
        setError("Немає доступу до редагування. Перевірте авторизацію.");
      } else if (status === 404) {
        setError("Об’єкт не знайдено. Перевірте актуальний план.");
      } else if (status === 400 || status === 422) {
        setError((cause instanceof ApiHttpError && knownZoneMessage(cause.detail)) || "Сервер відхилив зміни. Перевірте дані та координати.");
      } else {
        setError("Не вдалося завершити операцію. Оновіть дані перед наступною зміною.");
      }
    } finally {
      try {
        await refresh();
        if (applied) setNotice("Зміни збережено.");
      } catch {
        setError("Не вдалося оновити план. Оновіть дані перед наступною зміною.");
        setUncertain(true);
      }
      lock.current = false; setBusy(false);
    }
  };
  const begin = (next: PlanDraft) => {
    if (draft || deletion || lock.current || busy || uncertain) return;
    setDraft(next); setError(null); setNotice(null); setDeletion(null);
  };
  const cancel = () => { if (!busy && !uncertain) { setDraft(null); setDeletion(null); setError(null); } };
  const reconcile = async () => {
    if (lock.current) return;
    lock.current = true; setBusy(true);
    try { await requireConfirmation(); await refresh(); setUncertain(false); setDraft(null); setDeletion(null); setError(null); }
    catch { setError("Оновлення не вдалося. Спробуйте ще раз."); }
    finally { lock.current = false; setBusy(false); }
  };
  const save = () => {
    if (!draft || busy || uncertain) return;
    if (draft.kind === "zone") {
      const height = draft.height.trim() === "" ? null : Number(draft.height);
      if (!validOutline(draft.points)) { setError("Вкажіть щонайменше три різні вершини без самоперетинів."); return; }
      if (height !== null && (!Number.isFinite(height) || height <= 0 || height > 100)) { setError("Висота зони має бути більшою за 0 і не більшою за 100 м."); return; }
      if (!rooms.some(r => r.id === draft.roomId)) { setError("Приміщення більше не існує. Оновіть дані."); return; }
      // Containment/overlap tolerances are enforced by BIM-73, including concave rooms.
      const body = { name: draft.name.trim() || null, height, polygon: draft.points };
      void run(() => draft.id ? featuresApi.updateZone(draft.id, body) : featuresApi.createZone(draft.roomId, body));
    } else if (draft.kind === "exit") {
      if (!draft.position || !Number.isFinite(draft.position.x) || !Number.isFinite(draft.position.y)) { setError("Виберіть двері на плані."); return; }
      void run(() => featuresApi.createExit(drawingId, { name: draft.name.trim() || null, position: draft.position! }));
    } else if (draft.kind === "room") {
      if (!validOutline(draft.points) || !draft.id && !draft.name.trim()) {
        setError("Вкажіть назву та щонайменше три різні кути без самоперетинів."); return;
      }
      const polygon = draft.points as RoomPolygon;
      void run(async () => {
        const saved = draft.id
          ? await api.updateRoom(draft.id, { polygon, confirmed: false })
          : await api.createRoom(drawingId, { polygon, name: draft.name.trim() });
        if (!draft.id && saved.confirmed) {
          pendingRoom.current = saved.id;
          await requireConfirmation();
        }
        selectRoom(saved.id);
      });
    } else {
      if (!draft.position) { setError("Клацніть на плані, щоб указати місце приладу."); return; }
      const body = { type: draft.type, position: draft.position, roomId: roomAtPoint(rooms, draft.position) };
      void run(async () => {
        const saved = draft.id ? await api.updateDevice(draft.id, body) : await api.createDevice(drawingId, body);
        selectDevice(saved.id);
      });
    }
  };
  return {
    draft, busy, error, notice, uncertain, deletion, selectedDeviceId,
    blocked: !!draft || !!deletion || busy || uncertain,
    selectDevice: (id: string) => { if (!draft && !busy) selectDevice(id); },
    beginRoom: (room?: Room) => begin({ kind: "room", id: room?.id ?? null, name: room?.name ?? "", points: room ? [...room.polygon] : [] }),
    beginDevice: (device?: Device | Device["type"]) => typeof device === "object"
      ? begin({ kind: "device", id: device.id, type: device.type, position: device.position })
      : begin({ kind: "device", id: null, type: device ?? "smoke_detector", position: null }),
    beginZone: (room: Room, zone?: RoomZone) => begin({ kind: "zone", id: zone?.id ?? null, roomId: room.id, name: zone?.name ?? "", height: zone?.height == null ? "" : String(zone.height), points: zone ? [...zone.polygon] : [] }),
    beginExit: () => begin({ kind: "exit", name: "", position: null }),
    setHeight: (height: string) => { if (!busy && !uncertain) setDraft(d => d?.kind === "zone" ? { ...d, height } : d); },
    setName: (name: string) => { if (!busy && !uncertain) setDraft(d => d && d.kind !== "device" ? { ...d, name } : d); },
    setType: (type: Device["type"]) => { if (!busy && !uncertain) setDraft(d => d?.kind === "device" ? { ...d, type } : d); },
    moveVertex: (index: number, point: Point) => { if (!busy && !uncertain) setDraft(d => d?.kind === "room" || d?.kind === "zone" ? { ...d, points: d.points.map((p, i) => i === index ? point : p) } : d); },
    setPosition: (position: Point) => { if (!busy && !uncertain) setDraft(d => d?.kind === "device" || d?.kind === "exit" ? { ...d, position } : d); },
    addPoint: (point: Point) => { if (!busy && !uncertain) setDraft(d => (d?.kind === "room" || d?.kind === "zone") && !d.id ? { ...d, points: [...d.points, point] } : d?.kind === "device" || d?.kind === "exit" ? { ...d, position: point } : d); },
    undoPoint: () => { if (!busy && !uncertain) setDraft(d => d?.kind === "room" || d?.kind === "zone" ? { ...d, points: d.points.slice(0, -1) } : d); },
    requestDelete: (kind: "room" | "device" | "zone" | "exit", id: string) => { if (!draft && !busy && !uncertain) setDeletion({ kind, id }); },
    cancelDelete: () => setDeletion(null),
    deleteSelected: () => { if (deletion && !busy && !uncertain) void run(async () => {
      if (deletion.kind === "room") { await api.deleteRoom(deletion.id); selectRoom(null); }
      else if (deletion.kind === "zone") await featuresApi.deleteZone(deletion.id);
      else if (deletion.kind === "exit") await featuresApi.deleteExit(deletion.id);
      else { await api.deleteDevice(deletion.id); selectDevice(null); }
    }); },
    confirm: (id: string) => { if (!draft && !busy && !uncertain) void run(() => api.updateRoom(id, { confirmed: true })); },
    confirmAll: () => { if (!draft && !busy && !uncertain) void run(() => api.confirmRooms(drawingId)); },
    regenerate: () => { if (!draft && !busy && !uncertain) void run(() => api.regenerateDevices(drawingId)); },
    save, cancel, reconcile,
  };
}

export type PlanEditor = ReturnType<typeof usePlanEditor>;

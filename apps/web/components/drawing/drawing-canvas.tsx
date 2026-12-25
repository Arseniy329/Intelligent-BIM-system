"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createDrawingViewerAdapter, type DrawingViewerAdapter } from "@/lib/drawing/viewer-adapter";
import { LOAD_PHASE_LABELS, logDrawingLoadTimings, measureDrawingLoad, type DrawingLoadTimings } from "@/lib/drawing/load-timings";
import type { DrawingViewerProps } from "./drawing-viewer";
import { DrawingToolbar } from "./drawing-toolbar";
import { PlanEditOverlay } from "./plan-edit-overlay";
import { getRoomTypeName } from "@/lib/rooms/room-types-api";
import { DrawingOverlay } from "./drawing-overlay";
import { FindingsOverlay } from "./findings-overlay";
import { DeviceLegend } from "./device-legend";
import { deviceLayer } from "./device-symbol";
import styles from "./drawing-viewer.module.css";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; timings: DrawingLoadTimings; controller: DrawingViewerAdapter }
  | { status: "error"; message: string; timings?: DrawingLoadTimings };

export default function DrawingCanvas({
  url, onReady, onRetry, retryPending = false, rooms, roomTypes, devices, initialRoomLabelsVisible = true,
  selectedRoomId, editor, onSelectRoom, onSelectDevice, zones, exits, rules, layers, mode, onModeChange, workPanel,
  findings, selectedFindingId, onSelectFinding,
}: DrawingViewerProps & { onRetry: () => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<DrawingViewerAdapter | null>(null);
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [showRooms, setShowRooms] = useState(true);
  const [showDevices, setShowDevices] = useState(true);
  const [showRoomLabels, setShowRoomLabels] = useState(initialRoomLabelsVisible);
  const [zoomPercent, setZoomPercent] = useState(100);
  const fitWidth = useRef<number | null>(null);
  // A camera update must not invalidate every overlay projection via new arrays.
  const draft = editor?.draft;
  const hidden = layers?.hiddenDeviceTypes;
  const visibleDevices = useMemo(() => {
    if (draft?.kind !== "device" && !hidden?.length) return devices;
    return devices?.filter(device => (draft?.kind !== "device" || draft.id !== device.id) &&
      !hidden?.includes(deviceLayer(device.type)));
  }, [devices, draft, hidden]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let adapter: DrawingViewerAdapter | undefined;
    let unsubscribeViewport: (() => void) | undefined;

    const onContextLost = (event: Event) => {
      event.preventDefault();
      cancelled = true;
      unsubscribeViewport?.();
      unsubscribeViewport = undefined;
      adapter?.dispose();
      setState({ status: "error", message: "Втрачено WebGL-контекст. Спробуйте відкрити креслення знову." });
    };
    host.addEventListener("webglcontextlost", onContextLost, true);

    async function load() {
      let measurement: ReturnType<typeof measureDrawingLoad> | undefined;
      let rendererInitMs = 0;
      try {
        const initStarted = performance.now();
        adapter = createDrawingViewerAdapter(host!);
        rendererInitMs = performance.now() - initStarted;
        adapterRef.current = adapter;
        measurement = measureDrawingLoad();
        await adapter.load(url, measurement.progress);
        const timings = measurement.finish(rendererInitMs, cancelled ? "cancelled" : "ready");
        logDrawingLoadTimings(timings);
        if (!cancelled) {
          // Subscribe and capture baseline fitWidth before flipping status to "ready"
          // so zoom controls are never enabled before viewport updates are observed.
          fitWidth.current = adapter.getViewport().width;
          setZoomPercent(100);
          unsubscribeViewport = adapter.subscribeViewportChange(() => {
            const width = adapter!.getViewport().width;
            if (width > 0 && fitWidth.current) setZoomPercent(Math.round(fitWidth.current / width * 100));
          });
          setState({ status: "ready", timings, controller: adapter });
        }
      } catch (error) {
        const timings = measurement?.finish(rendererInitMs, cancelled ? "cancelled" : "error");
        logDrawingLoadTimings(timings);
        adapter?.dispose();
        if (!cancelled) {
          setState({
            status: "error",
            timings,
            message: error instanceof Error && error.message.startsWith("WebGL")
              ? error.message
              : "Не вдалося відкрити DXF. Перевірте файл або доступність посилання.",
          });
        }
      }
    }
    // Strict Mode replays effects in development. Cancel its throwaway mount
    // before creating WebGL resources or starting a non-abortable DXF load.
    const loadTask = window.setTimeout(() => { void load(); }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(loadTask);
      host.removeEventListener("webglcontextlost", onContextLost, true);
      unsubscribeViewport?.();
      unsubscribeViewport = undefined;
      adapter?.dispose();
      adapterRef.current = null;
      fitWidth.current = null;
    };
  }, [url]);

  useLayoutEffect(() => {
    if (state.status !== "ready" || !adapterRef.current) return;
    onReady?.(adapterRef.current);
    return () => { onReady?.(null); };
  }, [state, onReady]);

  return (
    <>
      <DrawingToolbar
        mode={mode} onModeChange={onModeChange} modeDisabled={editor?.blocked}
        zoomPercent={zoomPercent}
        disabled={state.status !== "ready"}
        onZoomIn={() => adapterRef.current?.zoomBy(1.25)}
        onZoomOut={() => adapterRef.current?.zoomBy(0.8)}
        onFit={() => { adapterRef.current?.fitToDrawing(); fitWidth.current = adapterRef.current?.getViewport().width ?? null; setZoomPercent(100); }}
        roomsLayer={!layers && rooms?.length ? { visible: showRooms, toggle: () => setShowRooms((value) => !value) } : undefined}
        devicesLayer={!layers && devices?.length ? { visible: showDevices, toggle: () => setShowDevices((value) => !value) } : undefined}
        roomLabels={!layers && rooms?.length ? { visible: showRoomLabels, toggle: () => setShowRoomLabels((value) => !value) } : undefined}
      />
      <div className={styles.planBody}>
      {workPanel && <div className={styles.workPanel}>{workPanel}</div>}
      <div className={styles.stage} aria-busy={state.status === "loading"}>
        <div ref={hostRef} className={styles.canvas} aria-label="Полотно DXF" />
        {state.status === "ready" && !editor?.draft && !!findings?.length && layers?.findings !== false && <FindingsOverlay controller={state.controller}
          findings={findings} rooms={rooms ?? []} devices={devices ?? []} selectedId={selectedFindingId} onSelect={onSelectFinding} blocked={editor?.blocked} />}
        {state.status === "ready" && (rooms?.length || devices?.length || zones?.length || exits?.length) ? (
          <DrawingOverlay controller={state.controller}
            findings={!draft && layers?.findings !== false ? findings : undefined}
            zones={draft?.kind === "zone" ? zones?.filter(zone => draft.id !== zone.id) : zones} exits={exits}
            rules={rules} roomTypes={roomTypes}
            selectedDeviceId={mode === "devices" ? editor?.selectedDeviceId : null}
            rooms={draft?.kind === "room" ? rooms?.filter(room => draft.id !== room.id) : rooms}
            devices={visibleDevices}
            showRooms={layers?.rooms ?? showRooms} showDevices={showDevices} showRoomLabels={layers?.labels ?? showRoomLabels}
            selectedRoomId={selectedRoomId} onSelectRoom={editor?.blocked || mode === "devices" ? undefined : onSelectRoom} onSelectDevice={editor?.blocked || mode === "rooms" ? undefined : onSelectDevice} />
        ) : null}
        {state.status === "ready" && editor?.draft && <PlanEditOverlay controller={state.controller} editor={editor} />}
        {state.status === "loading" && (
          <div className={styles.message} role="status">Завантаження креслення…</div>
        )}
        {state.status === "error" && (
          <div className={styles.message} role="alert">
            <p>{state.message}</p>
            <button type="button" onClick={onRetry} disabled={retryPending}>
              {retryPending ? "Оновлення посилання…" : "Спробувати знову"}
            </button>
          </div>
        )}
      </div>
      </div>
      {state.status === "ready" && <DeviceLegend devices={devices} rules={rules} hidden={layers?.hiddenDeviceTypes} showDevices={showDevices} />}
      {!layers && state.status === "ready" && showRooms && !!rooms?.length && (
        <ul className={styles.roomSummary} aria-label="Назви та площі приміщень">
          {rooms.map((room) => <li key={room.id}>
            <span>{room.name?.trim() || "Приміщення без назви"}</span>
            {" · "}{getRoomTypeName(room.type, roomTypes) ?? "Недостатньо даних"}{" · "}{Number.isFinite(room.area) && room.area >= 0
              ? `${new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 2 }).format(room.area)} м²` : "Площу не визначено"}
          </li>)}
        </ul>
      )}
      <p className={layers ? styles.screenReaderStatus : styles.status} role="status">
        {state.status === "ready" ? "Креслення готове до перегляду." :
          state.status === "error" ? "Помилка відкриття креслення." : "Завантаження…"}
      </p>
      {process.env.NODE_ENV === "development" && !layers && state.status !== "loading" && state.timings && (
        <details className="px-3 pb-3 text-sm">
          <summary className="cursor-pointer">Діагностика завантаження</summary>
          <p>Ініціалізація renderer: {state.timings.rendererInitMs.toFixed(1)} мс</p>
          <p>Завантаження до {state.timings.outcome === "ready" ? "готовності" : "помилки"}: {state.timings.loadMs.toFixed(1)} мс</p>
          <ul className="list-inside list-disc">
            {Object.entries(state.timings.phases).map(([phase, ms]) => (
              <li key={phase}>{LOAD_PHASE_LABELS[phase as keyof typeof LOAD_PHASE_LABELS]}: {ms.toFixed(1)} мс</li>
            ))}
          </ul>
          <p>Запитів шрифту бібліотекою: {state.timings.fontRequests} (можливий HTTP-кеш).</p>
          <p>Інтервали performance.now() за progress API. Останній етап сумарний; окремий час GPU не вимірюється. При помилці інтервали часткові.</p>
        </details>
      )}
    </>
  );
}

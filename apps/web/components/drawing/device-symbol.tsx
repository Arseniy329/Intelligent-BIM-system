import type { Device } from "@bim/contracts";
import Image from "next/image";
import { memo } from "react";

export const DEVICE_LAYERS: ReadonlyArray<readonly [Device["type"], string]> = [
  ["smoke_detector", "Димовий"], ["heat_detector", "Тепловий"],
  ["manual_call_point", "Ручний"], ["sounder", "Оповіщувач"], ["facp", "ПКП"],
];

export function deviceLayer(type: string) {
  return Object.hasOwn(DEVICE_LABELS, type) ? type : "unknown";
}

export function deviceLayerRows(devices: Device[]) {
  const counts = new Map<string, number>();
  for (const device of devices) {
    const key = deviceLayer(device.type);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = counts.has("unknown") ? [...DEVICE_LAYERS, ["unknown", "Інші прилади"] as const] : DEVICE_LAYERS;
  return rows.map(([type, label]) => ({ type, label, count: counts.get(type) ?? 0 }));
}

export const DEVICE_LABELS: Record<Device["type"], string> = {
  smoke_detector: "Димовий сповіщувач",
  heat_detector: "Тепловий сповіщувач",
  manual_call_point: "Ручний сповіщувач",
  sounder: "Оповіщувач",
  facp: "Приймально-контрольний прилад (ПКП)",
};

// Попередня позначка, не перевірений символ ДСТУ (очікує BIM-107 / BIM-88).
const FACP_PRELIMINARY_SVG_URI =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">' +
      '<rect x="2" y="3" width="16" height="14" rx="2" fill="#fdf2f8" stroke="#9d174d" stroke-width="1.5"/>' +
      '<line x1="2.5" y1="16.5" x2="17.5" y2="3.5" stroke="#9d174d" stroke-width="1.2"/>' +
    "</svg>",
  );

export const DEVICE_ASSETS: Record<Device["type"], string> = {
  smoke_detector: "/design/bim-107/smoke.svg",
  heat_detector: "/design/bim-107/heat.svg",
  manual_call_point: "/design/bim-107/manual.svg",
  sounder: "/design/bim-107/sounder.svg",
  // Попередня позначка, не перевірений символ ДСТУ (очікує BIM-107 / BIM-88).
  facp: FACP_PRELIMINARY_SVG_URI,
};

export function deviceLabel(type: string) {
  return Object.hasOwn(DEVICE_LABELS, type) ? DEVICE_LABELS[type as Device["type"]] : "Невідомий тип приладу";
}

/** Original exported assets, using the variants in Desktop 6/10-19. */
export const DeviceSymbol = memo(function DeviceSymbol({ type }: { type: string }) {
  if (type === "facp") {
    // Попередня позначка, не перевірений символ ДСТУ (очікує BIM-107 / BIM-88).
    return (
      <svg
        width={20}
        height={20}
        viewBox="0 0 20 20"
        data-device-symbol="facp"
        aria-hidden="true"
      >
        <rect
          x={2}
          y={3}
          width={16}
          height={14}
          rx={2}
          fill="#fdf2f8"
          stroke="#9d174d"
          strokeWidth={1.5}
        />
        <line
          x1={2.5}
          y1={16.5}
          x2={17.5}
          y2={3.5}
          stroke="#9d174d"
          strokeWidth={1.2}
        />
      </svg>
    );
  }
  if (!Object.hasOwn(DEVICE_ASSETS, type)) return <span data-device-symbol="unknown" aria-hidden="true">?</span>;
  return <Image src={DEVICE_ASSETS[type as Device["type"]]} width={20} height={20}
    data-device-symbol={type} alt="" aria-hidden="true" unoptimized draggable={false} />;
});

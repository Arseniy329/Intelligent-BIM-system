import Image from "next/image";
import type { Device } from "@bim/contracts";
import { deviceLayerRows, DeviceSymbol } from "./device-symbol";
import type { Rule } from "@/lib/api/rules";
import { deviceRuleState } from "@/lib/drawing/device-rule-status";
import styles from "./drawing-viewer.module.css";

export function DeviceLegend({ devices = [], rules = [], hidden = [], showDevices = true }: {
  devices?: Device[]; rules?: Rule[]; hidden?: string[]; showDevices?: boolean;
}) {
  const states = devices.map(device => deviceRuleState(device, rules));
  return <aside aria-label="Легенда приладів" className={styles.deviceLegend}>
    <ul>{deviceLayerRows(devices).map(({ type, label, count }) => <li key={type}>
      <span className={styles.legendSymbol}><DeviceSymbol type={type} /></span><span>{type === "facp" ? "ПКП (попередньо)" : label} · {count}
        {(!showDevices || hidden.includes(type)) && " (приховано)"}</span>
    </li>)}</ul>
    <ul aria-label="Стани приміщень">{[["room-default", "Без перевірки"], ["room-confirmed", "Підтверджено"], ["room-review", "Потребує перевірки"]].map(([asset, label]) => <li key={asset}>
      <Image src={`/design/bim-107/${asset}.svg`} width={20} height={20} alt="" unoptimized />{label}
    </li>)}</ul>
    {states.some(state => state !== "verified") && <p className={styles.ruleLegend}>
      {states.includes("needs_review") && <span><span className={styles.reviewKey}>?</span> Треба перевірити правило. </span>}
      {states.includes("unknown") && <span>? Статус правила невідомий. </span>}
      Позначка правила не означає підтверджене порушення.
    </p>}
  </aside>;
}

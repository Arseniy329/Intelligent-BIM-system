import Link from "next/link";
import { getRoomTypeName } from "@/lib/rooms/room-types-api";
import type { Device, RoomType } from "@bim/contracts";
import type { Rule } from "@/lib/api/rules";
import { deviceRuleState, RULE_STATE_LABELS } from "@/lib/drawing/device-rule-status";
import styles from "./drawing-workspace.module.css";

type Props = { device: Device; rules?: Rule[]; roomTypes?: RoomType[]; blocked?: boolean; loading?: boolean; error?: boolean };

export function DeviceRuleDetails({ device, rules = [], roomTypes, blocked, loading, error }: Props) {
  const rule = rules.find(item => item.id === device.ruleId);
  const state = deviceRuleState(device, loading || error ? [] : rules);
  const scope = rule?.room_type === null ? "Усі типи приміщень" : rule?.room_type?.split(",")
    .map(code => code.trim()).filter(Boolean).map(code => getRoomTypeName(code, roomTypes) ?? code).join(" · ");
  return <div className={styles.ruleDetails} aria-label="Дані правила приладу">
    <h4>{device.ruleId ? "Застосоване правило" : "Правило не визначено"}</h4>
    <p className={styles.ruleStatus} data-state={state}>{state === "verified" ? "✓" : "?"} {RULE_STATE_LABELS[state]}</p>
    {device.ruleId && <p>Ідентифікатор запису · {device.ruleId}</p>}
    {device.ruleId && (loading ? <p role="status">Завантаження правила…</p> : error ? <p role="alert">Не вдалося отримати правило.</p> : !rule && <p>Пов’язаний запис правила не знайдено.</p>)}
    <dl>
      {rule?.ruleId && <div><dt>Код правила</dt><dd>{rule.ruleId}</dd></div>}
      <div><dt>Типи приміщень правила</dt><dd>{scope || "Не надано"}</dd></div>
      <div><dt>Умова</dt><dd>{rule?.rule || "Не надано"}</dd></div>
      <div><dt>Значення</dt><dd>{rule?.value || "Не надано"}</dd></div>
      <div><dt>Документ</dt><dd>{rule?.document || "Не підтверджено"}</dd></div>
      <div><dt>Пункт</dt><dd>{rule?.clause || "Не підтверджено"}</dd></div>
      <div><dt>Посилання</dt><dd>{rule?.link || "Не надано"}</dd></div>
      <div><dt>Дата перевірки</dt><dd>{rule?.checked_at || "Не вказана"}</dd></div>
    </dl>
    {state !== "verified" && <div className={styles.ruleReason}><h5>Причина</h5><p>{state === "needs_review" ? "Джерело правила ще не перевірене інженером." : "Дані про перевірку правила недоступні."}</p><p>Позначка правила не є підтвердженим порушенням.</p></div>}
    <Link href="/rules" aria-disabled={blocked || undefined} onClick={event => { if (blocked) event.preventDefault(); }}>Перейти до правил</Link>
  </div>;
}

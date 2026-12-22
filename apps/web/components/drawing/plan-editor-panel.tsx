"use client";

import type { Device, Room, RoomType } from "@bim/contracts";
import type { PlanEditor } from "@/lib/drawing/use-plan-editor";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { DEVICE_LABELS } from "./device-symbol";
import type { Rule } from "@/lib/api/rules";
import { getRoomTypeName } from "@/lib/rooms/room-types-api";
import { DeviceRuleDetails } from "./device-rule-details";
import styles from "./drawing-workspace.module.css";

type EditorProps = {
  rules?: Rule[];
  roomTypes?: RoomType[];
  rulesLoading?: boolean;
  rulesError?: boolean;
  editor: PlanEditor; rooms: Room[]; devices: Device[]; selectedRoomId: string | null;
  selectRoom: (id: string | null) => void; devicesEditable: boolean; disabled: boolean;
  mode?: "rooms" | "devices"; onTable?: () => void; processingFailed?: boolean;
};

export function PlanWorkPanel({ editor: e, rooms, devices, selectedRoomId, selectRoom, devicesEditable, disabled, mode = "rooms", onPlace, placementDisabled, onExit, viewerReady = true, hiddenDeviceTypes = [], processingFailed = false }: EditorProps & {
  viewerReady?: boolean; hiddenDeviceTypes?: string[]; processingFailed?: boolean;
  onPlace?: () => void; placementDisabled?: boolean; onExit?: () => void;
}) {
  const blocked = disabled || e.blocked;
  const activeType = e.draft?.kind === "device" ? e.draft.type : devices.find(device => device.id === e.selectedDeviceId)?.type;
  return <fieldset disabled={disabled || e.busy} className={styles.workControls}>
    <legend className="sr-only">Робота на плані</legend>
    <h3>РОБОТА НА ПЛАНІ</h3>
    <label className={styles.selectControl}>
      <span>{mode === "rooms" ? "Вибрати кімнату" : "Вибрати прилад"}</span>
      <select aria-label={mode === "rooms" ? "Вибрати приміщення на плані" : "Вибрати прилад"} disabled={blocked}
        value={mode === "rooms" ? selectedRoomId ?? "" : e.selectedDeviceId ?? ""}
        onChange={event => mode === "rooms" ? selectRoom(event.target.value || null) : e.selectDevice(event.target.value)}>
        <option value="">Виберіть на плані або зі списку</option>
        {mode === "rooms" ? rooms.map(room => <option key={room.id} value={room.id}>{room.name || "Без назви"}</option>)
          : devices.map((device, index) => <option key={device.id} value={device.id}>{index + 1}. {DEVICE_LABELS[device.type] ?? "Невідомий тип"}</option>)}
      </select>
    </label>
    <button disabled={blocked || (mode === "rooms" && processingFailed) || (mode === "devices" && !devicesEditable)} onClick={() => mode === "rooms" ? e.beginRoom() : e.beginDevice()}>
      {mode === "rooms" ? "Додати кімнату" : "Додати прилад"}
    </button>
    {mode === "rooms" ? processingFailed || !rooms.length ? (
      <small role="status">{e.draft ? "Є незбережені зміни" : processingFailed
        ? "Помилка обробки. Підтвердження недоступне."
        : "Немає кімнат для підтвердження."}</small>
    ) : <>
      <p>{rooms.filter(room => room.confirmed).length} із {rooms.length} підтверджено</p>
      <small>{e.draft ? "Є незбережені зміни" : rooms.some(room => !room.confirmed) ? "Перевірте решту кімнат" : "Усі кімнати підтверджено"}</small>
      <button className={styles.primary} disabled={blocked || !rooms.some(room => !room.confirmed)} onClick={e.confirmAll}>Підтвердити всі</button>
      {onPlace && <button className={styles.primary} disabled={blocked || placementDisabled} onClick={onPlace}>Розмістити прилади</button>}
      <small>Після підтвердження всіх кімнат</small>
    </> : <>
      <button disabled={blocked || !devicesEditable || !viewerReady} onClick={() => e.beginDevice("facp")}>Додати ПКП</button>
      {activeType && hiddenDeviceTypes.includes(activeType) && <small role="status">Шар «{DEVICE_LABELS[activeType]}» приховано. Увімкніть його в розділі «Шари креслення», щоб бачити збережений прилад.</small>}
      <p className={e.busy || e.draft || e.uncertain || e.error ? styles.pending : styles.success}>{e.busy ? "Збереження й оновлення плану…" : e.uncertain ? "Результат операції потребує перевірки" : e.draft ? "Зміни не збережено" : e.error ? "Операцію не завершено" : "✓ Усі зміни збережено"}</p>
      <button className={styles.primary} disabled={!e.draft || e.uncertain} onClick={e.save}>Зберегти зміни</button>
      <button onClick={() => { e.cancel(); if (!e.draft) onExit?.(); }}>{e.draft ? "Скасувати всі зміни" : "Вийти з редагування"}</button>
      <small>Кімнати та прилади — різні режими</small>
    </>}
  </fieldset>;
}

export function PlanEditorPanel({ editor: e, rooms, devices, selectedRoomId, devicesEditable, disabled, mode = "rooms", onTable, rules, rulesLoading, rulesError, roomTypes, processingFailed = false }: EditorProps) {
  const room = rooms.find(item => item.id === selectedRoomId);
  const device = devices.find(item => item.id === e.selectedDeviceId);
  const deviceRoom = device && rooms.find(item => item.id === device.roomId);
  const draft = e.draft;
  const blocked = disabled || e.blocked;
  const selected = mode === "rooms" ? room : device;
  return <section aria-label="Редагування плану" className={styles.editorCard}>
    <h3>{draft?.kind === "zone" ? "Деталі зони висоти" : draft?.kind === "exit" ? "Евакуаційний вихід" : mode === "rooms" ? "Деталі приміщення" : "Деталі приладу"}</h3>
    <fieldset disabled={disabled || e.busy}>
      {!draft && !selected && <div className={styles.emptyDetails}>
        <span className={styles.emptyIcon} aria-hidden="true">⌂</span>
        <strong>{mode === "rooms" ? "Виберіть приміщення" : "Виберіть прилад"}</strong>
        <p>Натисніть на {mode === "rooms" ? "кімнату" : "прилад"} на плані або її назву у списку нижче.</p>
        {mode === "rooms" && onTable && <button onClick={onTable}>Вибрати приміщення →</button>}
      </div>}
      {!draft && mode === "rooms" && room && <>
        <h4>{room.name || "Приміщення без назви"}</h4>
        <p>{getRoomTypeName(room.type, roomTypes) ?? "Недостатньо даних"}</p>
        <p className={styles.secondary}>{room.confirmed ? "Підтверджено" : "Не підтверджено"} · {room.source === "manual" ? "Вручну" : "Автоматично"}</p>
        <p>{room.area.toLocaleString("uk-UA")} м²{room.height != null ? ` · ${room.height.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} м` : ""}</p>
        {processingFailed && <small role="status">Помилка обробки. Підтвердження та редагування застарілих приміщень недоступні.</small>}
        <button className={styles.primary} disabled={blocked || room.confirmed || processingFailed} onClick={() => e.confirm(room.id)}>Підтвердити кімнату</button>
        <button disabled={blocked || processingFailed} aria-label="Змінити контур" onClick={() => e.beginRoom(room)}>Редагувати контур</button>
        <div className={styles.actionRow}><button className={styles.danger} aria-label="Видалити приміщення" disabled={blocked || processingFailed} onClick={() => e.requestDelete("room", room.id)}>Видалити</button>
          {onTable && <button disabled={blocked} onClick={onTable}>У таблиці ↗</button>}</div>
      </>}
      {!draft && mode === "devices" && device && <>
        <h4>{DEVICE_LABELS[device.type] ?? "Невідомий тип приладу"}</h4>
        <p>{deviceRoom ? deviceRoom.name?.trim() || "Приміщення без назви" : "Приміщення не визначено"}</p>
        {deviceRoom && <p>Поточний тип приміщення · {getRoomTypeName(deviceRoom.type, roomTypes) ?? "Недостатньо даних"}</p>}
        <p className={styles.success}>✓ Збережене положення</p>
        <button className={styles.primary} disabled={blocked || !devicesEditable} aria-label="Перемістити прилад" onClick={() => e.beginDevice(device)}>Перемістити</button>
        <button className={styles.danger} disabled={blocked || !devicesEditable} aria-label="Видалити прилад" onClick={() => e.requestDelete("device", device.id)}>Видалити</button>
        <small>Перетягування: миша або стрілки</small>
        <DeviceRuleDetails device={device} rules={rules} roomTypes={roomTypes} loading={rulesLoading} error={rulesError} blocked={blocked} />
      </>}
      {draft?.kind === "room" && <>
        <h4>{draft.id ? room?.name : "Нове приміщення"}</h4>
        <p className={styles.pending}>Зміни не збережено</p>
        {!draft.id && <label>Назва приміщення<input aria-label="Назва нового приміщення" value={draft.name} onChange={event => e.setName(event.target.value)} /></label>}
        <p>{draft.id ? "Перетягніть вершини контуру. Після збереження підтвердьте змінений контур." : "Клацайте по кутах нового приміщення."}</p>
        {!draft.id && <button disabled={!draft.points.length || e.uncertain} onClick={e.undoPoint}>Прибрати останню вершину</button>}
        <button className={styles.primary} disabled={e.uncertain} onClick={e.save}>Зберегти зміни</button>
        <button onClick={e.cancel}>Скасувати зміни</button>
      </>}
      {draft?.kind === "device" && <>
        <h4>{draft.id ? "Перемістити прилад" : draft.type === "facp" ? "Новий ПКП" : "Додати прилад"}</h4>
        <label>Тип приладу<select disabled={e.uncertain} aria-label="Тип приладу" value={draft.type} onChange={event => e.setType(event.target.value as Device["type"])}>
          {Object.entries(DEVICE_LABELS).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
        </select></label>
        <p className={styles.pending}>{e.uncertain ? "Очікує звірки з сервером" : "Зміни не збережено"}</p>
        <small>{e.uncertain ? "Оновіть дані після помилки, щоб перевірити збережене положення." : draft.position ? "Уточніть положення мишею або стрілками та збережіть зміни." : "Виберіть місце на кресленні. З клавіатури перейдіть на план і натисніть Enter, щоб почати з центру."}</small>
      </>}
      {draft?.kind === "zone" && <>
        <p>Обведіть частину вибраного приміщення багатокутником. Додайте решту зон окремо. Перетягування вершин уточнює межі.</p>
        <label>Назва зони<input maxLength={200} value={draft.name} onChange={event => e.setName(event.target.value)} /></label>
        <label>Висота зони, м<input type="number" min="0.01" max="100" step="any" value={draft.height} onWheel={event => event.currentTarget.blur()} onChange={event => e.setHeight(event.target.value)} /></label>
        <small>Порожня висота — «Недостатньо даних»: ця зона не бере участі в розміщенні.</small>
        {!draft.id && <button disabled={!draft.points.length || e.uncertain} onClick={e.undoPoint}>Прибрати останню вершину</button>}
      </>}
      {draft?.kind === "exit" && <>
        <p>Клацніть по вихідних дверях на DXF-плані. За потреби перетягніть позначку, потім збережіть.</p>
        <label>Назва виходу<input maxLength={200} value={draft.name} onChange={event => e.setName(event.target.value)} /></label>
      </>}
      {(draft?.kind === "zone" || draft?.kind === "exit") && <>
        <p className={styles.pending}>Зміни не збережено</p>
        <button className={styles.primary} disabled={e.uncertain} onClick={e.save}>Зберегти зміни</button>
        <button onClick={e.cancel}>Скасувати зміни</button>
      </>}
      {!devicesEditable && mode === "devices" && <small>Редагування приладів доступне після розміщення.</small>}
    </fieldset>
    {e.busy && !e.deletion && <p role="status">Збереження й оновлення плану…</p>}
    {e.notice && <p role="status" className={styles.success}>{e.notice}</p>}
    {e.error && !e.deletion && <p role="alert">{e.error}</p>}
    {e.uncertain && !e.deletion && <button disabled={e.busy} onClick={() => void e.reconcile()}>Оновити дані після помилки</button>}
    <Dialog open={!!e.deletion} onOpenChange={open => { if (!open && !e.busy) e.cancelDelete(); }}>
      <DialogContent role="alertdialog" className={styles.deleteDialog} onEscapeKeyDown={event => { if (e.busy) event.preventDefault(); }} onPointerDownOutside={event => event.preventDefault()}>
        {e.busy && <p role="status">Збереження й оновлення плану…</p>}
        {e.error && <p role="alert">{e.error}</p>}
        {e.uncertain && <button disabled={e.busy} onClick={() => void e.reconcile()}>Оновити дані після помилки</button>}
        <DialogTitle>Видалити {e.deletion?.kind === "room" ? "приміщення" : e.deletion?.kind === "zone" ? "зону приміщення" : e.deletion?.kind === "exit" ? "позначення виходу" : "прилад"}?</DialogTitle>
        <DialogDescription>{e.deletion?.kind === "room" ? "Контур і рядок у таблиці буде видалено. Прилади залишаться без прив’язки до нього. Вихідний DXF залишиться без змін." : e.deletion?.kind === "zone" || e.deletion?.kind === "exit" ? "Після видалення повторіть розміщення приладів, щоб оновити DXF результату." : "Прилад буде видалено з плану та DXF результату."}</DialogDescription>
        <div className={styles.actionRow}><button disabled={e.busy} onClick={e.cancelDelete}>Скасувати видалення</button><button className={styles.danger} aria-label="Підтвердити видалення" disabled={e.busy || e.uncertain} onClick={e.deleteSelected}>Видалити</button></div>
      </DialogContent>
    </Dialog>
  </section>;
}

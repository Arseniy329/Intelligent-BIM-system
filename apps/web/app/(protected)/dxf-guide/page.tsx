export default function DxfGuidePage() {
  return (
    <article className="mx-auto w-full max-w-[760px] space-y-5 rounded-xl border border-slate-200 bg-white p-4 sm:p-6">
      <h1 className="text-2xl font-semibold">Як підготувати DXF</h1>
      <ol className="list-decimal space-y-4 pl-5 text-sm leading-6 text-slate-700 marker:font-semibold marker:text-blue-700">
        <li>Експортуйте креслення у форматі DXF. Перевірте одиниці вимірювання.</li>
        <li>Переконайтеся, що контури приміщень замкнені. Усуньте розриви на стиках стін.</li>
        <li>Для явного позначення кімнат створіть окрему замкнену полілінію LWPOLYLINE для кожної кімнати на шарі FIRE_ROOMS.</li>
        <li>Якщо файл перевищує 50 МБ, виконайте PURGE в AutoCAD, видаліть зайві штриховки або збережіть поверхи окремо. Збережіть стіни, двері та виходи.</li>
        <li>Поверніться до креслення, виберіть «Замінити файл», завантажте копію й натисніть «Обробити».</li>
      </ol>
      <p className="rounded-lg bg-slate-50 p-4 text-sm text-slate-600">Працюйте з копією, щоб зберегти оригінал креслення.</p>
    </article>
  );
}

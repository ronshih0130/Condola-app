// Spec-Change: MGT-216 — on the lease page an English session keeps, the line about tenants who get no reminder mail. It
// shows only for a company whose reminders are on (Brand 3.0). Each addition is taken out once before the older byte pins compare.
const HOST = "src/app/m/leases/[id]/page.tsx";
const added = [
  "import { tenantsWithoutRentReminder } from \"@/server/rent-reminder-left-out\";\nimport { rentReminderLeftOut } from \"@/i18n/lanes/rent-reminder-left-out\";\n",
  "  // MGT-216: Brand 3.0 companies only, as the reminders. An English session keeps this page.\n  const noReminder = tab === \"ledger\" && detail.dueMinor > 0 ? await tenantsWithoutRentReminder(session, id) : [];\n",
  "            {noReminder.map((name, index) => <p className=\"small\" key={index} data-testid=\"bill-no-reminder\">{rentReminderLeftOut([name], session.locale)}</p>)}\n",
];
export function withoutMgt216HostEdits(file: string, text: string) {
  return file !== HOST ? text : added.reduce((out, line) => {
    if (out.split(line).length !== 2) throw new Error(`MGT-216 host edit must apply exactly once: ${file}`);
    return out.replace(line, "");
  }, text);
}

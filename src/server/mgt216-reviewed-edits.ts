// Spec-Change: MGT-216 — on the lease page an English session keeps, the line about tenants who get no reminder mail. It
// shows only for a company whose reminders are on (Brand 3.0). Each addition is taken out once before the older byte pins compare.
const HOST = "src/app/m/leases/[id]/page.tsx";
const added = [
  "import { tenantsWithoutRentReminder } from \"@/server/rent-reminder-left-out\";\nimport { rentReminderLines } from \"@/i18n/lanes/rent-reminder-left-out\";\n",
  "  // MGT-216: Brand 3.0 companies only, as the reminders. An English session keeps this page.\n  const noReminder = tab === \"ledger\" && detail.dueMinor > 0 ? rentReminderLines(await tenantsWithoutRentReminder(session, id), session.locale) : [];\n",
  "            {noReminder.map((line, index) => <p className=\"small\" key={index} data-testid=\"bill-no-reminder\" data-reason={line.reason}>{line.text}{line.fill && <> <Link href={line.fill.href}>{line.fill.label}</Link></>}</p>)}\n",
];
export function withoutMgt216HostEdits(file: string, text: string) {
  return file !== HOST ? text : added.reduce((out, line) => {
    if (out.split(line).length !== 2) throw new Error(`MGT-216 host edit must apply exactly once: ${file}`);
    return out.replace(line, "");
  }, text);
}

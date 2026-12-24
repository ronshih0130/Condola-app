/** MGT-131-AC9, hub 2625904a: reverse only the exact gated host edits, once each. */
export const R34_HANDOVER_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "",
    "import { handoverScheduleUiEnabled } from \"@/server/r34-handover-schedule-ui\";\nimport { SCHEDULE_UI_COPY } from \"@/i18n/lanes/brand-v3-handover-schedule\";\nimport { HandoverScheduleEntry } from \"@/components/v3/handover-schedule/entry\";\n"
  ],
  [
    "",
    "  const scheduleEnabled = session.kind === \"staff\" && await handoverScheduleUiEnabled(session.orgId);\n  const schedule = scheduleEnabled ? await HandoverScheduleEntry({ session, leaseId }) : null;\n"
  ],
  [
    "",
    "        {phase === \"move_out\" && schedule}\n"
  ],
  [
    "        {session.kind === \"staff\" && <HandoverForm leaseId={leaseId} phase={phase} versionId={current?.version_id ?? \"\"} locale={session.locale} note={current?.note ?? \"\"} />}\n",
    "        {session.kind === \"staff\" && <HandoverForm leaseId={leaseId} phase={phase} versionId={current?.version_id ?? \"\"} locale={session.locale} note={current?.note ?? \"\"} saveLabel={scheduleEnabled ? SCHEDULE_UI_COPY.evidenceSave : undefined} />}\n"
  ],
  // Spec-Change: PLT-55-AC16c: the line for staff when a tenant didn't get the LINE message about this record.
  [
    "",
    "import { handoverLineNotes } from \"@/server/line/staff-note\";\n"
  ],
  [
    "",
    "  // PLT-55-AC16c: for staff only. A tenant opens the same page and gets no line, and the server isn't asked for one.\n  const latest = ([\"move_in\", \"move_out\"] as const).flatMap(phase => data.versions.find(v => v.phase === phase) ?? []);\n  const lineNotes = session.kind === \"staff\"\n    ? new Map(await Promise.all(latest.map(async v => [v.version_id, await handoverLineNotes(session, v.version_id)] as const))) : null;\n"
  ],
  [
    "",
    "        {current && lineNotes?.get(current.version_id)?.map(note => <p key={note} className=\"alert warn\" data-testid=\"handover-line-note\">{note}</p>)}\n"
  ]
];
export function withoutR34HandoverEdits(text: string): string {
  return R34_HANDOVER_EDITS.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error('R34 handover edit must apply exactly once');
    return out.replace(after, before);
  }, text);
}

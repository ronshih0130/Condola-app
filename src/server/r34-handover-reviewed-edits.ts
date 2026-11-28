/** MGT-131-AC9, hub 2625904a: reverse only the exact gated host edits, once each. */
export const R34_HANDOVER_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "",
    "import { SCHEDULE_UI_COPY } from \"@/i18n/lanes/brand-v3-handover-schedule\";\nimport { HandoverScheduleEntry } from \"@/components/v3/handover-schedule/entry\";\n"
  ],
  [
    "",
    "  const schedule = await HandoverScheduleEntry({ session, leaseId });\n  if (session.kind === \"staff\" && session.role === \"accountant\" && schedule) {\n    const copy = handoverCopy(session.locale);\n    return <div><h1>{copy.title}</h1><div className=\"grid2\"><section className=\"card pad\" aria-label={copy.out}><h2>{copy.out}</h2>{schedule}</section></div></div>;\n  }\n"
  ],
  [
    "",
    "        {phase === \"move_out\" && schedule}\n"
  ],
  [
    "        {session.kind === \"staff\" && <HandoverForm leaseId={leaseId} phase={phase} versionId={current?.version_id ?? \"\"} locale={session.locale} note={current?.note ?? \"\"} />}\n",
    "        {session.kind === \"staff\" && <HandoverForm leaseId={leaseId} phase={phase} versionId={current?.version_id ?? \"\"} locale={session.locale} note={current?.note ?? \"\"} saveLabel={phase === \"move_out\" && schedule ? SCHEDULE_UI_COPY.evidenceSave : undefined} />}\n"
  ]
];
export function withoutR34HandoverEdits(text: string): string {
  return R34_HANDOVER_EDITS.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error('R34 handover edit must apply exactly once');
    return out.replace(after, before);
  }, text);
}

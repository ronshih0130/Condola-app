"use client";

import React, { useState } from "react";
import { actionOpsLeaseGap } from "../../../../server/b057-lease-actions";
import { nextLeaseGapRequestId } from "./lease-gap-request";

// B-057 S3 補這筆資料 (MGT-113-AC4, R10-LEASE-GAP): 租客 Email per missing tenant. A failed save keeps what was typed
// (GS-02); on success the action revalidates /m/leases, so the drawer and the row's 待補資料 update. One request id
// per field; it rotates only after a confirmed terminal rejection (nextLeaseGapRequestId).
type Gap = { contactId: string; name: string };
type Labels = { email: string; placeholder: string; save: string; failed: string };

export function LeaseGapForm({ leaseId, gaps, labels, showNames }: { leaseId: string; gaps: Gap[]; labels: Labels; showNames: boolean }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [request, setRequest] = useState<Record<string, string>>(() => Object.fromEntries(gaps.map(g => [g.contactId, globalThis.crypto.randomUUID()])));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const filled = gaps.filter(g => (values[g.contactId] ?? "").trim());
    if (!filled.length || saving) return;
    setSaving(true); setFailed(false);
    let ok = true;
    const next = { ...request };
    for (const g of filled) {
      let result: Awaited<ReturnType<typeof actionOpsLeaseGap>> | "thrown";
      try { result = await actionOpsLeaseGap({ leaseId, contactId: g.contactId, email: values[g.contactId], requestId: request[g.contactId] }); }
      catch { result = "thrown"; }
      if (result === "thrown" || !result.ok) ok = false;
      next[g.contactId] = nextLeaseGapRequestId(request[g.contactId], result, () => globalThis.crypto.randomUUID());
    }
    setRequest(next);
    setSaving(false); setFailed(!ok);
  };
  return <form className="v3-ops-form" onSubmit={submit} data-testid="lease-gap-form">
    {gaps.map(g => <label className="v3-ops-field" key={g.contactId}>
      <span>{labels.email}{showNames ? `・${g.name}` : ""}</span>
      <input type="email" name={`email-${g.contactId}`} inputMode="email" autoComplete="off" maxLength={254} placeholder={labels.placeholder}
        value={values[g.contactId] ?? ""} onChange={event => setValues(v => ({ ...v, [g.contactId]: event.target.value }))} />
    </label>)}
    <p className="v3-ops-fail" role="alert">{failed ? labels.failed : null}</p>
    <div className="v3-ops-drawer-foot"><button type="submit" className="btn pri" disabled={saving} aria-busy={saving}>{labels.save}</button></div>
  </form>;
}

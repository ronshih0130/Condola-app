"use client";
import React, { useEffect, useRef, useState } from "react";
import { b086Copy as c } from "../../../i18n/lanes/brand-v3-b086";
import { ConfirmScreenshot } from "../m/money/screenshot";
import { screenshotProblem, uploadReportScreenshot } from "../../../lib/b086-screenshot";
export type ScreenshotState = { status: "empty" | "uploading" | "failed" | "ready"; intentId?: string };
/** R30-TEN-SHOT / R10-REPORT-SHOT. Only mounted when the server gate is ON. */
export function ScreenshotField({ leaseId, company, onState, editPaymentId, hasExisting }: {
  leaseId: string; company: string; onState: (state: ScreenshotState) => void; editPaymentId?: string; hasExisting?: boolean;
}) {
  const [file, setFile] = useState<File | null>(null), [url, setUrl] = useState("");
  const [status, setStatus] = useState<ScreenshotState["status"]>("empty");
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null), active = useRef<AbortController | null>(null), requestId = useRef("");
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!file) return;
    const preview = URL.createObjectURL(file); setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  async function upload(chosen: File) {
    active.current?.abort();
    const controller = new AbortController(); active.current = controller;
    setStatus("uploading"); setError(null); onState({ status: "uploading" });
    try {
      const intentId = await uploadReportScreenshot(chosen, leaseId, requestId.current, controller.signal, editPaymentId);
      if (controller.signal.aborted) return;
      setStatus("ready"); onState({ status: "ready", intentId });
    } catch {
      if (controller.signal.aborted) return;
      setStatus("failed"); setError(c.failed); onState({ status: "failed" });
    }
  }
  return <div className="t-pay-field" data-testid="screenshot-field">
    <span>{c.label}</span>
    <input ref={picker} type="file" hidden accept="image/jpeg,image/png,image/webp" aria-label={c.choose} onChange={event => {
      const chosen = event.currentTarget.files?.[0]; event.currentTarget.value = "";
      if (!chosen) return;
      const problem = screenshotProblem(chosen);
      if (problem) { setError(c[problem]); return; }
      setFile(chosen); requestId.current = crypto.randomUUID(); void upload(chosen);
    }} />
    {file ? <div style={{ display: "flex", alignItems: "center", gap: ".7em" }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {url && <img src={url} alt={c.thumbnail} style={{ width: "4.2em", height: "7em", flex: "none", objectFit: "contain", borderRadius: 6 }} />}
      <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>{file.name}<br />
        {status === "uploading" ? <span role="status">{c.uploading}</span> : null}
        {status === "uploading" ? null : <button type="button" className="t-pay-text" onClick={() => picker.current?.click()}>{c.replace}</button>}
      </div>
    </div> : editPaymentId && hasExisting ? <div style={{ display: "flex", alignItems: "center", gap: ".7em" }}>
      <ConfirmScreenshot paymentId={editPaymentId} view="own" />
      <button type="button" className="t-pay-text" onClick={() => picker.current?.click()}>{c.replace}</button>
    </div> : <button type="button" className="t-pay-outline" style={{ alignSelf: "flex-start" }} onClick={() => picker.current?.click()}>{c.choose}</button>}
    {error && <small className="t-pay-err" role="alert">{error}</small>}
    {status === "failed" && file && <button type="button" className="t-pay-text" onClick={() => void upload(file)}>{c.retryUpload}</button>}
    <small>{c.help.replace("{company}", company)}</small>
  </div>;
}

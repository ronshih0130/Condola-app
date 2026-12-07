# J3.2 S2c A — monthly bill generation (MGT-169-AC6 amended, AC7–8)

The complete preview retains its planner digest. Only ready leases with ready charge parts are submitted. The action requires current consent, session, brand_v3, billing_previews, monthly_rent_posting and full_bill_v1; the preview's existing session/permission guard and the SQL gateway recheck authority. One service transaction per lease calls the existing writer; no tenant messages are sent. Request IDs are UUIDs derived from SHA-256 over a versioned tuple (org, month, lease, digest). Retries reuse the original digest and ID, never silently accept a changed preview.

A successful issue/replay converts the preview row to generated (the digest pins its amounts). An already-issued response is reconciled against the authoritative preview to avoid reporting a stale amount. Design hub #332 (applies to S2c and MGT-169 rent-only): only a ready row with a failed generate attempt in this visit gets the danger tag 未產生, its failure reason, and total —. Other ready rows in part mode show their preview amounts and total, with neither tag nor reason; unsupported rows remain unchanged. The part lead counts all still-missing ready entries, and the total row counts generated bills only. Show partHint and 再試一次 only when a visit-local failure exists; otherwise use 產生 {month} 月帳單. Both buttons submit exactly the still-missing ready entries, retaining the original digest for failed rows.

If the S2c action rejects before returning per-lease results, preserve the previous view and treat every submitted entry as an error, retaining its original digest for retry. Next.js redirect/notFound control flow still propagates.

| Writer code | Approved zh-TW message |
|---|---|
| rejected_conflict | 狀態已變更，請重新整理。 |
| rejected_disabled (Design 12/06: setup changed after the preview) | 狀態已變更，請重新整理。 |
| unexpected error | 沒有存成功，請再試一次。 |
| unsupported with a planner reason | Existing B-008 or J3.2 reason (verbatim dictionary) |
| rejected_invalid / unsupported without reason / unknown code | 沒有存成功，請再試一次。 (generic fallback; no dedicated approved wording; the writer code is logged server-side) |

All AC7 UI strings are already in the MGT-169 lane; no new copy is required. Unknown future planner reasons likewise use the generic approved failure line and need design review.

Planner reason mapping (the existing zh-TW dictionary entries used for writer `unsupported`):

| Code | Approved message |
|---|---|
| end_unknown | 租約已結束，但未填寫結束日期。請先在租約補上。 |
| move_out_unconfirmed | 預定退租日已過，尚未確認退租。請先在租約確認。 |
| electricity_after_lease_end | 租約已結束，尚有未列帳的電費，請在退租結算處理。 |
| currency_mismatch | 此租約的幣別與既有帳單不同，無法一起產生。 |
| voided_month | 本月帳單已作廢或轉呆帳，此次不會重新產生。 |
| unsupported_currency | 目前僅支援新台幣帳單。 |
| stale_basis | 此租約的第一期計算方式已變更，請先確認租約設定。 |
| amount_out_of_range | 金額超出系統可處理的範圍，請確認租約金額。 |
| date_conflict | 租約日期彼此衝突。 |
| payer_unusable | 此帳單對象目前無法供本次核對使用。 |
| payer_missing | 此租約沒有指定帳單對象。 |
| payer_ambiguous | 此租約指定了多位帳單對象。 |
| historical_period_unknown | 既有租金紀錄沒有可確認的服務期間。 |
| coverage_conflict | 既有租金紀錄與本月期間重疊或衝突。 |
| unsupported_frequency | 此租金週期尚未支援每月核對。 |
| invalid_currency_config | 幣別顯示設定無法使用或無效。 |
| zero_rent | 已儲存的租金金額為零。 |
| invalid_rent | 已儲存的租金金額無效。 |
| due_day_unavailable | 無法確定本月繳費日。 |

Other existing B-008 reason keys also reuse their dictionary entries; any unrecognized code uses the generic line, not the raw code.

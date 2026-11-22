import { IMPORT_MAX_ROWS, IMPORT_PREVIEW_BATCH, type ImportIssue, type ImportRequestRow } from "../server/owner-import";
import { headerSignature, proposeMapping, rememberedFits, type GridMapping, type GridRow } from "./b058-import-grid";

/**
 * B-058 grid I/O steps, framework-free so they can be driven in tests (Codex r1 SHOULD 3). Every step takes the grid's
 * AbortSignal: the phone gate unmounting the grid (a viewport shrinking below 64em) aborts it, which cancels the
 * outstanding fetch and stops any further batch or step. Nothing here calls a model or any non-Condola endpoint.
 */
export type PostPreview = (rows: ImportRequestRow[], signal: AbortSignal) => Promise<ImportIssue[]>;

/** Server preview verdicts for rows, IMPORT_PREVIEW_BATCH at a time; null when aborted (nothing is applied). */
export async function previewInBatches(rows: readonly GridRow[], post: PostPreview, signal: AbortSignal): Promise<Map<string, ImportIssue[]> | null> {
  const found = new Map<string, ImportIssue[]>();
  for (let offset = 0; offset < rows.length; offset += IMPORT_PREVIEW_BATCH) {
    if (signal.aborted) return null;
    const batch = rows.slice(offset, offset + IMPORT_PREVIEW_BATCH);
    const issues = await post(batch.map(row => row.request), signal);
    if (signal.aborted) return null;
    for (const row of batch) found.set(row.key, issues.filter(issue => issue.line === row.line));
  }
  return signal.aborted ? null : found;
}

export type ReadSheet = (name: string, bytes: Uint8Array) => Promise<{ rows: string[][]; rowNumbers: number[] }>;
export type LookupMapping = (signature: string, signal: AbortSignal) => Promise<unknown>;
export type LoadedGrid = { fileName: string; source: string[][]; rowNumbers: number[]; signature: string; mapping: GridMapping; pending: boolean[] };
export type LoadOutcome =
  | { kind: "aborted" }
  | { kind: "error"; notice?: { key: string; vars?: Record<string, number> } }
  | { kind: "grid"; loaded: LoadedGrid };

const isSpreadsheet = (name: string) => /\.(csv|xlsx)$/i.test(name);

/**
 * imp-loading → imp-grid or imp-error (AC11). Screenshots and PDF need OCR, a model call that stays release-blocked
 * (PLT-42): they are the read failure, file kept. A remembered mapping (AC10) replaces the proposal only when it fits.
 */
export async function loadGridFile(file: { name: string; arrayBuffer(): Promise<ArrayBuffer> }, deps: { read: ReadSheet; lookup: LookupMapping },
  signal: AbortSignal): Promise<LoadOutcome> {
  if (!isSpreadsheet(file.name)) return { kind: "error" };
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (signal.aborted) return { kind: "aborted" };
    const read = await deps.read(file.name, bytes);
    if (signal.aborted) return { kind: "aborted" };
    if (read.rows.length < 2) return { kind: "error", notice: { key: "im_empty" } };
    if (read.rows.length - 1 > IMPORT_MAX_ROWS) return { kind: "error", notice: { key: "im_too_many", vars: { n: read.rows.length - 1, max: IMPORT_MAX_ROWS } } };
    const headers = read.rows[0] ?? [];
    const signature = await headerSignature(headers);
    if (signal.aborted) return { kind: "aborted" };
    const proposal = proposeMapping(headers);
    let remembered: unknown = null;
    try { remembered = await deps.lookup(signature, signal); } catch { remembered = null; }
    if (signal.aborted) return { kind: "aborted" };
    const fits = rememberedFits(remembered, headers);
    return { kind: "grid", loaded: {
      fileName: file.name, source: read.rows, rowNumbers: read.rowNumbers, signature,
      mapping: fits ?? proposal.mapping, pending: fits ? headers.map(() => false) : proposal.pending,
    } };
  } catch {
    return signal.aborted ? { kind: "aborted" } : { kind: "error" };
  }
}

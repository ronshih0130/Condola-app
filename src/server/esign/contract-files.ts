/**
 * The two files of a contract version. They are by far the largest thing the database holds for a lease, and most steps
 * need only what the version's row says about them, so loading a version never brings a file along. A step that delivers,
 * stamps or compares one asks for it here, by name, after it has been admitted and holds the version's lock, in the same
 * transaction. There is no empty answer: a file that isn't there is an error. Whether a version is finished is the
 * database's answer (`final_pdf_bytes IS NOT NULL`), never a file that was not read.
 */
import { PDFDocument } from "pdf-lib";
import type { Connection } from "./repo";

async function file(c: Connection, sql: string, caseId: string, versionId: string): Promise<Buffer> {
  const row = (await c.query<{ file: Buffer }>(sql, [caseId, versionId])).rows[0];
  if (!row) throw new Error("Contract file missing");
  return row.file;
}

/** What the parties were sent and read. */
export function originalFile(c: Connection, caseId: string, versionId: string) {
  return file(c, "SELECT pdf_bytes AS file FROM esign_versions WHERE case_id=$1 AND id=$2", caseId, versionId);
}

/** The same with every signature on it; only a finished version has one. */
export function signedFile(c: Connection, caseId: string, versionId: string) {
  return file(c, `SELECT final_pdf_bytes AS file FROM esign_versions
    WHERE case_id=$1 AND id=$2 AND final_pdf_bytes IS NOT NULL`, caseId, versionId);
}

/** Refuses a file that isn't a readable PDF. */
export async function pageCount(bytes: Uint8Array) {
  return (await PDFDocument.load(bytes)).getPageCount();
}

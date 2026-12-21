import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("F03 photo URL and byte access writes are awaited before response", () => {
  const source = readFileSync(new URL("./id-docs.ts", import.meta.url), "utf8");
  const issue = source.slice(source.indexOf("async function issuePhotoUrlsForCaller"), source.indexOf("export async function issuePhotoUrls("));
  const serve = source.slice(source.indexOf("export async function serveSignedPhoto"), source.indexOf("export async function openSignedPhoto"));
  for (const path of [issue, serve]) {
    assert.ok(path.includes("await client.query(`SELECT id_photo_record"), "F03 photo audit is not awaited before response");
    assert.doesNotMatch(path, /withDeferredClient|\bdefer\(/);
  }
});

test("F02 photo acknowledgement is checked before reading request bytes and staging", () => {
  const route = readFileSync(new URL("../app/api/id-documents/photo/route.ts", import.meta.url), "utf8");
  const source = readFileSync(new URL("./id-docs.ts", import.meta.url), "utf8");
  const store = source.slice(source.indexOf("export async function storeIdPhoto"), source.indexOf("export async function abandonIdUpload"));
  const routeCheck = route.indexOf("await requireIdUploadAcknowledgement(session, leaseId)");
  const storageCheck = store.indexOf("await requireIdUploadAcknowledgementOn(");
  assert.ok(routeCheck >= 0 && routeCheck < route.indexOf("await request.arrayBuffer()"), "F02 photo body is read before acknowledgement");
  assert.ok(storageCheck >= 0 && storageCheck < store.indexOf("await writeUploadSlot"), "F02 photo is staged before acknowledgement");
});

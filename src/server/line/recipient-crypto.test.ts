import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { decryptRecipient, encryptRecipient } from "./recipient-crypto";

const env = { LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const binding = { providerId: "synthetic-provider", providerUserHash: randomBytes(32).toString("hex") };
const subject = () => "U" + randomBytes(16).toString("hex");

test("B137 AES-GCM round trip uses fresh IVs and no plaintext", async () => {
  const raw = subject();
  const sealed = await encryptRecipient(raw, binding, env);
  assert.equal(typeof sealed === "string" && /^v1:[A-Za-z0-9_-]{82}$/.test(sealed), true);
  assert.equal(sealed !== raw, true);
  assert.equal(await decryptRecipient(sealed!, binding, env) === raw, true);
  assert.equal(await encryptRecipient(raw, binding, env) !== sealed, true);
});
test("B137 wrong provider or hash AAD resolves null", async () => {
  const sealed = await encryptRecipient(subject(), binding, env);
  assert.equal(await decryptRecipient(sealed!, { ...binding, providerId: "other-provider" }, env) === null, true);
  assert.equal(await decryptRecipient(sealed!, { ...binding, providerUserHash: randomBytes(32).toString("hex") }, env) === null, true);
});
test("B137 missing or invalid key fails closed", async () => {
  const raw = subject(), sealed = await encryptRecipient(raw, binding, env);
  for (const invalid of [{}, { LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(31).toString("base64") }, { LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("hex") }]) {
    assert.equal(await encryptRecipient(raw, binding, invalid) === null, true);
    assert.equal(await decryptRecipient(sealed!, binding, invalid) === null, true);
  }
  assert.equal(await encryptRecipient("invalid", binding, env) === null, true);
  assert.equal(await decryptRecipient(sealed!, binding, { LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") }) === null, true);
});
test("B137 tampered ciphertext resolves null", async () => {
  const sealed = await encryptRecipient(subject(), binding, env);
  assert.ok(sealed !== null);
  const payload = Buffer.from(sealed.slice(3), "base64url");
  payload[12] ^= 1;
  assert.equal(await decryptRecipient("v1:" + payload.toString("base64url"), binding, env) === null, true);
});

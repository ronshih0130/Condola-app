import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("QR and regenerate never replace the copy button label", () => {
  const source = readFileSync("src/components/v3/m/invite-card.tsx", "utf8");
  assert.match(source, /busy === "copy" \? t\("i_portal_issuing"\) : c\.copy/, "QR shares copy pending label");
  assert.match(source, /setBusy\(rotate \? "regenerate" : clipboard \? "copy" : "qr"\)/);
  assert.match(source, /aria-busy=\{busy === "qr" \|\| undefined\}/);
  assert.match(source, /qrDialog\.current\?\.showModal\(\)/);
});

test("native invite modal restores centering after CSS reset", () => {
  const css = readFileSync("public/brand/v3/invite-card.css", "utf8");
  const rule = /\.v3-invite-dialog\s*\{([^}]+)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /margin:\s*auto;/, "Invite dialog has no centering margin");
  assert.match(rule, /inset:\s*0;/);
});

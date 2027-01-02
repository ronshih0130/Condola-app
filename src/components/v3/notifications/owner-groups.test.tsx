import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OWNER_STOP } from "../../../server/line/owner-group/respond";
import { ownerGroupCopy, ownerGroupOwnCopy } from "../../../i18n/lanes/line-owner-group";
import type { OwnerGroupOwn } from "../../../server/owner-group-own";
import { OwnerGroupsOwn } from "./owner-groups";

test("PLT-60 the owner's section: which group, which homes, who sees it, and one press; without a group nothing", () => {
  assert.deepEqual(Object.keys(ownerGroupOwnCopy["zh-TW"]), Object.keys(ownerGroupOwnCopy.en)); assert.equal(ownerGroupOwnCopy["zh-TW"].stop, OWNER_STOP, "the button reads as the sentence in the group"); assert.ok(ownerGroupCopy.stopped.includes("「通知」"));
  for (const locale of ["zh-TW", "en"] as const) for (const v4 of [false, true]) {
    const c = ownerGroupOwnCopy[locale], text = (words: string) => words.replaceAll("'", "&#x27;"), draw = (initial: OwnerGroupOwn[]) => renderToStaticMarkup(<OwnerGroupsOwn locale={locale} v4={v4} org="org" account="account" initial={initial} save={async () => "ok"} />);
    assert.equal(draw([]), "");
    const on = draw([{ id: "private-id", name: "範例 $& 群組", stopped: false, homes: ["甲 $1 宅", "乙宅"] }]); for (const words of ["範例 $&amp; 群組", "甲 $1 宅", "乙宅", c.shared, c.stop]) assert.ok(on.includes(text(words)), words); assert.ok(!on.includes(c.resume)); assert.doesNotMatch(on, /private-id|\{homes\}/);
    assert.ok(draw([{ id: "private-id", name: null, stopped: false, homes: ["甲宅"] }]).includes(text(c.unnamed)));
    assert.ok(draw([{ id: "private-id", name: null, stopped: false, homes: [] }]).includes(text(c.resumed)), "no sentence that ends in nothing");
    const waits = draw([{ id: "private-id", name: null, stopped: false, paused: true, homes: [] }]); assert.ok(waits.includes(text(c.paused)) && waits.includes(`>${c.stop}<`) && waits.includes(`>${c.resume}<`), "they can end it for good, or say that it goes on");
    const off = draw([{ id: "private-id", name: "範例群組", stopped: true, homes: ["甲宅"] }]); assert.ok(off.includes(text(c.stopped)) && off.includes(c.resume)); assert.ok(!off.includes("甲宅") && !off.includes(`>${c.stop}<`));
  }
});

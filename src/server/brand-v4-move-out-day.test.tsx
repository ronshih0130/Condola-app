import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LeaseTermsV4 } from "../components/v4/lease";
import { MoveOutBlockedV4 } from "../components/v4/move-out-day";
import type { Mgt180Lease } from "./mgt180-lease-page";

(globalThis as { React?: typeof React }).React = React;
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>).replaceAll("<!-- -->", "");
const lease = { status: "ended", startDate: "2026-08-29", endDate: "2027-08-28", rentMinor: "950000", currency: "TWD", rentFrequency: "monthly", dueDay: 5, depositMinor: "1900000", movedOutOn: "2026-12-20", moveOut: { act: true } } as unknown as Mgt180Lease;
const terms = (note?: React.ReactNode) => html(<LeaseTermsV4 id="L" lease={lease} lessor="屋主吳國華" room={{ label: "406", href: "/r" }} edit={false} locked={false} depositTab note={note} />);

test("the day can't change any more: the reason stands above the terms and 更正 is gone", () => {
  assert.match(terms(), /更正/);
  const sent = terms(<MoveOutBlockedV4 blocked={{ by: "settlement" }} />);
  assert.match(sent, /退租結算已送出，因此無法更改搬離日。[\s\S]*<dl/);
  assert.match(sent, /2026\/12\/20/);
  assert.doesNotMatch(sent, /更正/);
  assert.match(html(<MoveOutBlockedV4 blocked={{ by: "renewal", leaseId: "n" }} />), /請先處理續約租約。 <a class="b4-lk" href="\/m\/leases\/n">查看續約租約<\/a>/);
});

test("only 4.0 opens the panel, and never beside another form of the terms", () => {
  const page = readFileSync("src/components/v3/m/leases/mgt180-page.tsx", "utf8");
  assert.match(page, /const dayForm = v4 && !askAdmin && !editing \? lease\.moveOut\?\.form : undefined;/);
  assert.match(page, /lease\.moveOut\?\.form \? v4 \? undefined : <MoveOutForm key/);
  assert.equal(page.match(/<MoveOutDayV4 /g)?.length, 1);
});

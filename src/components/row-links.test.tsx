import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Link from "./link";
import { LinkedRows } from "./row-links";
import { PropertiesListView } from "./v3/m/properties/list";
import { LeasesView } from "./v3/m/leases/leases";
import { WideRepairsTable } from "./v3/m/tickets/wide-repairs";

// Use Next's bundled HTML parser for closest/querySelector on the rendered markup.
// Supply only the DOM effects it lacks (selection and click dispatch).
const { parse } = createRequire(import.meta.url)("next/dist/compiled/node-html-parser") as {
  parse(html: string): HTMLElement;
};
type Click = React.MouseEvent<HTMLTableSectionElement>;
function fixture(children: React.ReactNode) {
  const body = LinkedRows({ children });
  const html = renderToStaticMarkup(<div tabIndex={0}><table>{body}</table></div>);
  const root = parse(html);
  const currentTarget = root.querySelector("tbody")!;
  const clicks: string[] = [];
  const focused: string[] = [];
  let selected = false;
  function click(target: Element, overrides: Partial<Click> = {}) {
    body.props.onClick({ target, currentTarget, button: 0, ...overrides } as Click);
  }
  for (const row of root.querySelectorAll("tr")) {
    Object.defineProperty(row, "ownerDocument", { value: { getSelection: () => ({ isCollapsed: !selected }) } });
  }
  for (const a of root.querySelectorAll("a")) {
    a.focus = () => { focused.push(a.getAttribute("href")!); };
    a.click = () => {
      clicks.push(a.getAttribute("href")!);
      click(a); // bubbles through the same handler
    };
  }
  return { html, root, clicks, focused, select: () => { selected = true; },
    fire: (selector: string, event?: Partial<Click>) => click(root.querySelector(selector)!, event) };
}

test("MGT-05: one native primary link, no extra tab stop, only the clicked row forwards once", () => {
  const { html, root, clicks, focused, fire } = fixture(<>
    <tr><td><Link className="hit" href="/first">First</Link></td><td><b>Detail</b></td></tr>
    <tr><td><i>Other</i></td><td><Link data-row-link="" href="/second">Second</Link></td></tr>
    <tr><td><small>Empty</small></td></tr>
    <tr><td><em>Action only</em><Link href="/action">Action</Link></td></tr>
  </>);
  assert.equal(root.querySelectorAll("tr:first-child a[href]").length, 1);
  assert.equal(root.querySelectorAll("tr:nth-child(2) a[href]").length, 1);
  assert.doesNotMatch(html, /<tr [^>]*(tabindex|role)=|<a[^>]*><(?:button|a)\b/i);
  fire("b"); fire("i"); fire("small"); fire("em"); fire("tbody");
  assert.deepEqual(clicks, ["/first", "/second"]);
  assert.deepEqual(focused, clicks, "the link holds focus before a drawer opens, so closing returns to it");
});

test("MGT-05: interactive descendants, separate actions, tooltip triggers and nested tables stay independent", () => {
  const { root, clicks, fire } = fixture(<tr><td>
    <Link className="hit" href="/main"><b>Main</b></Link>
    <Link href="/other"><i>Other</i></Link><button><strong>Button</strong></button>
    <input/><select/><textarea/><label><span>Label</span></label><details><summary><u>More</u></summary></details>
    <menu><li>Item</li></menu><span contentEditable suppressContentEditableWarning><em/></span><span role="menu"><small/></span>
    <span tabIndex={0}><sup/></span><dialog open><img alt=""/></dialog><div role="dialog"><q/></div><table><tbody><tr><td><s/></td></tr></tbody></table>
  </td></tr>);
  for (const selector of ["b","i","strong","input","select","textarea","label span","u","li","em","small","sup","dialog","img","q","s"]) fire(selector);
  assert.deepEqual(clicks, []);
  root.querySelectorAll("a")[1].click();
  assert.deepEqual(clicks, ["/other"]);
});

test("MGT-05: cancelled, modified, middle/secondary and selection-ending clicks never navigate", () => {
  const { clicks, fire, select } = fixture(<tr><td><Link className="hit" href="/item">Item</Link></td></tr>);
  for (const event of [{ defaultPrevented:true }, { metaKey:true }, { ctrlKey:true }, { shiftKey:true },
    { altKey:true }, { button:1 }, { button:2 }, { button:3 }]) fire("td", event);
  select();
  fire("td");
  assert.deepEqual(clicks, []);
});

test("MGT-113 / MGT-116: real lease and ticket rows delegate to their sole scroll-preserving drawer Link", () => {
  const lease = LeasesView({ locale:"zh-TW", ops:true, params:{}, data:{
    state:"ready", q:"", page:1, total:1, filteredCount:1, lastPage:1, hasNext:false,
    rows:[{ id:"sample", tenant:"Sample", place:"Unit", status:"active", endDate:null, endingSoon:false }],
  }});
  const repair = WideRepairsTable({ params:{}, data:{
    state:"ready", filter:"default", open:1, cancelled:0, canCreate:true, canDispatch:true, notice:false,
    rows:[{ id:"sample", number:"1", title:"Repair", place:"Unit", status:"assigned", bucket:"progress",
      handler:"Team", reportedDate:"2026-11-20", today:"2026-11-25", waitingDays:5, ownerApproval:"pending" }],
  }});
  for (const [view, query] of [[lease, "lease=sample"], [repair, "ticket=sample"]] as const) {
    const links: React.ComponentProps<typeof Link>[] = [];
    let bodies = 0;
    function visit(node: React.ReactNode) {
      React.Children.forEach(node, child => {
        if (!React.isValidElement<React.ComponentProps<typeof Link>>(child)) return;
        if (child.type === Link && "data-row-link" in child.props) links.push(child.props);
        if (child.type === LinkedRows) {
          bodies++;
          const { root, clicks, fire } = fixture(child.props.children);
          assert.equal(root.querySelectorAll("tbody a").length, 1);
          fire("strong");
          assert.ok(clicks[0]?.includes(query));
          assert.equal(clicks.length, 1);
        }
        visit(child.props.children);
      });
    }
    visit(view);
    assert.equal(bodies, 1);
    assert.equal(links.length, 1);
    assert.equal(links[0].scroll, false);
    assert.equal(Link(links[0]).props.prefetch, false);
  }
});

test("MGT-05 / MGT-112: create stays outside the delegated property list and each row has one action", () => {
  const rows = ["first", "second"].map(id => ({
    id, name:id, address:"", occupied:1, rooms:1, endingSoon:false,
  }));
  const root = parse(renderToStaticMarkup(<PropertiesListView locale="zh-TW" params={{}}
    actions={{ canCreate:true, canImport:false, emptyAction:null }}
    data={{ state:"ready", q:"", page:1, hasNext:false, total:2, totals:{ occupied:2, rooms:2 }, rows }}/>));
  const create = root.querySelector('a[href="/m/properties/new"]');
  assert.ok(create && !create.closest("tbody"));
  const rendered = root.querySelectorAll("tbody tr");
  assert.equal(rendered.length, rows.length);
  rendered.forEach((row, index) => {
    assert.equal(row.querySelectorAll("a").length, 1);
    assert.equal(row.querySelector("a[data-row-link]")?.getAttribute("href"), "/m/properties/" + rows[index].id);
    assert.ok(!row.hasAttribute("role") && !row.hasAttribute("tabindex"));
  });
});

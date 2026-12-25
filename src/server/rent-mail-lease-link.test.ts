import assert from "node:assert/strict";
import test from "node:test";
import { renderB136RentMail, type B136MailContext } from "./b136-rent-mail";

const A = "00000000-0000-4000-8000-0000000000a1";
test("TEN-64-AC7: the reminder Email's link names the lease; the text is the same", () => {
  const context: B136MailContext = { kind: "rent_overdue", email: "tenant@example.test", locale: "zh-TW", name: "示範租客", company: "示範物業", companyEmail: "office@example.test", companyPhone: null,
    dueDate: "2026-12-05", periodStart: "2026-12-01", balanceMinor: "600000", currency: "TWD", address: "示範大樓", unitLabel: "2F", roomLabel: "A" };
  for (const locale of ["zh-TW", "en"]) for (const kind of ["rent_due", "rent_overdue"]) {
    const before = renderB136RentMail({ ...context, locale, kind }, "https://example.test")!, after = renderB136RentMail({ ...context, locale, kind, leaseId: A }, "https://example.test")!;
    const url = `https://example.test/t/pay?lease=${A}&via=n`;
    assert.equal(after.path, `/t/pay?lease=${A}&via=n`); assert.ok(after.text.includes(url)); assert.ok(after.html.includes(url.replace("&", "&amp;")));
    assert.equal(after.text.replace(url, "https://example.test/t/pay"), before.text);
    assert.equal(after.html.replaceAll(url.replace("&", "&amp;"), "https://example.test/t/pay"), before.html);
    assert.equal(after.subject, before.subject);
  }
  // TEN-68-AC1: and the bill, once the database gives it; before that, the lease alone.
  const B = "00000000-0000-4000-8000-0000000000b1", bill = renderB136RentMail({ ...context, leaseId: A, invoiceId: B }, "https://example.test")!;
  assert.equal(bill.path, `/t/pay?lease=${A}&via=n&invoice=${B}`); assert.ok(bill.text.includes(`https://example.test${bill.path}`));
  assert.equal(renderB136RentMail({ ...context, leaseId: A, invoiceId: "x" }, "https://example.test")!.path, `/t/pay?lease=${A}&via=n`);
  assert.equal(renderB136RentMail({ ...context, invoiceId: B }, "https://example.test")!.path, "/t/pay");
  assert.equal(renderB136RentMail({ ...context, leaseId: "not an id" }, "https://example.test")!.path, "/t/pay");
});

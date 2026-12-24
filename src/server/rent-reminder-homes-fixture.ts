import { randomUUID } from "node:crypto";
import { Client, type QueryResult } from "pg";
import { ORG_ID, USERS } from "./ids";

/** Homes with a rent bill on a reminder day, for the tests of the reminder job. On a cloned database after resetAndSeed. */
export type Home = { lease: string; invoice: string; contacts: string[] };
export function rentReminderHomes(q: (sql: string, values?: unknown[]) => Promise<QueryResult>, url: () => string) {
  const setting = (key: string, value: unknown) =>
    q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
  /** For these companies; the setting names no other. */
  async function remindersOn(orgs: string[] = [ORG_ID]) {
    await q("UPDATE invoices SET due_date=due_date-400 WHERE due_date > now()::date-60"); // No seeded bill is near a reminder day.
    const listed = { enabled: true, allowed_org_ids: orgs };
    for (const key of ["notification_delivery_v2", "handoff_notifications_v3", "rent_reminder_mail", "notification_center_v2"]) await setting(key, listed);
    await setting("rent_reminders_v2", { enabled: false, allowed_org_ids: [] });
    await q(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"notification_delivery_v2":true,"handoff_notifications_v3":true,"notification_center_v2":true,"rent_reminders_v2":false}' WHERE id=ANY($1::uuid[])`, [orgs]);
    for (const [type, offset] of [["rent_due", -3], ["rent_overdue", 1]]) {
      await q(`INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) SELECT o,$2,ARRAY[$3::smallint],'{email}',true FROM unnest($1::uuid[]) o
        ON CONFLICT(org_id,event_type) DO UPDATE SET offsets_days=excluded.offsets_days,channels=excluded.channels,is_enabled=true`, [orgs, type, offset]);
    }
  }

  /** Rows only, without what the app adds to them (documents, notices, money postings). */
  async function plain(tables: string[], work: () => Promise<unknown>) {
    for (const table of tables) await q(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    try { await work(); } finally { for (const table of tables) await q(`ALTER TABLE ${table} ENABLE TRIGGER USER`); }
  }
  const columns = async (table: string) => (await q(`SELECT string_agg('n.'||quote_ident(column_name),',' ORDER BY ordinal_position) n, string_agg(quote_ident(column_name),',' ORDER BY ordinal_position) c
    FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND is_generated='NEVER'`, [table])).rows[0] as { n: string; c: string };
  /** `count` homes of a company, each with its own lease, joined tenants (one, or two on every third) and a bill due in `days`. */
  async function homes(count: number, days: number, org = ORG_ID): Promise<Home[]> {
    const from = (await q(`SELECT l.id::text lease,l.unit_id::text unit,lp.contact_id::text contact FROM leases l JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
      JOIN contacts c ON c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active'`, [org, org === ORG_ID ? USERS.tenant2 : USERS.tenant])).rows[0] as { lease: string; unit: string; contact: string };
    const copy = async (table: string, id: string, change: Record<string, unknown>) => {
      const { n, c } = await columns(table);
      await q(`INSERT INTO ${table}(${c}) SELECT ${n} FROM ${table} s,LATERAL jsonb_populate_record(s,$2::jsonb) n WHERE s.id=$1`, [id, JSON.stringify(change)]);
    };
    const made: Home[] = [];
    for (let i = 0; i < count; i++) {
      const unit = randomUUID(), lease = randomUUID(), contacts: string[] = [];
      await plain(["units", "leases", "contacts", "lease_parties"], async () => {
        await copy("units", from.unit, { id: unit, label: `Synthetic ${unit}`, rental_mode: "whole_unit" });
        await copy("leases", from.lease, { id: lease, unit_id: unit, target_unit_id: unit, target_room_id: null, idempotency_key: null });
        for (const role of i % 3 === 2 ? ["primary", "co_tenant"] : ["primary"]) {
          const contact = randomUUID(), user = randomUUID();
          await q("INSERT INTO auth.users(id,email,last_sign_in_at) VALUES($1,$2,now())", [user, `${user}@example.invalid`]);
          await copy("contacts", from.contact, { id: contact, user_id: user, email: `${contact}@example.invalid`, line_user_id: null, locale: "zh-TW" });
          await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [org, lease, contact, role]);
          contacts.push(contact);
        }
      });
      const invoice = (await q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
        SELECT l.org_id,l.property_id,l.id,$2,'TWD',(now() AT TIME ZONE o.timezone)::date+$3::int,'2026-04-01','2026-04-30','open','one_off'
        FROM leases l JOIN organizations o ON o.id=l.org_id WHERE l.id=$1 RETURNING id::text`, [lease, randomUUID(), days])).rows[0].id as string;
      await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',1850000,1850000)", [org, invoice]);
      made.push({ lease, invoice, contacts });
    }
    return made;
  }
  /** Until every other connection to this database is gone: it has finished its work and handed in its counts. */
  async function alone() {
    for (let tries = 0; tries < 1200; tries++) {
      if (!(await q("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()")).rowCount) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("a connection stays open");
  }
  /** The calls that `work` makes on connections of its own, by name of the function. */
  async function calls(work: (client: Client) => Promise<unknown>) {
    const read = async () => new Map((await q("SELECT funcname,sum(calls)::int n FROM pg_stat_user_functions WHERE schemaname='app' GROUP BY 1")).rows.map(row => [row.funcname as string, row.n as number]));
    await alone();
    const before = await read(), client = new Client({ connectionString: url() });
    await client.connect();
    try { await work(client); } finally { await client.end(); }
    await alone();
    const after = await read();
    return (name: string) => (after.get(name) ?? 0) - (before.get(name) ?? 0);
  }
  return { setting, remindersOn, plain, homes, alone, calls };
}

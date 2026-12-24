// Test data only: the people who sign are parties of the lease or the home, as in the app.
import type { Client, QueryResultRow } from "pg";

type Ask = <T extends QueryResultRow>(sql: string, values: unknown[]) => Promise<{ rows: T[] }>;
/** Makes each user an owner of the lease's home, or a tenant on the lease, with the contact they have or a new one. */
export async function joinSigners(db: Client | Ask, lease: string, users: { owner?: string[]; tenant?: string[] }) {
  const ask: Ask = typeof db === "function" ? db : (sql, values) => db.query(sql, values);
  const { org, property } = (await ask<{ org: string; property: string }>("SELECT org_id::text AS org,property_id::text AS property FROM leases WHERE id=$1", [lease])).rows[0];
  for (const role of ["owner", "tenant"] as const) for (const user of users[role] ?? []) {
    const contact = (await ask<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2", [org, user])).rows[0]?.id
      ?? (await ask<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_owner,is_tenant,display_name) VALUES($1,$2,$3,$4,'Synthetic signer') RETURNING id::text", [org, user, role === "owner", role === "tenant"])).rows[0].id;
    if (role === "owner") await ask("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01') ON CONFLICT DO NOTHING", [org, property, contact]);
    else await ask("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant') ON CONFLICT DO NOTHING", [org, lease, contact]);
  }
}

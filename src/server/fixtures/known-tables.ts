// What a database knows about its tables when a company's rows come in. It counts each table by itself, whenever it gets to it, so that some tables
// have their numbers from a much smaller time and others have none. A test sets each of these states itself: its database is a copy of one that
// other tests have used, and what that one happened to know came along.
import type { Client } from "pg";

/** The tables every single question of the access rules reads: as many questions as rows, but how much one of them reads follows the company's place
 * in a table of a few rows. Counts of rows leave them out. */
export const ASKED_BY_EVERY_ROW = ["platform_settings", "organizations", "org_members"];

/** Nothing, everything, homes and their owners (what brought back every home of a company for every owner), only one table, and all but one. */
export const knownStates = (all: readonly string[]): [about: string, tables: readonly string[]][] => [["no table", []], ["every table", all], ["homes and their owners", ["properties", "property_owners"]],
  ...all.map((t): [string, string[]] => [`only ${t}`, [t]]), ...all.map((t): [string, string[]] => [`all but ${t}`, all.filter((x) => x !== t)])];

/** For `first` of `tx`, as the owner of the tables; the transaction has to be rolled back. Of `all`, only `tables` keep their numbers from when they
 * were last counted. */
export async function knowsOnly(client: Pick<Client, "query">, all: readonly string[], tables: readonly string[]) {
  const rest = all.filter((t) => !tables.includes(t));
  await client.query("DELETE FROM pg_statistic WHERE starelid=ANY($1::text[]::regclass[])", [rest]);
  await client.query("UPDATE pg_class SET reltuples=-1,relpages=0 WHERE oid=ANY($1::text[]::regclass[])", [rest]);
}

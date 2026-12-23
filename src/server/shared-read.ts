import type { Client } from "pg";
import { FlowError, logServerError, sqlStateForLog } from "./errors";
import type { PageTransaction } from "./page-connection";

type Open<P> = { client: Client; prepared: P; startedAt: number; settings: ReadSettings; end: (error?: unknown) => void; done: Promise<void> };
/** What a list's statement runs under: its time limit, and a planner hint one of them needs. */
export type ReadSettings = { limit: "2s" | "5s"; seqscan: "on" | "off" };
/**
 * One list: one statement that returns exactly one row.
 * `ask` decides from the permission answers of the transaction it will run in. When it throws, nothing is sent.
 */
export type Ask<P, T> = ReadSettings & {
  ask: (prepared: P) => { sql: string; values: unknown[] };
  from: (row: never, prepared: P) => T;
  /** The latest start of this list, when it differs from the load's. */
  by?: number;
};
type Asks<P, T> = { [K in keyof T]?: Ask<P, T[K]> };
export type Answers<T> = { [K in keyof T]?: PromiseSettledResult<T[K]> };

const rejected = (reason: unknown) => ({ status: "rejected", reason }) as const;
const sameSettings = (a: ReadSettings, b: ReadSettings) => a.limit === b.limit && a.seqscan === b.seqscan;
/** The transaction had already failed, so the database did not run this statement. */
const notRun = (error: unknown) => sqlStateForLog(error) === "25P02";

/**
 * One transaction that several reads of one page load share, one statement at a time.
 *
 * `transaction` is the unchanged txOn() or svcOn(): it sets the caller's claims, company and role, and commits or rolls
 * back. `prepare` runs first in every transaction and holds the permission answers the reads use, so they are asked in
 * the same snapshot as the rows. No read is sent before the opening statements and `prepare` have been answered without
 * an error. Nothing lives longer than the load that made this object.
 *
 * A read that fails rolls the transaction back, as it did alone, and only that read fails: the next one opens a new
 * transaction and asks `prepare` again. No savepoints, so a load where nothing fails pays for one transaction. A refusal
 * the caller decides itself (FlowError) is no database failure and leaves the transaction open.
 */
export class SharedRead<P> {
  private current?: Open<P>;
  private queue: Promise<unknown> = Promise.resolve();
  /** `settings`: what `transaction` and `prepare` leave in force for the first list. */
  constructor(private readonly transaction: (work: (on: PageTransaction) => Promise<void>) => Promise<void>,
    private readonly prepare: (client: Client) => Promise<P>, private readonly deadline: number,
    private readonly settings: ReadSettings = { limit: "2s", seqscan: "on" }) {}

  private async open(): Promise<Open<P>> {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const done = this.transaction(async ({ client, opened }) => {
        const asked = this.prepare(client);
        asked.catch(() => {}); // Awaited below, after the statements it stands behind.
        await opened();
        const prepared = await asked;
        await new Promise<void>((commit, rollBack) => {
          resolve({ client, prepared, startedAt, settings: this.settings, done, end: error => error === undefined ? commit() : rollBack(error) });
        });
      });
      done.catch(reject);
    });
  }

  private next<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Roll back, and give the error as the callers know it (mapDbError, once per failed transaction). */
  private async fail(open: Open<P>, error: unknown): Promise<unknown> {
    this.current = undefined;
    open.end(error);
    return open.done.then(() => error, mapped => mapped);
  }

  /** `deadline`: the latest start of this one read, when it differs from the load's. */
  read<T>(work: (client: Client, prepared: P) => Promise<T>, deadline = this.deadline): Promise<T> {
    return this.next(async () => {
      // Each statement has its own limit; this one keeps their sum bounded when the database is slow.
      if (Date.now() > deadline) throw new Error("Shared reads exceed the time bound");
      const open = this.current ??= await this.open();
      try { return await work(open.client, open.prepared); }
      catch (error) {
        if (error instanceof FlowError) throw error;
        throw await this.fail(open, error);
      }
    });
  }

  /**
   * Several lists, in the order given. On a pipelined connection they are sent together; otherwise one after the other.
   * Each gets its own answer. When one fails, the lists before it keep their rows and those behind it, which the database
   * did not run, are asked again in a new transaction, with its own permission answers.
   * `then`: the settings the caller's next statement will need, set along with the last list.
   */
  all<T>(asks: Asks<P, T>, then?: ReadSettings): Promise<Answers<T>> {
    return this.next(async () => {
      const answers: Answers<T> = {};
      let left = (Object.keys(asks) as (keyof T)[]).filter(key => asks[key]);
      while (left.length) {
        left = left.filter(key => {
          const late = Date.now() > (asks[key]!.by ?? this.deadline);
          if (late) answers[key] = rejected(new Error("Shared reads exceed the time bound"));
          return !late;
        });
        if (!left.length) break;
        let open: Open<P>;
        try { open = this.current ??= await this.open(); }
        catch (reason) { answers[left.shift()!] = rejected(reason); continue; }
        const { prepared } = open;
        const sending = left.flatMap(key => {
          const { ask, limit, seqscan, by = this.deadline } = asks[key]!;
          try { return [{ key, ...ask(prepared), settings: { limit, seqscan }, by }]; }
          catch (reason) { answers[key] = rejected(reason); return []; }
        });
        left = [];
        const results = await this.send(open, sending, then);
        const errors = results.flatMap((result, i) => result.status === "rejected" ? [i] : []);
        // The one that broke the transaction; the others did not run.
        const broke = errors.find(i => !notRun((results[i] as PromiseRejectedResult).reason)) ?? errors[0];
        results.forEach((result, i) => {
          const { key } = sending[i];
          if (result.status === "rejected") { if (i !== broke) left.push(key); return; }
          try { answers[key] = { status: "fulfilled", value: asks[key]!.from(result.value as never, prepared) }; }
          catch (reason) { answers[key] = rejected(reason); }
        });
        if (broke !== undefined) answers[sending[broke].key] = rejected(await this.fail(open, (results[broke] as PromiseRejectedResult).reason));
      }
      return answers;
    });
  }

  private async send(open: Open<P>, lists: { sql: string; values: unknown[]; settings: ReadSettings; by: number }[], then?: ReadSettings) {
    const results: PromiseSettledResult<unknown>[] = [];
    const sent = lists.map(({ sql, values, settings }, i) => async () => {
      const asked: Promise<unknown>[] = [];
      if (!i && !sameSettings(open.settings, settings))
        asked.push(open.client.query("SELECT set_config('statement_timeout', $1, true), set_config('enable_seqscan', $2, true)", [settings.limit, settings.seqscan]));
      const next = lists[i + 1]?.settings ?? then;
      const statement = next ? settingNext(sql, values, next, lists[i + 1] && lists[i + 1].by - open.startedAt) : { sql, values };
      asked.push(open.client.query(statement.sql, statement.values).then(({ rows }) => {
        if (!rows[0]) throw new Error("Missing shared read row");
        return rows[0];
      }));
      return (await Promise.all(asked)).at(-1);
    });
    if (open.client.pipeline) results.push(...await Promise.allSettled(sent.map(send => send())));
    else for (const send of sent) {
      const failed = results.some(result => result.status === "rejected");
      results.push(failed ? rejected(Object.assign(new Error("Not sent"), { code: "25P02" })) : (await Promise.allSettled([send()]))[0]);
    }
    if (lists.length) open.settings = then ?? lists[lists.length - 1].settings;
    return results;
  }

  /** Commit. The rows were already read; a later read opens a new transaction. */
  close(): Promise<void> {
    const next = this.queue.then(async () => {
      const open = this.current;
      this.current = undefined;
      open?.end();
      await open?.done.catch(error => logServerError("shared_read_close", error));
    });
    this.queue = next;
    return next;
  }
}

/**
 * The same one-row statement, which also sets what the statement after it runs under: no extra statement for that.
 * `startsWithin`: milliseconds after the start of the transaction. The lists behind a slow one may already have been
 * sent; one that has not started by its time gets 1 ms, so it is cut off like a list that was never asked.
 */
function settingNext(sql: string, values: unknown[], next: ReadSettings, startsWithin = 60_000): { sql: string; values: unknown[] } {
  const at = values.length;
  return { sql: `SELECT q.*, set_config('statement_timeout', CASE WHEN clock_timestamp() > now() + $${at + 1}::float8 * interval '1 millisecond' THEN '1' ELSE $${at + 2} END, true),
  set_config('enable_seqscan', $${at + 3}, true) FROM (${sql}) q`, values: [...values, startsWithin, next.limit, next.seqscan] };
}

import type { Client } from "pg";
import { FlowError, logServerError } from "./errors";

type Open<P> = { client: Client; prepared: P; end: (error?: unknown) => void; done: Promise<void> };

/**
 * One transaction that several reads of one page load share, one statement at a time.
 *
 * `transaction` is the unchanged tx() or svc(): it opens the connection, sets the caller's claims, company and role, and
 * commits or rolls back. `prepare` runs first in every transaction and holds the permission answers the reads use, so
 * they are asked in the same snapshot as the rows. Nothing lives longer than the load that made this object.
 *
 * A read that fails rolls the transaction back, as it did alone, and only that read fails: the next one opens a new
 * transaction and asks `prepare` again. No savepoints, so a load where nothing fails pays for one transaction. A refusal
 * the caller decides itself (FlowError) is no database failure and leaves the transaction open.
 */
export class SharedRead<P> {
  private current?: Open<P>;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly transaction: (work: (client: Client) => Promise<void>) => Promise<void>,
    private readonly prepare: (client: Client) => Promise<P>, private readonly deadline: number) {}

  private async open(): Promise<Open<P>> {
    return new Promise((resolve, reject) => {
      const done = this.transaction(async client => {
        const prepared = await this.prepare(client);
        await new Promise<void>((commit, rollBack) => {
          resolve({ client, prepared, done, end: error => error === undefined ? commit() : rollBack(error) });
        });
      });
      done.catch(reject);
    });
  }

  /** `deadline`: the latest start of this one read, when it differs from the load's. */
  read<T>(work: (client: Client, prepared: P) => Promise<T>, deadline = this.deadline): Promise<T> {
    const next = this.queue.then(async () => {
      // Each statement has its own limit; this one keeps their sum bounded when the database is slow.
      if (Date.now() > deadline) throw new Error("Shared reads exceed the time bound");
      const open = this.current ??= await this.open();
      try { return await work(open.client, open.prepared); }
      catch (error) {
        if (error instanceof FlowError) throw error;
        this.current = undefined;
        open.end(error);
        await open.done;
        throw error;
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /** Commit, and let go of the connection. The rows were already read; a later read opens a new transaction. */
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

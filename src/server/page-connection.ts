import type { Client } from "pg";
import { openClient } from "./db";

/** The connection of one transaction. `opening` goes to txOn() or svcOn(); reads use `client`, after `opened()`. */
export type PageTransaction = { opening: Client; client: Client; opened: () => Promise<void> };

/**
 * One connection for the transactions of one page load, which use it one after the other. It opens with the first of
 * them. After a transaction that failed it is closed, never used again: the next one opens a new connection, as every
 * transaction did for itself. So a load holds at most this one, and never waits for a second while it holds it.
 *
 * `pipeline` (pg's own option): statements are sent without waiting for the answer to the one before. The server still
 * runs them one by one in the order sent. PostgreSQL runs nothing more of a transaction after an error; behind a pooler
 * the caller must not rely on that, and drops every answer that comes after a failed one.
 */
export class PageConnection {
  private held?: Awaited<ReturnType<typeof openClient>>;
  private busy = false;
  constructor(readonly pipeline: boolean) {}

  async use<T>(transaction: (on: PageTransaction) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error("The page's connection is already in a transaction");
    this.busy = true;
    try {
      const { client } = this.held ??= await openClient({ pipeline: this.pipeline });
      return await transaction(this.pipeline ? sentTogether(client) : { opening: client, client, opened: async () => {} });
    } catch (error) { await this.close(); throw error; }
    finally { this.busy = false; }
  }

  async close(): Promise<void> {
    const held = this.held;
    this.held = undefined;
    await held?.end();
  }
}

/**
 * txOn() and svcOn() write their opening statements (BEGIN, claims, company, role) one after the other. Through `opening`
 * the same statements leave in the same order without waiting; `opened()` waits for all their answers and throws when
 * one failed. After that `opening` answers as usual, for their COMMIT or ROLLBACK. An opening statement whose answer is
 * needed at once gets none and fails, so such a transaction can't run this way by mistake.
 */
function sentTogether(client: Client): PageTransaction {
  let unanswered: Promise<unknown>[] | null = [];
  const query = (...args: Parameters<Client["query"]>) => {
    const answer = client.query(...args) as unknown as Promise<unknown>;
    if (!unanswered) return answer;
    answer.catch(() => {}); // Thrown by opened().
    unanswered.push(answer);
    return Promise.resolve(undefined);
  };
  const opened = async () => {
    const answers = unanswered ?? [];
    unanswered = null;
    // Every answer first: nothing is still on its way when the transaction is rolled back.
    const failed = (await Promise.allSettled(answers)).find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  };
  return { opening: { query } as unknown as Client, client, opened };
}

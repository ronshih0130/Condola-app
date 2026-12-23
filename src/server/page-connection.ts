import type { Client } from "pg";
import { openClient } from "./db";

/**
 * One connection for the transactions of one page load, which use it one after the other. It opens with the first of
 * them. After a transaction that failed it is closed, never used again: the next one opens a new connection, as every
 * transaction did for itself. So a load holds at most this one, and never waits for a second while it holds it.
 */
export class PageConnection {
  private held?: Awaited<ReturnType<typeof openClient>>;
  private busy = false;

  async use<T>(transaction: (client: Client) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error("The page's connection is already in a transaction");
    this.busy = true;
    try { return await transaction((this.held ??= await openClient()).client); }
    catch (error) { await this.close(); throw error; }
    finally { this.busy = false; }
  }

  async close(): Promise<void> {
    const held = this.held;
    this.held = undefined;
    await held?.end();
  }
}

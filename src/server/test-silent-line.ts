import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * For tests. A line to this database that carries everything until `silentAt` passes through it; from then on no answer
 * comes back, and nothing more goes out. `once`: only the first connection that sends it goes silent, and the database
 * doesn't hear that the app closed that connection.
 */
export async function lineThatGoesSilent(database: string, silentAt: string, { once = false } = {}) {
  const to = new URL(database), sockets: Socket[] = [];
  let silent = false;
  const server = createServer((from) => {
    const db = connect(Number(to.port || 5432), decodeURIComponent(to.hostname).replace(/^\[|\]$/g, ""));
    let mine = false;
    const quiet = () => once ? mine : silent;
    sockets.push(from, db);
    for (const socket of [from, db]) socket.on("error", () => {});
    from.on("data", (part) => {
      if (part.includes(silentAt) && !(once && silent)) silent = mine = true;
      if (!quiet()) db.write(part);
    });
    db.on("data", (part) => { if (!quiet()) from.write(part); });
    from.on("close", () => { if (!(once && mine)) db.destroy(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(database);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return { url: url.href, went: () => silent, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); } };
}

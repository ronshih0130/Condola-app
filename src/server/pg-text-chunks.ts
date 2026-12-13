import type { Client } from "pg";

// See id-bytes.ts. One UTF-16 unit costs at most 3 UTF-8 bytes, a pair costs
// 4 total. PostgreSQL substr counts code points (at most 32 KiB per read).
const TEXT_CHUNK = 8192;

export function pgTextChunks(text: string) {
  const chunks: string[] = [];
  let start = 0, end = 0, characters = 0;
  for (const char of text) {
    if (end + char.length - start > TEXT_CHUNK) {
      chunks.push(text.slice(start, end));
      start = end;
    }
    end += char.length;
    characters++;
  }
  chunks.push(text.slice(start));
  return { chunks, characters };
}

/** Evaluate a fixed JSON gateway expression once. Only values go in params. */
export async function readChunkedJson<T>(client: Client, gateway: string, params: unknown[]): Promise<T> {
  const { rows } = await client.query<{ i: number; n: number; chunk: string }>(
    `WITH v AS MATERIALIZED (SELECT ${gateway}::text AS j)
     SELECT s.i, octet_length(v.j) AS n, substr(v.j, s.i, ${TEXT_CHUNK}) AS chunk
       FROM v CROSS JOIN LATERAL generate_series(1, length(v.j), ${TEXT_CHUNK}) AS s(i)
      ORDER BY s.i`, params);
  const json = rows.map(({ i, chunk }, index) => {
    if (i !== 1 + index * TEXT_CHUNK || !chunk) throw new Error("invalid JSON chunk");
    return chunk;
  }).join("");
  if (Buffer.byteLength(json) !== rows[0]?.n) throw new Error("JSON read length mismatch");
  return JSON.parse(json) as T;
}

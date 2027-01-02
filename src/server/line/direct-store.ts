import { svc } from "../db";

export type DirectContext = {
  locale: string | null; consent: unknown; liffId: string | null;
  personas: string[]; companies: number; allThreads: boolean | null;
  orgId: string | null; threadGlobal: unknown; threadFlags: unknown;
};

export const directContext = (channel: string, hash: string) => svc(null, async c =>
  (await c.query<{ context: DirectContext | null }>("SELECT app.assistant_one_to_one($1,$2) AS context", [channel, hash])).rows[0].context);

export const directEnabled = () => svc(null, async c =>
  (await c.query("SELECT value->'enabled' AS enabled FROM public.platform_settings WHERE key='assistant_one_to_one'")).rows[0]?.enabled === true);

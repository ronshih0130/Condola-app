import { redirect } from "next/navigation";
import { resolveEntryLocationForNotifications } from "@/server/notification-entry-location";
import { readSession } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * Flight redirect, not an HTTP 303. The login action lands here so the
 * App Router updates the address to the consent gate or the destination.
 * Cookie expiry for each environment cookie variant is attached in middleware.
 */
export default async function EnterPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const params = await searchParams;
  const session = await readSession();
  redirect(await resolveEntryLocationForNotifications(params.next ?? null, session));
}

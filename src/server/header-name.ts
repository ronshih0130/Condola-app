import { headers } from "next/headers";

/** PLT-76-AC11: whoever opens an invitation may not be the person signed in here, so those pages leave the name out. */
export async function headerName(name: string): Promise<string | null> {
  return ((await headers()).get("x-pathname") || "").startsWith("/accept/") ? null : name;
}

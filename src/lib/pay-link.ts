const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/**
 * A rent reminder's link names the lease whose bill it is about (/t/pay?lease=…). A layout can't read the query, so the
 * middleware passes this address on, and signing in or accepting the terms leads back to that bill. It is built here from one
 * lease id and one fixed word: nothing else of the request's address is kept. Null for any other address.
 */
export function payLinkTarget(path: string, params: URLSearchParams): string | null {
  const lease = params.get("lease") ?? "";
  if (path !== "/t/pay" || !UUID.test(lease)) return null;
  return `/t/pay?${new URLSearchParams({ lease: lease.toLowerCase(), ...(params.get("via") === "n" ? { via: "n" } : {}) })}`;
}

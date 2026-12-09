import { createHmac } from "node:crypto";

/** B-033 provider-scoped identity hash. Shared by verified ingress and recipient resolution. */
export function providerUserHash(providerId: string, userId: string, pepper: string): string {
  return createHmac("sha256", pepper).update(JSON.stringify([providerId, userId])).digest("hex");
}

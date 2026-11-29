import { createLegacyLiffAlias } from "@/server/line/alias";
import { vendorEntryProofPOST } from "@/server/line/vendor-entry";

export const GET = createLegacyLiffAlias("vendor");
export const POST = vendorEntryProofPOST;

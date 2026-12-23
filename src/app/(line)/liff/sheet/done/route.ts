import { sheetDonePage } from "@/server/line/helper/sheet-done";

export const dynamic = "force-dynamic";
/** A fixed page: no request input, session, cookie or data. */
export function GET() { return sheetDonePage(); }

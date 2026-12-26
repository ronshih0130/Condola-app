import { FlowError } from "@/server/errors";
import { withFlagGate } from "@/server/flag-gate";
import { importDepositSwitches, saveImportDeposits } from "@/server/import-deposit-list";
import { readCappedJson } from "@/server/read-capped-json";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export const POST = withFlagGate({
  flagKey: "import_deposit_list",
  flag: session => importDepositSwitches(session),
  tag: "import_deposit_list",
  sameOrigin: true,
}, async (request, input) => {
  try {
    const results = await saveImportDeposits(input, async () => {
      const body = await readCappedJson(request, 4096);
      return body.ok ? body.value : null;
    });
    return results ? Response.json({ results }, { headers }) : new Response(null, { status: 422, headers });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return new Response(null, { status: 404, headers });
    throw error;
  }
});

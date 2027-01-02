import { runAbilityCheck, runOwnerCheck } from "@/server/assistant/check";
import { runAiCheck } from "@/server/line/helper/ai-check";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const list = new URL(request.url).searchParams.get("list");
  return list === "abilities" ? runAbilityCheck(request) : list === "owners" ? runOwnerCheck(request) : runAiCheck(request);
}

import { runAbilityCheck } from "@/server/assistant/check";
import { runAiCheck } from "@/server/line/helper/ai-check";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return new URL(request.url).searchParams.get("list") === "abilities" ? runAbilityCheck(request) : runAiCheck(request);
}

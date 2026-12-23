import { runAiCheck } from "@/server/line/helper/ai-check";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return runAiCheck(request);
}

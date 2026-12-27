import { createGroupLeave } from "@/server/line/group-leave";
import { createHelperReplyTransport } from "@/server/line/helper/reply-transport";
import { createHelperResponder } from "@/server/line/helper/respond";
import { createWebhookPost } from "@/server/line/webhook";

import { resolveLocalLineSecret } from "@/server/line/secrets";

// Secrets are read lazily by reference. The transport can only reply, and only inside the group helper's staging
// window (HELPER_GROUP_TEST_UNTIL); everywhere else nothing is answered and nothing is sent.
export const POST = createWebhookPost({
  resolveSecret: resolveLocalLineSecret,
  transport: createHelperReplyTransport(),
  helper: createHelperResponder(),
  leave: createGroupLeave(),
});

import { createDirectResponder } from "@/server/line/direct";
import { directEnabled } from "@/server/line/direct-store";
import { createGroupLeave } from "@/server/line/group-leave";
import { createDirectReplyTransport, createHelperReplyTransport } from "@/server/line/helper/reply-transport";
import { createHelperResponder } from "@/server/line/helper/respond";
import { createWebhookPost } from "@/server/line/webhook";

import { resolveLocalLineSecret } from "@/server/line/secrets";

// Each staging test has its own switch and a reply-only transport.
export const POST = createWebhookPost({
  resolveSecret: resolveLocalLineSecret,
  transport: createHelperReplyTransport(),
  helper: createHelperResponder(),
  direct: { responder: createDirectResponder(), transport: createDirectReplyTransport({ enabled: directEnabled }) },
  leave: createGroupLeave(),
});

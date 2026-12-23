import type { TenantInviteCard } from "../../../../server/invite-card";
import type { CreateSigningState } from "../../../../server/esign/create-signing-state";
import type { CreateInviteBannerData } from "./create-invite-banner";

/**
 * MGT-172-AC7…AC9 with MGT-160-AC11 (walk finding W8): the line on the lease page right after creating. It names an
 * Email only when one can really be sent (`emailLive`) and the sender accepted it. undefined = 「租約已建立。」 alone:
 * no contract file was chosen, a send failed (the card says so), or nobody is left to invite.
 */
export function createInviteBannerData({ signing, outcome, cards, emailLive }: {
  signing: boolean; outcome: CreateSigningState | null; cards: Pick<TenantInviteCard, "contactId" | "data">[]; emailLive: boolean;
}): CreateInviteBannerData | undefined {
  const find = (match: (data: Extract<TenantInviteCard["data"], { state: "none" | "pending" }>) => boolean) =>
    cards.find(card => (card.data.state === "pending" || card.data.state === "none") && match(card.data));
  const link = (card: (typeof cards)[number] | undefined): CreateInviteBannerData | undefined => card && { state: "link", contactId: card.contactId };
  // Online signing off: there is no signing link, only the invitation (「複製連結」 creates it when there is none yet).
  if (!signing) return link(find(() => true));
  if (outcome === "notified") return { state: "notified", emailLive };
  if (outcome === "link") return link(find(data => data.state === "pending" && data.delivery === "link"));
  if (outcome === "email" && emailLive) {
    const accepted = find(data => data.state === "pending" && data.delivery === "accepted" && data.channel === "email");
    return accepted?.data.state === "pending" ? { state: "email", email: accepted.data.to } : undefined;
  }
  // The invitation exists, but nothing can have been sent.
  if (!emailLive && (outcome === "email" || outcome === "unavailable")) return link(find(data => data.state === "pending" && data.delivery !== "rejected"));
  return undefined;
}

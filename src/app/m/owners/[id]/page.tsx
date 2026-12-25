import { readOwnerContactNotificationOff } from "@/server/contact-notification-state";
import { contactNotificationCopy } from "@/i18n/lanes/notification-center";
import { randomUUID } from "node:crypto";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { notFound } from "next/navigation";
import { makeT } from "@/i18n";
import { OwnerInviteArea } from "@/components/owner-contact";
import { can } from "@/server/perms";
import { OwnerForm } from "@/components/owner-form";
import { PortalResendEntry } from "@/components/portal-resend-entry";
import { PortalInviteButton } from "@/components/portal-invite-button";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { InviteCardV3 } from "@/components/v3/m/invite-card";
import { JoinCardV3 } from "@/components/v3/m/join-card";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { inviteCardV3, type InviteCardData } from "@/server/invite-card";
import { joinCard } from "@/server/join-card";
import { actionCorrectOwner } from "@/server/owner-contact-actions";
import { portalLoginReady } from "@/server/portal-invite";
import { ownerInviteState } from "@/server/owner-invite-state";
import { listProperties, ownerEditor } from "@/server/queries";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";
import Link from "@/components/link";
import { brandV3CustodianCopy } from "@/i18n/lanes/brand-v3-custodian";
import { openRentText } from "@/i18n/lanes/brand-v3-settled-staff";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { settlementHref } from "@/components/v3/m/money/open-topups";
import { displaySampleName } from "@/server/sandbox-data";
import { openRentOf } from "@/server/statement-corrections";
import { moneyLabel } from "@/server/statement-format";
import { OwnerV4 } from "@/components/v4/owners";
import { pageBrandV4 } from "@/server/brand-v4";

export const dynamic = "force-dynamic";

export default async function EditOwnerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; try?: string; edit?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const query = await searchParams;
  const session = await guardEffectiveSession(await getSession(), "props.edit");
  const t = makeT(session.locale);
  const [owner, properties, invite] = await Promise.all([ownerEditor(session, id), listProperties(session), ownerInviteState(session, id)]);
  if (!owner) notFound();
  if (!invite) notFound();
  const notificationOff = await readOwnerContactNotificationOff(session, owner.id);
  const notificationLabel = notificationOff ? contactNotificationCopy[session.locale].off : "";
  const staffInviter = session.role === "admin" || session.role === "manager";
  // 「帳務設定」 entry under Brand 3.0, for roles that can read it: 「管理費」 is always there (MGT-197), the other cards by their flags.
  const billing = session.kind === "staff" && ["admin", "manager", "accountant"].includes(session.role ?? "")
    && await brandV3EnabledForOrg(session.orgId).catch(() => false)
    ? <nav className="card" aria-label={brandV3CustodianCopy(session.locale).billingEntry} data-testid="owner-billing-entry">
        <Link className="btn" href={`/m/owners/${encodeURIComponent(owner.id)}/billing`}>{brandV3CustodianCopy(session.locale).billingEntry} ›</Link>
      </nav>
    : null;
  // MGT-236-AC12: rent that a corrected move-out settlement still has to take back from this owner, also after the home was sold.
  const openRent = can(session, "stmt.view") ? await openRentOf(session, owner.id).catch(() => null) : [];
  const takeBack = (card: string, alert: string, link?: string) => openRent === null ? <p className={alert} role="alert">{brandV3OwnerStateCopy(session.locale).error}</p> : openRent.length ? <section className={card} data-testid="owner-open-rent">
      {openRent.map((row) => {
        const text = openRentText({ property: displaySampleName(row.property), owner: displaySampleName(row.owner), fee: row.rentMinor !== row.netMinor,
          rent: moneyLabel(BigInt(row.rentMinor), row.currency, session.locale), net: moneyLabel(BigInt(row.netMinor), row.currency, session.locale) }, session.locale);
        return <p key={`${row.settlementId}`}>{can(session, "pay.record") ? <Link className={link} href={settlementHref(row.leaseId, session.locale)}>{text}</Link> : text}</p>;
      })}
    </section> : null;
  const toTakeBack = takeBack("card", "card");
  // B-005 S2a (R14-OWN-INVITE, R17-*, R20-INVITE-ELSEWHERE-O; MGT-160-AC1…AC6, AC9): under brand_v3 a not-joined owner gets the 3.0 page head,
  // the 「邀請」 card and today's OwnerForm below it. Any other state, or any failure, keeps today's page.
  const card: InviteCardData | null = staffInviter && await brandV3EnabledForOrg(session.orgId).catch(() => false)
    ? await inviteCardV3(session, { kind: "owner", contactId: owner.id }).catch(() => null)
    : null;
  // R20-INVITE-ELSEWHERE-O (MGT-160-AC9): a pending invitation elsewhere also gets the 3.0 page, without actions.
  const cardData = card && card.state !== "joined" ? card : null;
  // PLT-74-AC7 / PLT-77: 「已加入」 replaces 「邀請」, and a cancelled join stays on the page. zh-TW only.
  const join = card && session.locale === "zh-TW" ? await joinCard(session, owner.id).catch(() => null) : null;
  const inviteArea = {
    name: owner.name, phone: owner.phone, email: owner.email,
    withdrawn: invite.withdrawn && (!card || card.state === "none"),
    canInvite: staffInviter && can(session, "leases.edit"),
  };
  // Brand 4.0: the same reads and parts; the form opens in a panel, also after a refusal, whose reason stands above its fields.
  if (await pageBrandV4(session.orgId)) {
    const joined = card ? card.state === "joined" : null;
    const inviteCard = cardData ? <InviteCardV3 key={`owner:${owner.id}`} kind="owner" contactId={owner.id} title={inviteCardCopy(session.locale).ownerTitle} name={owner.name} data={cardData}
      requestId={randomUUID()} locale={session.locale} /> : null;
    return <OwnerV4 key={`${owner.id}:${invite.revision}:${query.try ?? ""}`} owner={owner} joined={joined} billing={Boolean(billing)} locale={session.locale} openRent={takeBack("b4-note", "b4-note danger", "b4-lk")}
      homes={properties.filter(property => owner.propertyIds.includes(property.id)).map(property => ({ id: property.id, name: property.name, address: property.address_display }))}
      editing={query.edit === "1" || Boolean(query.error)}
      invite={<>{/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/invite-card.css" /><OwnerInviteArea {...inviteArea}>
        {join && (join.joined || inviteCard) ? <JoinCardV3 card={join} kind="owner" contactId={owner.id} name={owner.name} live={!join.joined && cardData?.state !== "none"}>{inviteCard}</JoinCardV3>
          : inviteCard ?? (staffInviter ? <><PortalInviteButton key={owner.id} kind="owner" contactId={owner.id} activated={joined === true || !owner.invitePending && await portalLoginReady(owner.user_id)} reinviting={inviteArea.withdrawn} />
            {joined ? null : <PortalResendEntry session={session} kind="owner" contactId={owner.id} />}</> : null)}
      </OwnerInviteArea></>}
      form={<><ErrorBanner t={t} error={query.error} /><OwnerForm key={owner.id} t={t} action={actionCorrectOwner} notificationLabel={notificationLabel} ownerInviteOpen={invite.open && cardData?.state !== "none"} ownerId={owner.id}
        name={owner.name} email={owner.email ?? ""} phone={owner.phone ?? ""} properties={properties.map(({ id, name }) => ({ id, name }))} selected={owner.propertyIds} look="v4" /></>} />;
  }
  if (cardData) {
    const c = inviteCardCopy(session.locale);
    return (
      <>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/invite-card.css" />
        <header className="v3-invite-head" data-testid="v3-invite-head">
          <p className="v3-invite-crumb">{c.ownerCrumb.replace("{name}", owner.name)}</p>
          <h1>{c.notJoined.replace("{name}", owner.name)}</h1>
        </header>
        <ErrorBanner t={t} error={query.error} />
        <div key={`${owner.id}:${invite.revision}:${query.try ?? ""}`} data-owner-page={owner.id} className="v3-invite-page">
          <OwnerInviteArea {...inviteArea}>
            {join && !join.joined ? <JoinCardV3 card={join} kind="owner" contactId={owner.id} name={owner.name} live={cardData.state !== "none"}>
              <InviteCardV3 key={`owner:${owner.id}`} kind="owner" contactId={owner.id} title={c.ownerTitle} name={owner.name} data={cardData}
                requestId={randomUUID()} locale={session.locale} />
            </JoinCardV3> : <InviteCardV3 key={`owner:${owner.id}`} kind="owner" contactId={owner.id} title={c.ownerTitle} name={owner.name} data={cardData}
              requestId={randomUUID()} locale={session.locale} />}
          </OwnerInviteArea>
          <OwnerForm
            key={owner.id}
            t={t}
            action={actionCorrectOwner}
            notificationLabel={notificationLabel}
            ownerInviteOpen={invite.open && cardData.state !== "none"}
            ownerId={owner.id}
            name={owner.name}
            email={owner.email ?? ""}
            phone={owner.phone ?? ""}
            properties={properties.map((property) => ({ id: property.id, name: property.name }))}
            selected={owner.propertyIds}
          />
          {toTakeBack}{billing}
        </div>
      </>
    );
  }
  const ready = session.role === "admin" || session.role === "manager" ? await portalLoginReady(owner.user_id) : false;
  // The 3.0 reader also knows an owner who joined with LINE and has no password (PLT-74-AC7).
  const activated = card?.state === "joined" || ready && !owner.invitePending;
  return (
    <>
      <PageHeader title={t("i_owner_edit")} crumb={t("i_owners_title")} />
      <ErrorBanner t={t} error={query.error} />
      <div key={`${owner.id}:${invite.revision}:${query.try ?? ""}`} data-owner-page={owner.id}>
        <OwnerInviteArea {...inviteArea}>
          {join?.joined ? (
            <JoinCardV3 card={join} kind="owner" contactId={owner.id} name={owner.name} />
          ) : staffInviter ? (
            <PortalInviteButton key={owner.id} kind="owner" contactId={owner.id} activated={activated} reinviting={inviteArea.withdrawn} />
          ) : null}
          {card?.state !== "joined" && <PortalResendEntry session={session} kind="owner" contactId={owner.id} />}
        </OwnerInviteArea>
        <OwnerForm
          key={owner.id}
          t={t}
          action={actionCorrectOwner}
          notificationLabel={notificationLabel}
          ownerInviteOpen={invite.open}
          ownerId={owner.id}
          name={owner.name}
          email={owner.email ?? ""}
          phone={owner.phone ?? ""}
          properties={properties.map((property) => ({ id: property.id, name: property.name }))}
          selected={owner.propertyIds}
        />
        {toTakeBack}{billing}
      </div>
    </>
  );
}

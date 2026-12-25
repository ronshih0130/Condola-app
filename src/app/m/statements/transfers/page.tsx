import Link from '@/components/link';
import { notFound } from 'next/navigation';
import { OwnerTransfers } from '@/components/owner-transfers';
import { OwnerTransfersV4 } from '@/components/v4/owner-transfers';
import { ReportFrameV4 } from '@/components/v4/staff-report';
import { pageBrandV4 } from '@/server/brand-v4';
import { brandV3Copy } from '@/i18n/lanes/brand-v3';
import { ownerActorLabel } from '@/i18n/lanes/brand-v3-owner-payment';
import { ownerTransferCopy } from '@/i18n/owner-transfer';
import { brandV3EnabledForOrg } from '@/server/brand-v3';
import { requireCurrentConsent } from '@/server/consent-gate';
import { formatLedgerMinor, statementHistoryTime } from '@/server/owner-net-ledger-presentation';
import { ownerTransferView } from '@/server/owner-transfers';
import { can, ROLE_KEYS } from '@/server/perms';
import { listTeam } from '@/server/queries';
import { getSession } from '@/server/session';
import type { Session } from '@/server/types';

export const dynamic = 'force-dynamic';

async function transferLabels(session: Session, view: NonNullable<Awaited<ReturnType<typeof ownerTransferView>>>) {
  const { locale, userId } = session;
  const others = view.records.some(({ header }) => header.created_by !== userId);
  const members = others && can(session, 'team.manage') ? await listTeam(session).catch(() => []) : [];
  const byId = new Map(members.filter(m => m.user_id).map(m => [m.user_id, m]));

  // Only project labels for visible records. Never send the roster or use an email/UUID as a name.
  function recorder(id: string) {
    const member = id === userId ? session : byId.get(id);
    const role = ROLE_KEYS.find(key => key === member?.role);
    if (!role) return brandV3Copy(locale).m;
    const name = member?.name?.trim() ?? '';
    const unsafe = /@|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(name);
    return ownerActorLabel(role, unsafe ? '' : name, locale).trim();
  }

  return Object.fromEntries(view.records.map(({ header, amountMinor }) => [header.id, {
    amount: formatLedgerMinor(BigInt(amountMinor), header.currency, header.minor_unit, locale),
    createdAt: statementHistoryTime(header.created_at, 'Asia/Taipei'),
    recorder: recorder(header.created_by),
  }]));
}

export default async function Page() {
  await requireCurrentConsent(undefined, 'page');
  const s = await getSession();
  const view = await ownerTransferView(s);
  if (!view) notFound();
  const labels = await brandV3EnabledForOrg(s.orgId) ? await transferLabels(s, view) : undefined;
  const scope = `${s.orgId}:${s.userId}:${s.environment}`;
  const expectedScope = { userId: s.userId, orgId: s.orgId, liveOrgId: s.liveOrgId, environment: s.environment };
  if (labels && await pageBrandV4(s.orgId)) return <ReportFrameV4 locale={s.locale} data-testid="owner-transfers-v4"><OwnerTransfersV4 key={scope} view={view} locale={s.locale} scope={scope} labels={labels} expectedScope={expectedScope} /></ReportFrameV4>;
  return <>
    <p><Link href="/m/statements">{ownerTransferCopy(s.locale).back}</Link></p>
    <OwnerTransfers key={scope} view={view} locale={s.locale} scope={scope} labels={labels}
      expectedScope={expectedScope} />
  </>;
}

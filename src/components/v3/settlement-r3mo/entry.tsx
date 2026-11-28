import React from 'react';
import { r3moEnabled } from '../../../server/b011-r3mo';
import { can } from '../../../server/perms';
import type { Session } from '../../../server/types';
import { R3MO_COPY } from '../../../i18n/lanes/brand-v3-r3mo';
export async function SettlementEntry({session,leaseId}:{session:Session;leaseId:string}) {
  if(session.kind!=='staff'||!['admin','manager','accountant'].includes(session.role??'')||!can(session,'pay.record')||!await r3moEnabled(session))return null;
  return <a className="btn secondary" href={`/m/settlement-r3mo/${leaseId}`}>{R3MO_COPY.title}</a>;
}

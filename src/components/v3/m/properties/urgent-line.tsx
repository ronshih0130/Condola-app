import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { centerCopy } from "../../../../i18n/lanes/notification-center";
import { mgt173Copy } from "../../../../i18n/lanes/brand-v3-mgt173";
import { displaySampleName } from "../../../../server/sandbox-data";
import type { Urgency } from "./overview-rules";
import { owedWords } from "./room-row-rules";

/** Stands where the most urgent thing would: with the month's money unread, a reported or late rent may be missing here. */
export function MoneyUnreadLine({locale}:{locale:Locale}) {
  return <p className="v3-property-urgent" data-tone="warn" role="status" data-testid="money-unread-task">{centerCopy(locale).unknown}</p>;
}
export function UrgentLine({item,month,locale}:{item:Urgency;month:string;locale:Locale}) {
  const c=mgt173Copy(locale);
  if(item.kind==="missing") return <p className="v3-property-urgent" data-tone={item.tone}><a href={item.href}>{c.missing.replace("{k}",String(item.count))}</a></p>;
  const owed=item.owed ? owedWords(item.owed,locale) : "";
  const [before,after]=owed ? ["",` ${owed}`] : c[item.kind].replace("{月}",month).replace("{date}",item.date ?? "").split("{房間}");
  const label=displaySampleName(item.label);
  return <p className="v3-property-urgent" data-tone={item.tone}>{before}{item.href ? <Link href={item.href}>{label}</Link> : label}{after}</p>;
}


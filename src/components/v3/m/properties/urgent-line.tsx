import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { mgt173Copy } from "../../../../i18n/lanes/brand-v3-mgt173";
import { displaySampleName } from "../../../../server/sandbox-data";
import type { Urgency } from "./overview-rules";

export function UrgentLine({item,month,locale}:{item:Urgency;month:string;locale:Locale}) {
  const c=mgt173Copy(locale);
  if(item.kind==="missing") return <p className="v3-property-urgent" data-tone={item.tone}><a href={item.href}>{c.missing.replace("{k}",String(item.count))}</a></p>;
  const [before,after]=c[item.kind].replace("{月}",month).replace("{date}",item.date ?? "").split("{房間}");
  const label=displaySampleName(item.label);
  return <p className="v3-property-urgent" data-tone={item.tone}>{before}{item.href ? <Link href={item.href}>{label}</Link> : label}{after}</p>;
}


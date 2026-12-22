"use client";
import React, { useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { actionIssuePortalInvite } from "../../../../server/auth-actions";
import { startPortalCopy } from "../../../../lib/portal-copy";
import { sameId } from "../../../../lib/portal-page";

export type CreateInviteBannerData = {state:"email";email:string} | {state:"link";contactId:string} | {state:"notified";emailLive?:boolean};
export function CreateInviteBanner({data,leaseId,locale}:{data:CreateInviteBannerData;leaseId:string;locale:Locale}) {
  const c=mgt172Copy(locale);
  const [copied,setCopied]=useState(false),[url,setUrl]=useState("");
  const guard=useRef(false);
  async function copy() {
    if (guard.current) return;
    guard.current=true;
    let resolveLink:(url:string)=>void=()=>{}, rejectLink:(error:unknown)=>void=()=>{};
    const link=new Promise<string>((resolve,reject)=>{resolveLink=resolve;rejectLink=reject;});
    void link.catch(()=>undefined);
    const copyPromise=startPortalCopy(link,navigator.clipboard ?? {});
    try {
      if(data.state!=="link") throw new Error("Unavailable");
      const result=await actionIssuePortalInvite({kind:"tenant",contactId:data.contactId,pageId:leaseId,leaseId});
      if(!result.ok || result.activated || !sameId(result.contactId,data.contactId)) throw new Error("Unavailable");
      resolveLink(result.url);setUrl(result.url);setCopied((await copyPromise).ok);
    } catch (error) {rejectLink(error);await copyPromise.catch(()=>undefined);}
    finally {guard.current=false;}
  }
  return <div className="alert ok" role="status" data-testid="mgt172-lease-created" data-state={data.state}>
    {data.state==="email"?c.emailCreated.replace("{email}",data.email):data.state==="notified"?(data.emailLive?c.joinedCreated:c.joinedCreatedRemind):c.linkCreated}
    {data.state==="link" && <><button className="btn o" type="button" data-testid="mgt172-banner-copy" onClick={()=>void copy()}>{copied?c.copied:inviteCardCopy(locale).copy}</button>
      {url && !copied && <input className="inp" readOnly value={url} aria-label={inviteCardCopy(locale).copy} onFocus={e=>e.currentTarget.select()} data-testid="mgt172-banner-link"/>}</>}
  </div>;
}

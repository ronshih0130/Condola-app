"use client";
import React, {useState} from "react";
import {RoomInvitePanel} from "../properties/room-invite-panel";
import {ToastRegion, type ToastMessage} from "../../kit/toast";
import {mgt172Copy} from "../../../../i18n/lanes/brand-v3-mgt172";
export function RoomInviteListAction(props:Omit<React.ComponentProps<typeof RoomInvitePanel>,"onQueued">) {
  const [toast,setToast]=useState<ToastMessage|null>(null);
  return <><ToastRegion toast={toast} onDone={()=>setToast(null)}/><RoomInvitePanel {...props}
    onQueued={email=>setToast({id:Date.now(),text:mgt172Copy(props.locale).inviteSent.replace("{email}",email)})}/></>;
}

import { expect,test } from "@playwright/test";
import { ACCOUNTS,signIn } from "./session";

// Round 40 visual evidence; disposable seeded property must have vacant, pending,
// joined, pending-signature, and active rooms covering the five rent states.
// This test opens the panel but never sends a real invitation.
const propertyId=process.env.MGT172_PROPERTY_ID;
for(const width of [390,1280]){
  test(`MGT-172 AC1–4 room states and invite panel at ${width}`,async({page},info)=>{
    if(!propertyId)throw new Error("Set MGT172_PROPERTY_ID to the disposable fixture property ID");
    await page.setViewportSize({width,height:width===390?844:800});
    await signIn(page,ACCOUNTS.admin);
    await page.goto(`/m/properties/${encodeURIComponent(propertyId)}`);
    const rows=page.getByTestId("mgt172-room-rows");
    await expect(rows).toBeVisible();
    await page.evaluate(()=>document.fonts.ready);
    for(const text of ["待出租","已邀請・尚未加入","已加入・尚未建立租約","待簽署","出租中"])await expect(rows.getByText(text,{exact:true}).first()).toBeVisible();
    const roomRows=rows.getByTestId("mgt172-room-row");
    for(const row of await roomRows.all()){
      await expect(row.getByTestId("mgt172-lease-place")).toHaveCount(1);
      await expect(row.getByTestId("mgt172-tenant-place")).toHaveCount(1);
      await expect(row.getByTestId("mgt172-room-rent")).toBeVisible();
      if(width===390)await expect(row.getByTestId("mgt172-room-rent-status")).toBeHidden();
    }
    if(width===1280)for(const text of ["未到期","待繳","已回報・待確認","逾期未繳","已繳"])await expect(rows.getByText(text,{exact:true}).first()).toBeVisible();
    await page.screenshot({path:info.outputPath(`1-${width}.png`),fullPage:true,animations:"disabled"});
    await rows.getByTestId("mgt172-room-invite-open").first().click();
    const panel=page.getByTestId("mgt172-room-invite-panel").filter({visible:true});
    await expect(panel).toBeVisible();
    await panel.getByTestId("mgt172-room-name").fill("合成測試");
    await panel.getByTestId("mgt172-room-phone").fill("0912000001");
    await panel.getByTestId("mgt172-room-email").fill("fixture@example.invalid");
    await expect(panel.getByTestId("mgt172-room-send")).toBeEnabled();
    await page.screenshot({path:info.outputPath(`2-${width}.png`),animations:"disabled"});
    await panel.getByTestId("mgt172-room-cancel").click();
    await expect(panel).toHaveCount(0);
  });
}

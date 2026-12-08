import { expect,test,type Page } from "@playwright/test";
import { ACCOUNTS,signIn } from "./session";

// Round 40 visual evidence; disposable seeded property must have vacant, pending,
// joined, pending-signature, and active rooms covering the five rent states.
// This test opens the panel but never sends a real invitation.
const propertyId=process.env.MGT172_PROPERTY_ID;
// WebKit can still be finishing the post-login redirect to /m when the shared helper
// navigates to /api/env; settle that navigation and retry the env switch once.
async function signInAdmin(page:Page){
  try { await signIn(page,ACCOUNTS.admin); }
  catch (error) {
    if (!String(error).includes("interrupted by another navigation")) throw error;
    await page.waitForLoadState("load");
    await page.goto("/api/env?set=live&next=/m");
  }
}
for(const width of [390,1280]){
  test(`MGT-172 AC1–4 room states and invite panel at ${width}`,async({page},info)=>{
    if(!propertyId)throw new Error("Set MGT172_PROPERTY_ID to the disposable fixture property ID");
    await page.setViewportSize({width,height:width===390?844:800});
    await signInAdmin(page);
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

// Claude handoff only: four fresh, disposable rooms (one per project/viewport).
// The only create performed is frame 4, after removing the file; no signing send.
for (const width of [390,1280]) {
  test(`MGT-172 step 8 frames 1–4 at ${width}`, async ({page}, info) => {
    const key = `MGT172_STEP8_ROOM_${info.project.name.toUpperCase()}_${width}`;
    const roomId = process.env[key];
    if (!roomId) throw new Error(`Set ${key} to a fresh disposable room ID`);
    await page.setViewportSize({width,height:width===390?844:800});
    await signInAdmin(page);
    await page.goto(`/m/leases/new?roomId=${encodeURIComponent(roomId)}`);
    const next = page.getByTestId("wizard-next");
    await next.click();
    await page.getByTestId("tenant-name").fill("張家豪");
    await page.getByTestId("tenant-phone").fill("0912000001");
    await page.getByTestId("tenant-email").fill(`step8-${info.project.name}-${width}@example.invalid`);
    await next.click();
    await page.getByTestId("start-date").fill("2026-12-16");
    await page.getByTestId("term-months").fill("12");
    await page.getByTestId("rent").fill("12000");
    for (let step=3; step<=7; step++) await next.click();
    const section=page.getByTestId("wizard-signing");
    const create=page.getByTestId("submit-lease");
    const file=section.locator("input[type=file]");
    await expect(file).toBeVisible();
    await expect(create).toBeEnabled();
    const {PDFDocument}=await import("pdf-lib");
    const pdf=await PDFDocument.create(); pdf.addPage();
    await file.setInputFiles({name:"信義路公寓3A_租約.pdf",mimeType:"application/pdf",buffer:Buffer.from(await pdf.save())});
    await expect(section.getByText("簽約方式",{exact:true})).toBeVisible();
    await expect(create).toBeDisabled();
    await expect(page.getByText("請先選擇簽約方式",{exact:true})).toBeVisible();
    await page.evaluate(()=>document.fonts.ready);
    await page.screenshot({path:info.outputPath(`step8-2-${width}.png`),fullPage:true,animations:"disabled"});
    await section.locator('input[name=pair][value=company_tenant]').check();
    await expect(create).toBeEnabled();
    await page.screenshot({path:info.outputPath(`step8-1-${width}.png`),fullPage:true,animations:"disabled"});
    await file.setInputFiles([]);
    await expect(section.getByText("簽約方式",{exact:true})).toHaveCount(0);
    await expect(create).toBeEnabled();
    await page.screenshot({path:info.outputPath(`step8-3-${width}.png`),fullPage:true,animations:"disabled"});
    await create.click();
    await expect(page).toHaveURL(/\/m\/leases\/[^?]+\?created=1.*tab=sign/,{timeout:60_000});
    await expect(page.getByTestId("lease-created")).toHaveText("租約已建立。");
    await expect(page.getByText("送出簽署",{exact:true})).toBeVisible();
    await page.screenshot({path:info.outputPath(`step8-4-${width}.png`),fullPage:true,animations:"disabled"});
  });
}

import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";

// Claude starts the disposable local app with brand_v3 and room_invite_v1 on.
// No database connection material belongs to this config. Refuse non-loopback origins.
const baseURL=process.env.MGT172_LOCAL_ORIGIN ?? "http://127.0.0.1:43163";
const origin=new URL(baseURL);
if(origin.hostname!=="127.0.0.1" && origin.hostname!=="localhost")throw new Error("MGT-172 visual tests require a local disposable app");
export default defineConfig({
  testDir:".",testMatch:"mgt172-room-invite.visual.ts",workers:1,fullyParallel:false,timeout:120_000,
  outputDir:resolve(__dirname,"results/mgt172"),reporter:"line",
  use:{baseURL,trace:"off",video:"off",screenshot:"off"},
  projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}},{name:"webkit",use:{...devices["Desktop Safari"]}}],
});

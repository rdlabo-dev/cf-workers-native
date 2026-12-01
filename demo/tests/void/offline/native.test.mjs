import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNativeAcceptance } from "../../native/acceptance.mjs";
import { offlineReports } from "../../native/offline-reports.mjs";
const artifacts = fileURLToPath(
  new URL("../../../artifacts/void-offline/", import.meta.url),
);
test(
  "authenticated Void SSR, form and media queue recover after process death",
  { timeout: 600000 },
  async () => {
    const platform = process.env.UPSTREAM_PLATFORM,
      device = process.env.UPSTREAM_DEVICE;
    const backend = offlineReports("https://void.invalid", platform, device);
    const source = await readFile(
      new URL("./media-worker.js", import.meta.url),
      "utf8",
    );
    const driver = await readFile(
      new URL("./driver.js", import.meta.url),
      "utf8",
    );
    const worker = join(artifacts, "worker.js");
    await writeFile(
      worker,
      source.replace(
        'import driver from "./driver.js?raw";',
        () => "const driver=" + JSON.stringify(driver) + ";",
      ),
    );
    const bootstrapCode = `import {workersCapacitor} from "cf-workers-native/capacitor";
  let secret=localStorage.getItem("void-device-secret");if(!secret){secret=crypto.randomUUID()+crypto.randomUUID();localStorage.setItem("void-device-secret",secret);}
  try{await workersCapacitor({baseURL:"https://void.invalid",render:"/login",env:{BETTER_AUTH_SECRET:secret}}).ready;}catch(e){localStorage.setItem("proof-startup","CFW_OFFLINE_REPORT:"+btoa(JSON.stringify({stage:"failure",error:String(e)}))+"!");throw e;}`;
    await runNativeAcceptance({
      backend,
      artifacts,
      worker,
      bootstrapCode,
      workerConfig: join(artifacts, "app/dist/ssr/wrangler.json"),
      assetsExecution: null,
      execution: "offline",
      restart: { stage: "saved", async afterStop() {} },
      timeout: 60000,
      validate: () => {
        assert.equal(
          backend.reports.find((x) => x.stage === "complete")?.bytes,
          9 * 1024 * 1024,
        );
      },
    });
  },
);

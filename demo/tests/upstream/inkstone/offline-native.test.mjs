import { test } from "node:test";
import assert from "node:assert/strict";
import { offlineReports } from "../../native/offline-reports.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNativeAcceptance } from "../../native/acceptance.mjs";
const artifacts = fileURLToPath(
  new URL("../../../artifacts/upstream/inkstone/offline/", import.meta.url),
);
const root = join(artifacts, "../clone/dist/inkstone");
const prefix = "CFW_OFFLINE_REPORT:";
test(
  "Inkstone creates a note and an image with the network unavailable, then reads both after process death",
  { timeout: 900000 },
  async () => {
    const platform = process.env.UPSTREAM_PLATFORM,
      device = process.env.UPSTREAM_DEVICE;
    await mkdir(artifacts, { recursive: true });
    const script = await readFile(
      new URL("./offline-driver.js", import.meta.url),
      "utf8",
    );
    const worker = join(artifacts, "worker.js");
    await writeFile(
      worker,
      `import original from ${JSON.stringify(join(root, "index.js"))};
export * from ${JSON.stringify(join(root, "index.js"))};
export default {async fetch(request,env,ctx){
  if(new URL(request.url).pathname==="/__offline_report") {const data=await request.json();localStorage.setItem("proof-"+data.stage,${JSON.stringify(prefix)}+btoa(unescape(encodeURIComponent(JSON.stringify(data))))+"!");return new Response(null,{status:204});}
  const response=await original.fetch(request,env,ctx);
  if(response.headers.get("content-type")?.startsWith("text/html"))return new Response((await response.text()).replace("</body>",()=>${JSON.stringify("<script>" + script + "</script></body>")}),response);
  return response;
}};`,
    );
    const backend = offlineReports(
      "https://inkstone.invalid",
      platform,
      device,
    );
    const { reports } = backend;
    const bootstrapCode = `import { workersCapacitor } from "cf-workers-native/capacitor";
try { await workersCapacitor({baseURL:"https://inkstone.invalid",render:"/"}).ready; }catch(error){localStorage.setItem("proof-failure",${JSON.stringify(prefix)}+btoa(JSON.stringify({stage:"failure",error:String(error)}))+"!");throw error;}`;
    await runNativeAcceptance({
      backend,
      artifacts,
      worker,
      workerConfig: join(root, "wrangler.json"),
      execution: "offline",
      offline: { unavailableBindings: ["AI"], disableScheduled: true },
      assetsExecution: null,
      bootstrapCode,
      restart: { stage: "saved", async afterStop() {} },
      timeout: 90000,
      validate: () => {
        assert.deepEqual(reports.map((r) => r.stage).sort(), [
          "complete",
          "saved",
        ]);
        for (const report of reports)
          assert.deepEqual(report.externalResources, []);
      },
    });
  },
);

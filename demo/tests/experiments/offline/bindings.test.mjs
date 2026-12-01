import { test } from "node:test";
import assert from "node:assert/strict";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { workersCapacitorPlugin } from "cf-workers-native/tooling/esbuild";

test(
  "offline esbuild entry persists local bindings across browser restarts",
  { timeout: 180000 },
  async (t) => {
    const output = fileURLToPath(
      new URL("../../../artifacts/", import.meta.url),
    );
    await mkdir(output, { recursive: true });
    const root = await mkdtemp(join(output, "offline-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "migrations"));
    await mkdir(join(root, "assets/icons"), { recursive: true });
    await writeFile(join(root, "assets/icons/写真 100%.txt"), "asset");
    await writeFile(join(root, "template.txt"), "packaged template");
    await writeFile(
      join(root, "migrations/0001.sql"),
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL);",
    );
    await writeFile(
      join(root, "wrangler.json"),
      JSON.stringify({
        name: "offline-test",
        assets: { directory: "assets", binding: "ASSETS" },
        triggers: { crons: ["0 0 1 1 *"] },
        queues: {
          producers: [{ binding: "JOBS", queue: "jobs" }],
          consumers: [{ queue: "jobs" }],
        },
        durable_objects: {
          bindings: [{ name: "COUNTERS", class_name: "Counter" }],
        },
        d1_databases: [{ binding: "DB" }],
        r2_buckets: [{ binding: "IMAGES" }],
        kv_namespaces: [{ binding: "KV" }],
      }),
    );
    await writeFile(
      join(root, "main.js"),
      `import {workersCapacitor} from "cf-workers-native/capacitor";
      try { workersCapacitor({baseURL:"https://app.invalid",worker:{fetch(){}}}); }
      catch (error) { window.overrideError = error.message; }
      window.app = workersCapacitor({baseURL:"https://app.invalid"});`,
    );
    await copyFile(
      new URL("worker.js", import.meta.url),
      join(root, "worker.js"),
    );
    const out = join(root, "dist");
    const bundle = () =>
      build({
        absWorkingDir: root,
        entryPoints: ["main.js"],
        bundle: true,
        format: "esm",
        platform: "browser",
        outdir: out,
        plugins: [
          workersCapacitorPlugin({
            execution: "offline",
            worker: "worker.js",
            workerFiles: ["template.txt"],
          }),
        ],
        logLevel: "silent",
      });
    await bundle();
    const visitor = [];
    async function open() {
      const script = await readFile(join(out, "main.js"));
      const context = await chromium.launchPersistentContext(
        join(root, "profile"),
        { headless: true },
      );
      t.after(() => context.close());
      await context.route("**/*", (route) => {
        const url = route.request().url();
        if (url === "https://app.invalid/")
          return route.fulfill({
            contentType: "text/html",
            body: '<script type="module" src="/main.js"></script>',
          });
        if (url === "https://app.invalid/main.js")
          return route.fulfill({
            contentType: "text/javascript",
            body: script,
          });
        visitor.push(url);
        return route.abort();
      });
      const page = await context.newPage();
      page.on("pageerror", (err) => console.error(err.message));
      await page.goto("https://app.invalid/");
      await page.evaluate(() => window.app.ready);
      assert.match(
        await page.evaluate(() => window.overrideError),
        /configured Worker/,
      );
      await context.setOffline(true);
      return { page, context };
    }
    let session = await open();
    try {
      assert.deepEqual(
        await session.page.evaluate(async () =>
          (await fetch("/template")).json(),
        ),
        ["packaged template", "packaged template"],
      );
      assert.deepEqual(
        await session.page.evaluate(async () => {
          const encoded = "/icons/" + encodeURIComponent("写真 100%.txt");
          const probe = (path) =>
            fetch("/asset-probe?path=" + encodeURIComponent(path));
          return [
            await (await fetch(encoded)).text(),
            await (await probe(encoded)).text(),
            (await probe(encoded.replace("/icons/", "/icons%2F"))).status,
            (await probe("/icons/%xx")).status,
          ];
        }),
        ["asset", "asset", 404, 404],
      );
      assert.equal(
        await session.page.evaluate(async () =>
          (await fetch("/multipart", { method: "POST" })).json(),
        ),
        null,
      );
      const values = await session.page.evaluate(async () => [
        await (await fetch("/save")).text(),
        await (await fetch("/rollback")).text(),
      ]);
      assert.deepEqual(values, ["ok", "rolled back"]);
      assert.deepEqual(
        await session.page.evaluate(async () =>
          (await fetch("/extras", { method: "POST" })).json(),
        ),
        {
          first: ["dir/a", "dir/b"],
          second: ["dir/z"],
          dirs: ["dir/deep/"],
          last: true,
          range: "345",
          size: 9,
          invalid: true,
        },
      );
      await session.page.evaluate(async () =>
        (await fetch("/object-events", { method: "POST" })).json(),
      );
      await session.page.waitForFunction(
        async () => (await (await fetch("/object-events")).json()).alarmFired,
      );
      await session.page.waitForFunction(
        async () =>
          (await (await fetch("/extras")).json()).queue.join(",") === "1,2",
      );
      // Model one missed UTC schedule without waiting for the next calendar year.
      await session.page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open(
              "cf-workers-native/offline/offline-test",
            );
            open.onsuccess = () => {
              const db = open.result,
                tx = db.transaction("records", "readwrite");
              tx.objectStore("records").put(123456789, ["cron", "0 0 1 1 *"]);
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
              tx.onerror = () => reject(tx.error);
            };
          }),
      );
      assert.equal(
        await session.page.evaluate(async () =>
          (await fetch("/count", { method: "POST" })).text(),
        ),
        "1",
      );
    } finally {
      await session.context.close();
    }
    await writeFile(
      join(root, "migrations/0002.sql"),
      "CREATE TABLE version_info(label TEXT); INSERT INTO version_info VALUES('v2');",
    );
    await bundle();
    session = await open();
    try {
      assert.deepEqual(
        await session.page.evaluate(async () =>
          (await fetch("/multipart")).json(),
        ),
        {
          size: 5 * 1024 * 1024 + 3,
          tail: "end",
          expires: "Fri, 01 Jan 2027 00:00:00 GMT",
        },
      );

      await session.page.waitForFunction(
        async () =>
          (await (await fetch("/extras")).json()).cron === "123456789",
      );
      assert.deepEqual(
        await session.page.evaluate(async () =>
          (await fetch("/extras")).json(),
        ),
        { cache: "device", queue: ["1", "2"], cron: "123456789" },
      );
      assert.deepEqual(
        await session.page.evaluate(async () =>
          (await fetch("/object-events")).json(),
        ),
        { alarmFired: true, newKey: 7, original: 4 },
      );
      assert.equal(
        await session.page.evaluate(async () => (await fetch("/count")).text()),
        "1",
      );
      assert.equal(
        await session.page.evaluate(async () =>
          (await fetch("/release")).text(),
        ),
        "v2",
      );
      assert.equal(
        await session.page.evaluate(async () =>
          (await fetch("/interrupt")).text(),
        ),
        "retained",
      );
      assert.deepEqual(
        await session.page.evaluate(async () => (await fetch("/read")).json()),
        {
          rows: [["日本語1"], ["日本語2"]],
          label: "写真",
          image: [0, 42, 255],
          mime: "image/png",
        },
      );
      assert.match(
        await session.page.evaluate(async () =>
          fetch("/network").then(() => "unexpected", String),
        ),
        /offline/,
      );
      assert.equal(
        await session.page.evaluate(async () =>
          (await fetch("/delete")).text(),
        ),
        "deleted",
      );
      assert.deepEqual(visitor, []);
    } finally {
      await session.context.close();
    }
  },
);

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import {
  compatibilityAliases,
  globalsInjectPath,
} from "../../../../dist/tooling/shared.js";

test(
  "offline delivery recovers independently across WebViews and process termination",
  { timeout: 60000 },
  async (t) => {
    const { outputFiles } = await build({
      entryPoints: [
        fileURLToPath(new URL("./recovery-worker.js", import.meta.url)),
      ],
      bundle: true,
      inject: [globalsInjectPath],
      alias: Object.fromEntries(
        Object.entries(compatibilityAliases()).filter(([name]) =>
          name.includes(":"),
        ),
      ),
      platform: "browser",
      format: "esm",
      write: false,
    });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    context.setDefaultTimeout(10000);
    await context.route("https://app.invalid/**", (route) =>
      route.request().url().endsWith("/worker.js")
        ? route.fulfill({
            contentType: "text/javascript",
            body: outputFiles[0].text,
          })
        : route.fulfill({
            contentType: "text/html",
            body: '<script type="module" src="/worker.js"></script>',
          }),
    );
    async function open() {
      const page = await context.newPage();
      page.on("pageerror", (error) => console.error(error));
      await page.goto("https://app.invalid/");
      await page.waitForFunction(() => typeof window.call === "function");
      return page;
    }
    let a = await open();
    const b = await open();
    const increment = (page) =>
      page.evaluate(() => window.call("/increment?id=counter"));
    assert.equal(await increment(a), "1");
    assert.equal(await increment(b), "2");
    assert.equal(await increment(a), "3");
    const variant = (page, query) =>
      page.evaluate((query) => window.call("/variant?" + query), query);
    assert.equal(await variant(a, "lang=en"), "en");
    await Promise.all([variant(a, "lang=fr&put"), variant(b, "lang=ja&put")]);
    assert.equal(await variant(a, "lang=en"), "en");
    assert.equal(await variant(a, "lang=fr"), "fr");
    assert.equal(await variant(a, "lang=ja"), "ja");
    assert.equal(await variant(a, "lang=de&delete"), "false");
    assert.equal(await variant(b, "lang=fr&delete"), "true");
    assert.equal(await variant(a, "lang=fr"), "miss");
    await b.close();
    await a.waitForFunction(
      () => localStorage.getItem("healthyCron") === "123456",
    );
    await a.evaluate(() =>
      Promise.all([
        window.call("/alarm?id=a-poison"),
        window.call("/alarm?id=b-healthy"),
      ]),
    );
    await a.waitForFunction(
      () => localStorage.getItem("healthyAlarm") === "fired",
    );
    assert.equal(
      await a.evaluate(() => window.call("/write-read?id=ordering")),
      "[2,2,2]",
    );
    await a.waitForFunction(
      () => JSON.parse(localStorage.getItem("legacy") ?? "[]").length === 2,
    );
    assert.deepEqual(
      await a.evaluate(() => JSON.parse(localStorage.getItem("legacy"))),
      [
        [0, false, null],
        [0, false, null],
      ],
    );
    assert.equal(
      await a.evaluate(() => localStorage.getItem("nextAlarm")),
      "42",
    );
    assert.deepEqual(
      await a.evaluate(() => JSON.parse(localStorage.getItem("retry-limit"))),
      [[6, true, null]],
    );
    assert.equal(
      await a.evaluate(() => window.call("/get-alarm?id=retry-limit")),
      "null",
    );
    await a.evaluate(() => window.call("/alarm?id=resume"));
    await a.waitForFunction(() => localStorage.hasOwnProperty("resume"));
    await a.close();
    a = await open();
    await a.waitForFunction(
      () => JSON.parse(localStorage.getItem("resume") ?? "[]").length === 2,
    );
    assert.deepEqual(
      await a.evaluate(() => JSON.parse(localStorage.getItem("resume"))),
      [
        [0, false, null],
        [1, true, null],
      ],
    );
    assert.equal(
      await a.evaluate(() => window.call("/get-alarm?id=resume")),
      "null",
    );
    await a.evaluate(() => window.call("/job"));
    for (const attempt of [1, 2]) {
      await a.waitForFunction(
        (n) => localStorage.getItem("queueAttempt") === String(n),
        attempt,
      );
      await a.close();
      a = await open();
    }
    await a.waitForFunction(
      () => localStorage.getItem("deadLetter") === "poison",
    );
    assert.equal(
      await a.evaluate(() => localStorage.getItem("queueAttempt")),
      "2",
    );
    assert.equal(await variant(a, "lang=en"), "en");
    assert.equal(await variant(a, "lang=ja"), "ja");
  },
);

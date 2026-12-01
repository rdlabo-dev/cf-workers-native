import { readFileSync } from "node:fs";

const template = readFileSync("template.txt", "utf8");

export class Counter {
  constructor(state) {
    this.state = state;
    state.blockConcurrencyWhile(async () => {
      this.n = (await state.storage.get("count")) ?? 0;
    });
  }
  async alarm() {
    await this.state.storage.put("alarmFired", true);
  }
  async fetch(req) {
    if (new URL(req.url).pathname === "/object-events") {
      const storage = this.state.storage;
      if (req.method === "POST") {
        await storage.put({ original: 1, toDelete: 2 });
        await storage.transaction(async (tx) => {
          await tx.put({ original: 4, newKey: 7 });
          await tx.delete("toDelete");
        });
        try {
          await storage.transaction(async (tx) => {
            await tx.put("original", 999);
            throw Error("rollback");
          });
        } catch {}
        await storage.setAlarm(Date.now() + 100);
      }
      return Response.json(Object.fromEntries(await storage.list()));
    }
    if (req.method === "POST") {
      this.n++;
      await this.state.storage.put("count", this.n);
    }
    return new Response(String(this.n));
  }
}
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.KV.put("cron", String(event.scheduledTime)));
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      if (message.body === "retry" && message.attempts === 1)
        message.retry({ delaySeconds: 0 });
      else await env.KV.put("queue-" + message.body, String(message.attempts));
    }
  },
  async fetch(req, { DB, KV, IMAGES, COUNTERS, JOBS, ASSETS }) {
    switch (new URL(req.url).pathname) {
      case "/template":
        return Response.json([template, readFileSync("template.txt", "utf8")]);
      case "/asset-probe":
        return ASSETS.fetch(
          new URL(new URL(req.url).searchParams.get("path"), req.url),
        );
      case "/multipart": {
        if (req.method === "POST") {
          const upload = await IMAGES.createMultipartUpload("large", {
            httpMetadata: new Headers({
              expires: "Fri, 01 Jan 2027 00:00:00 GMT",
            }),
          });
          const first = await upload.uploadPart(
            1,
            new Uint8Array(5 * 1024 * 1024),
          );
          await KV.put("parts", JSON.stringify({ id: upload.uploadId, first }));
          return Response.json(await IMAGES.head("large"));
        }
        const { id, first } = await KV.get("parts", "json");
        const upload = IMAGES.resumeMultipartUpload("large", id);
        const last = await upload.uploadPart(2, "end");
        try {
          await upload.complete([first, { ...last, etag: "stale" }]);
          throw Error("unexpected completion");
        } catch (error) {
          if (!String(error).includes("changed")) throw error;
        }
        const object = await upload.complete([first, last]);
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        return Response.json({
          size: object.size,
          expires: headers.get("expires"),
          tail: await (
            await IMAGES.get("large", { range: { suffix: 3 } })
          ).text(),
        });
      }
      case "/object-events":
        return COUNTERS.getByName("events").fetch(req);
      case "/extras": {
        if (req.method === "POST") {
          await caches.default.put(
            "https://app.invalid/cache",
            new Response("device", {
              headers: { "Cache-Control": "max-age=90" },
            }),
          );
          await JOBS.sendBatch([{ body: "retry" }, { body: "once" }]);
          await Promise.all(
            ["dir/a", "dir/b", "dir/deep/c", "dir/deep/d", "dir/z"].map((key) =>
              IMAGES.put(key, "123456789"),
            ),
          );
          const page = await IMAGES.list({
            prefix: "dir/",
            limit: 2,
            delimiter: "/",
          });
          const next = await IMAGES.list({
            prefix: "dir/",
            limit: 2,
            delimiter: "/",
            cursor: page.cursor,
          });
          const blob = await IMAGES.get("dir/a", {
            range: new Headers({ range: "bytes=2-4" }),
          });
          let invalid = false;
          try {
            await IMAGES.get("dir/a", { range: { offset: 100 } });
          } catch (e) {
            invalid = e.message.endsWith("(10039)");
          }
          return Response.json({
            first: page.objects.map((o) => o.key),
            second: next.objects.map((o) => o.key),
            dirs: next.delimitedPrefixes,
            last: !next.truncated,
            range: await blob.text(),
            size: blob.size,
            invalid,
          });
        }
        return Response.json({
          cache: await (
            await caches.default.match("https://app.invalid/cache")
          )?.text(),
          queue: [await KV.get("queue-once"), await KV.get("queue-retry")],
          cron: await KV.get("cron"),
        });
      }
      case "/count":
        return COUNTERS.get(COUNTERS.idFromName("fixture")).fetch(req);
      case "/save": {
        await Promise.all(
          [1, 2].map((i) =>
            DB.prepare("INSERT INTO notes VALUES (?,?)")
              .bind(i, "日本語" + i)
              .run(),
          ),
        );
        await KV.put("title", "写真");
        await IMAGES.put("a/b", new Uint8Array([0, 42, 255]), {
          httpMetadata: { contentType: "image/png" },
        });
        return new Response("ok");
      }
      case "/rollback": {
        try {
          await DB.batch([
            DB.prepare("DELETE FROM notes WHERE id=1"),
            DB.prepare("INSERT INTO notes VALUES(2,'duplicate')"),
          ]);
        } catch {
          return new Response("rolled back");
        }
        throw Error("expected rejected batch");
      }
      case "/interrupt": {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([13]));
            controller.error(Error("cancelled upload"));
          },
        });
        try {
          await IMAGES.put("a/b", stream);
        } catch {
          return new Response("retained");
        }
        throw Error("Interrupted upload succeeded");
      }
      case "/release":
        return new Response(
          await DB.prepare("SELECT label FROM version_info").first("label"),
        );
      case "/delete":
        await IMAGES.delete(["a/b"]);
        return new Response(
          (await IMAGES.head("a/b")) === null ? "deleted" : "error",
        );
      case "/network":
        return fetch("https://outside.invalid/");
      default: {
        const image = await IMAGES.get("a/b");
        return Response.json({
          rows: await DB.prepare("SELECT title FROM notes ORDER BY id").raw(),
          label: await KV.get("title"),
          image: [...new Uint8Array(await image.arrayBuffer())],
          mime: image.httpMetadata.contentType,
        });
      }
    }
  },
};

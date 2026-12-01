import app from "./app/dist/ssr/index.js";
import driver from "./driver.js?raw";

const report = (data) =>
  localStorage.setItem(
    "proof-" + data.stage,
    "CFW_OFFLINE_REPORT:" +
      btoa(unescape(encodeURIComponent(JSON.stringify(data)))) +
      "!",
  );
const login =
  '<!doctype html><html><body><main><h1>Local account</h1><form><input name="email" type="email" required><input name="password" type="password" required><button name="action" value="sign-up">Register</button><button name="action" value="sign-in">Sign in</button></form><p role="alert"></p></main><script>document.querySelector("form").onsubmit=async e=>{e.preventDefault();const values=Object.fromEntries(new FormData(e.target));const response=await fetch("/api/auth/"+e.submitter.value+"/email",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...values,name:"Local account"})});if(response.ok)location.href="/";else document.querySelector("[role=alert]").textContent=await response.text();};</script></body></html>';
export default class OfflineVoidFixture extends app {
  async fetch(request) {
    const env = this.env;
    try {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/__cookie/")) {
        if (request.method === "POST")
          return new Response(null, {
            headers: {
              "set-cookie":
                path === "/__cookie/login"
                  ? "slash=present; Path=/__cookie/account/; HttpOnly"
                  : "encoded=present; HttpOnly",
            },
          });
        const expected =
          path === "/__cookie/account/" ? "slash=present" : "encoded=present";
        const received = (request.headers.get("cookie") || "").split("; ");
        return new Response(null, {
          status: received.includes(expected) ? 204 : 401,
        });
      }
      if (path === "/__offline_report") {
        report(await request.json());
        return new Response(null, { status: 204 });
      }
      if (path === "/__delivered_attempt")
        return new Response(await env.STATE.get("delivered-attempt"));
      if (path === "/__job_started")
        return new Response(await env.STATE.get("started"));
      let response;
      if (path === "/login")
        response = new Response(login, {
          headers: { "content-type": "text/html" },
        });
      else if (path === "/files" || path.startsWith("/file/")) {
        const profile = await super.fetch(
          new Request(new URL("/api/profile", request.url), {
            headers: request.headers,
          }),
        );
        if (!profile.ok) return profile;
        if (path === "/files" && request.method === "POST") {
          const files = (await request.formData()).getAll("files");
          for (const file of files)
            await env.FILES.put(file.name, file.stream(), {
              httpMetadata: { contentType: file.type },
            });
          await env.THUMBNAILS.send({ key: "photo.png" });
          response = new Response(null, { status: 201 });
        } else if (path === "/files")
          response = Response.json(
            (await env.FILES.list()).objects.map((x) => x.key),
          );
        else {
          const obj = await env.FILES.get(path.slice(6), {
            range: request.headers,
          });
          if (!obj) return new Response(null, { status: 404 });
          const headers = new Headers();
          obj.writeHttpMetadata(headers);
          if (obj.range)
            headers.set(
              "content-range",
              "bytes " +
                obj.range.offset +
                "-" +
                (obj.range.offset + obj.range.length - 1) +
                "/" +
                obj.size,
            );
          response = new Response(obj.body, {
            headers,
            status: obj.range ? 206 : 200,
          });
        }
      } else response = await super.fetch(request);
      if (
        response.headers.get("content-type")?.includes("text/html") &&
        !path.startsWith("/assets/")
      )
        return new Response(
          (await response.text())
            .replace(
              "<head>",
              '<head><meta name="viewport" content="width=device-width,initial-scale=1">',
            )
            .replace("</body>", () => "<script>" + driver + "</script></body>"),
          response,
        );
      return response;
    } catch (error) {
      report({
        stage: "failure",
        error: String(error),
        stack: error.stack,
        path: new URL(request.url).pathname,
      });
      throw error;
    }
  }
  async queue(batch) {
    const env = this.env;
    for (const message of batch.messages) {
      const source = await env.FILES.get(message.body.key);
      const thumbnail = await env.IMAGES.input(source.body)
        .transform({ width: 32, height: 32, fit: "contain", rotate: 90 })
        .output({ format: "image/png" });
      // Simulate process death after transformation, before the result is committed.
      if (!(await env.STATE.get("started"))) {
        await env.STATE.put("started", "1");
        await new Promise(() => {});
      }
      if (message.attempts < 2)
        throw Error("Expected redelivery after process death");
      await env.FILES.put("thumbnail.png", thumbnail.image(), {
        httpMetadata: { contentType: thumbnail.contentType() },
      });
      await env.STATE.put("delivered-attempt", String(message.attempts));
      message.ack();
    }
  }
}

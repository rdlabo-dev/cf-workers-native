import { platformNativeCall } from "../../../browser/fetch/native-network.js";
import { Headers as WorkerHeaders } from "../../../browser/headers/index.js";
import { omitsRequestCredentials } from "../../../browser/request/index.js";
import { scopedCookie } from "../cookies.js";

const jars = new Map<string, Promise<string>>();
function cookieOrigin(origin: string) {
  let pending = jars.get(origin);
  if (!pending) {
    pending = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(origin))
      .then(
        (hash) =>
          "https://" +
          Array.from(new Uint8Array(hash, 0, 20), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("") +
          ".offline.invalid",
      );
    jars.set(origin, pending);
  }
  return pending;
}

export async function offlineRequest(
  request: Request,
  invoke: (request: Request) => Response | Promise<Response>,
) {
  const native = omitsRequestCredentials(request)
    ? undefined
    : platformNativeCall();
  const url = new URL(request.url);
  // Keep offline sessions isolated from any deployment at the logical origin.
  const jar = native ? new URL(await cookieOrigin(url.origin)) : undefined;
  if (jar) jar.pathname = url.pathname;
  const headers = new WorkerHeaders(request.headers);
  headers.delete("cookie");
  if (native && jar) {
    const value = (await native("WorkersCapacitor", "cookiesGet", {
      url: jar.href,
      offline: true,
    })) as { cookie?: string };
    if (value.cookie) headers.set("cookie", value.cookie);
  }
  for (const name of ["origin", "referer"]) {
    const value = headers.get(name);
    if (!value || !globalThis.location) continue;
    try {
      const source = new URL(value);
      if (
        source.protocol === location.protocol &&
        source.host === location.host
      )
        headers.set(
          name,
          name === "origin"
            ? url.origin
            : url.origin + source.pathname + source.search,
        );
    } catch {
      /* Preserve invalid origins for application validation. */
    }
  }
  const result = await invoke(
    new Request(request, { headers: headers as unknown as Headers }),
  );
  const responseHeaders = new WorkerHeaders(result.headers);
  const cookies = responseHeaders
    .getSetCookie()
    .flatMap((value) => scopedCookie(value, url));
  if (cookies.length && native && jar)
    await native("WorkersCapacitor", "cookiesSet", {
      url: jar.href,
      offline: true,
      cookies,
    });
  responseHeaders.delete("set-cookie");
  if (responseHeaders.get("content-type")?.startsWith("text/html"))
    responseHeaders.append(
      "Content-Security-Policy",
      "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-src 'none'; object-src 'none'",
    );
  return new Response(result.body, {
    status: result.status,
    statusText: result.statusText,
    headers: responseHeaders as unknown as Headers,
  });
}

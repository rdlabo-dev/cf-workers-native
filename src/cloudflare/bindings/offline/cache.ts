import type { OfflineStore } from "./store.js";
import { getRequestBindings } from "../../../shared/request-context.js";

type Cached = {
  status: number;
  statusText: string;
  headers: [string, string][];
  bytes: Blob | ArrayBuffer;
  expires: number;
  vary: [string, string | null][];
};
// The first offline format stored one entry at each URL.
function variants(value?: Cached | Cached[]): Cached[] {
  return value ? (Array.isArray(value) ? value : [value]) : [];
}
function matches(entry: Cached, request: Request) {
  return entry.vary.every(
    ([name, value]) => request.headers.get(name) === value,
  );
}
function requestKey(input: RequestInfo | URL) {
  const request =
    typeof input === "object" && "headers" in input
      ? input
      : new Request(input);
  const url = new URL(request.url);
  url.hash = "";
  return { request, url: url.href };
}
class LocalCache {
  constructor(
    private store: OfflineStore,
    private name: string,
  ) {}
  async put(input: RequestInfo | URL, response: Response) {
    const { request, url } = requestKey(input);
    if (
      request.method !== "GET" ||
      response.status === 206 ||
      response.headers
        .get("vary")
        ?.split(",")
        .some((h) => h.trim() === "*")
    )
      throw new TypeError("Response cannot be cached");
    const control = response.headers.get("cache-control") ?? "";
    if (
      response.headers.has("set-cookie") ||
      /(?:^|,)\s*(?:no-store|private|no-cache)\b/i.test(control)
    )
      return;
    const ttl =
      /(?:^|,)\s*s-maxage=(\d+)/i.exec(control) ??
      /(?:^|,)\s*max-age=(\d+)/i.exec(control);
    const expires = ttl
      ? Date.now() + Number(ttl[1]) * 1000
      : Date.parse(response.headers.get("expires") ?? "");
    const vary = (response.headers.get("vary") ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean)
      .map((h) => [h, request.headers.get(h)] as [string, string | null]);
    const entry: Cached = {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
      bytes: await response.blob(),
      expires: Number.isFinite(expires) ? expires : Date.now() + 300000,
      vary,
    };
    await this.store.transaction("readwrite", (records) => {
      const key = ["cache", this.name, url];
      const read = records.get(key);
      read.onsuccess = () => {
        const retained = variants(read.result).filter(
          (old) => old.expires > Date.now() && !matches(old, request),
        );
        records.put([...retained, entry], key);
      };
    });
  }
  async match(input: RequestInfo | URL, options?: { ignoreMethod?: boolean }) {
    const { request, url } = requestKey(input);
    if (request.method !== "GET" && !options?.ignoreMethod) return;
    const stored = await this.store.read<Cached | Cached[]>([
      "cache",
      this.name,
      url,
    ]);
    const object = variants(stored).find(
      (entry) => entry.expires > Date.now() && matches(entry, request),
    );
    if (!object) return;
    const headers = new Headers(object.headers);
    if (
      request.headers.has("if-none-match") &&
      request.headers.get("if-none-match") === headers.get("etag")
    )
      return new Response(null, { status: 304, headers });
    return new Response(
      [204, 205, 304].includes(object.status) ? null : object.bytes,
      { status: object.status, statusText: object.statusText, headers },
    );
  }
  async delete(input: RequestInfo | URL, options?: { ignoreMethod?: boolean }) {
    const { request, url } = requestKey(input);
    if (request.method !== "GET" && !options?.ignoreMethod) return false;
    return this.store.transaction<boolean>("readwrite", (records, finish) => {
      const key = ["cache", this.name, url],
        read = records.get(key);
      read.onsuccess = () => {
        const entries = variants(read.result);
        const retained = entries.filter((entry) => !matches(entry, request));
        const removed = entries.length !== retained.length;
        if (removed) {
          if (retained.length) records.put(retained, key);
          else records.delete(key);
        }
        finish(removed);
      };
    });
  }
}
const cacheScopes = new WeakMap<
  object,
  { default: LocalCache; open: (name: string) => Promise<LocalCache> }
>();
let owners = 0;
let restore: (() => void) | undefined;
export function installOfflineCaches(store: OfflineStore, env: object) {
  cacheScopes.set(env, {
    default: new LocalCache(store, "default"),
    open: async (name) => new LocalCache(store, "named:" + name),
  });
  if (!owners++) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
    const browser = globalThis.caches;
    const get = () => cacheScopes.get(getRequestBindings() ?? {}) ?? browser;
    Object.defineProperty(globalThis, "caches", { configurable: true, get });
    restore = () => {
      if (Object.getOwnPropertyDescriptor(globalThis, "caches")?.get !== get)
        return;
      if (previous) Object.defineProperty(globalThis, "caches", previous);
      else Reflect.deleteProperty(globalThis, "caches");
    };
  }
  return () => {
    cacheScopes.delete(env);
    if (!--owners) restore?.();
  };
}

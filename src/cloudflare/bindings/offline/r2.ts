import { createHash } from "../../../compat/crypto/hash.js";
import { multipartUpload } from "./multipart.js";
import type { OfflineStore } from "./store.js";
const metadataHeaders = [
  ["contentType", "content-type"],
  ["contentLanguage", "content-language"],
  ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"],
  ["cacheControl", "cache-control"],
] as const;
type HttpMetadata = Partial<
  Record<(typeof metadataHeaders)[number][0], string>
> & {
  cacheExpiry?: Date;
};
type Metadata = {
  httpMetadata?: HttpMetadata;
  customMetadata?: Record<string, string>;
};
type PutOptions = Omit<Metadata, "httpMetadata"> & {
  httpMetadata?: HttpMetadata | Headers;
};
function normalizeMetadata(
  value: Metadata["httpMetadata"] | Headers | undefined,
) {
  if (!value || !(value instanceof Headers)) return value;
  const metadata: HttpMetadata = {};
  for (const [key, header] of metadataHeaders) {
    const entry = value.get(header);
    if (entry !== null) metadata[key] = entry;
  }
  const expires = Date.parse(value.get("expires") ?? "");
  if (Number.isFinite(expires)) metadata.cacheExpiry = new Date(expires);
  return metadata;
}
type StoredObject = Metadata & {
  bytes: ArrayBuffer | Blob;
  uploaded: Date;
  version: string;
  etag: string;
};
function describe(key: string, object: StoredObject) {
  const { bytes, ...metadata } = object;
  return {
    ...metadata,
    key,
    size: bytes instanceof Blob ? bytes.size : bytes.byteLength,
    httpEtag: '"' + metadata.etag + '"',
    writeHttpMetadata(headers: Headers) {
      const http = metadata.httpMetadata;
      if (!http) return;
      for (const [key, header] of metadataHeaders) {
        if (http[key] !== undefined) headers.set(header, http[key]);
      }
      if (http.cacheExpiry)
        headers.set("expires", http.cacheExpiry.toUTCString());
    },
  };
}
export class LocalBucket {
  constructor(
    private readonly store: OfflineStore,
    private readonly name: string,
  ) {}
  private key(key: string) {
    return ["r2", this.name, key];
  }
  async put(key: string, value: BodyInit | null, options: PutOptions = {}) {
    if (
      Object.keys(options).some(
        (name) => !["httpMetadata", "customMetadata"].includes(name),
      )
    )
      throw new Error("Unsupported offline R2 put option");
    const bytes = await new Response(value).arrayBuffer();
    const etag = createHash("md5").update(new Uint8Array(bytes)).digest("hex");
    const object = {
      customMetadata: options.customMetadata,
      httpMetadata: normalizeMetadata(options.httpMetadata),
      bytes: new Blob([bytes]),
      uploaded: new Date(),
      version: crypto.randomUUID(),
      etag,
    };
    await this.store.put(this.key(key), object);
    return describe(key, object);
  }
  async createMultipartUpload(key: string, options: PutOptions = {}) {
    if (
      Object.keys(options).some(
        (k) => k !== "httpMetadata" && k !== "customMetadata",
      )
    )
      throw new Error("Unsupported offline multipart option");
    const id = crypto.randomUUID();
    await this.store.put(["r2-upload", this.name, key, id], {
      httpMetadata: normalizeMetadata(options.httpMetadata),
      customMetadata: options.customMetadata,
    });
    return this.resumeMultipartUpload(key, id);
  }
  resumeMultipartUpload(key: string, uploadId: string) {
    return multipartUpload(
      this.store,
      this.name,
      key,
      uploadId,
      (records, metadata: Metadata, bytes, etag) => {
        const object = {
          ...metadata,
          bytes,
          etag,
          version: crypto.randomUUID(),
          uploaded: new Date(),
        };
        records.put(object, this.key(key));
        return describe(key, object);
      },
    );
  }
  async list({
    prefix = "",
    delimiter,
    limit = 1000,
    cursor,
    startAfter,
    include = [],
  }: {
    prefix?: string;
    delimiter?: string;
    limit?: number;
    cursor?: string;
    startAfter?: string;
    include?: ("httpMetadata" | "customMetadata")[];
  } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new RangeError("Invalid R2 list limit");
    const after = cursor === undefined ? startAfter : JSON.parse(cursor);
    if (after !== undefined && typeof after !== "string")
      throw new TypeError("Invalid R2 cursor");
    const lower = after !== undefined && after >= prefix ? after : prefix;
    const range = IDBKeyRange.bound(
      this.key(lower),
      ["r2", this.name, []],
      lower === after,
      true,
    );
    const objects: ReturnType<typeof describe>[] = [];
    const delimitedPrefixes: string[] = [];
    let last: string | undefined;
    return this.store.transaction<{
      objects: typeof objects;
      delimitedPrefixes: string[];
      truncated: boolean;
      cursor?: string;
    }>("readonly", (store, finish) => {
      const scan = store.openCursor(range);
      scan.onsuccess = () => {
        const row = scan.result;
        const key = row && (row.key as string[])[2];
        if (key === null || !key.startsWith(prefix))
          return finish({ objects, delimitedPrefixes, truncated: false });
        const split = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
        const group =
          split < 0 ? undefined : key.slice(0, split + delimiter!.length);
        if (!group || group !== delimitedPrefixes.at(-1)) {
          if (objects.length + delimitedPrefixes.length === limit)
            return finish({
              objects,
              delimitedPrefixes,
              truncated: true,
              cursor: JSON.stringify(last),
            });
          if (group) delimitedPrefixes.push(group);
          else {
            const value: StoredObject = row!.value;
            if (!include.includes("httpMetadata")) delete value.httpMetadata;
            if (!include.includes("customMetadata"))
              delete value.customMetadata;
            objects.push(describe(key, value));
          }
        }
        last = key;
        row!.continue();
      };
    });
  }
  async get(
    key: string,
    options?: {
      range?: Headers | { offset?: number; length?: number; suffix?: number };
    },
  ) {
    if (options && Object.keys(options).some((name) => name !== "range"))
      throw new Error("Unsupported offline R2 get option");
    const object = await this.store.read<StoredObject>(this.key(key));
    if (!object) return null;
    const details = describe(key, object);
    let spec = options?.range;
    if (spec && "get" in spec) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(spec.get("range") ?? "");
      spec =
        match && (match[1] || match[2])
          ? match[1]
            ? {
                offset: Number(match[1]),
                length: match[2]
                  ? Number(match[2]) - Number(match[1]) + 1
                  : undefined,
              }
            : { suffix: Number(match[2]) }
          : undefined;
    }
    let range;
    if (spec) {
      const offset =
        spec.suffix === undefined
          ? (spec.offset ?? 0)
          : Math.max(0, details.size - spec.suffix);
      const length = Math.min(
        spec.length ?? details.size,
        details.size - offset,
      );
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length <= 0 ||
        (spec.suffix !== undefined &&
          (!Number.isSafeInteger(spec.suffix) ||
            spec.suffix <= 0 ||
            spec.offset !== undefined ||
            spec.length !== undefined))
      )
        throw new RangeError("Requested range is not satisfiable (10039)");
      range = { offset, length };
    }
    const bytes =
      object.bytes instanceof Blob ? object.bytes : new Blob([object.bytes]);
    const response = new Response(
      range ? bytes.slice(range.offset, range.offset + range.length) : bytes,
    );
    return {
      ...details,
      range,
      body: response.body!,
      get bodyUsed() {
        return response.bodyUsed;
      },
      arrayBuffer: () => response.arrayBuffer(),
      text: () => response.text(),
      json: () => response.json(),
      blob: () => response.blob(),
    };
  }
  async head(key: string) {
    const object = await this.store.read<StoredObject>(this.key(key));
    return object ? describe(key, object) : null;
  }
  delete(key: string | string[]) {
    return this.store.remove(
      (Array.isArray(key) ? key : [key]).map((value) => this.key(value)),
    );
  }
}

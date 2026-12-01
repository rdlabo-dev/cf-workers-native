import { createHash } from "../../../compat/crypto/hash.js";
import type { OfflineStore } from "./store.js";
export type Part = { partNumber: number; etag: string };
type StoredPart = Part & { bytes: Blob };
export function multipartUpload<M extends object, T>(
  store: OfflineStore,
  bucket: string,
  key: string,
  uploadId: string,
  commit: (records: IDBObjectStore, metadata: M, blob: Blob, etag: string) => T,
) {
  const prefix = ["r2-upload", bucket, key, uploadId];
  const range = IDBKeyRange.bound(prefix, [...prefix, []]);
  const active = <R>(
    run: (
      records: IDBObjectStore,
      metadata: M,
      done: (value: R) => void,
      fail: (error: unknown) => void,
    ) => void,
  ) =>
    store.transaction<R>("readwrite", (records, done, fail) => {
      const read = records.get(prefix);
      read.onsuccess = () => {
        try {
          if (read.result === undefined)
            throw new Error("Multipart upload does not exist");
          run(records, read.result, done, fail);
        } catch (error) {
          fail(error);
        }
      };
    });
  return {
    key,
    uploadId,
    async uploadPart(partNumber: number, value: BodyInit) {
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000)
        throw new RangeError("Invalid multipart part number");
      const bytes = await new Response(value).arrayBuffer();
      const part = {
        partNumber,
        etag: createHash("md5").update(new Uint8Array(bytes)).digest("hex"),
      };
      await active((records) => {
        records.put({ ...part, bytes: new Blob([bytes]) }, [
          ...prefix,
          partNumber,
        ]);
      });
      return part;
    },
    async abort() {
      await store.transaction("readwrite", (records) => {
        records.delete(range);
      });
    },
    async complete(parts: Part[]) {
      const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      if (
        !ordered.length ||
        ordered.length > 10000 ||
        new Set(ordered.map((p) => p.partNumber)).size !== ordered.length
      )
        throw new Error("Invalid multipart completion list");
      return active<T>((records, metadata, done, fail) => {
        const blobs: Blob[] = [];
        const hash = createHash("md5");
        let index = 0;
        function next() {
          const expected = ordered[index],
            read = records.get([...prefix, expected.partNumber]);
          read.onsuccess = () => {
            try {
              const part: StoredPart | undefined = read.result;
              if (!part || part.etag !== expected.etag)
                throw new Error("Multipart part is missing or has changed");
              if (
                index < ordered.length - 1 &&
                (part.bytes.size < 5 * 1024 * 1024 ||
                  (index > 0 && part.bytes.size !== blobs[0].size))
              )
                throw new RangeError(
                  "Multipart non-final parts must have equal size and be at least 5 MiB",
                );
              if (index > 0 && part.bytes.size > blobs[0].size)
                throw new RangeError("Invalid final multipart part size");
              blobs.push(part.bytes);
              hash.update(
                Uint8Array.from(part.etag.match(/../g)!, (n) =>
                  parseInt(n, 16),
                ),
              );
              if (++index < ordered.length) {
                next();
                return;
              }
              done(
                commit(
                  records,
                  metadata,
                  new Blob(blobs),
                  hash.digest("hex") + "-" + blobs.length,
                ),
              );
              records.delete(range);
            } catch (error) {
              fail(error);
            }
          };
        }
        next();
      });
    },
  };
}

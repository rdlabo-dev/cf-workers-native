import { serverOnlyFiles } from "./server-only.js";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Only explicitly selected public runtime files enter the mobile filesystem. */
export async function readWorkerFiles(
  root: string,
  extra: string[] = [],
  serverOnly: string[] = [],
) {
  const denied = serverOnlyFiles(root, serverOnly);
  const files = new Set(extra.map((file) => resolve(root, file)));
  if (!files.size) return undefined;
  const map: Record<string, { base64: string; bundlePath?: string }> = {};
  for (const file of [...files].sort()) {
    denied.assertPublic(file);
    const path = relative(root, file);
    map[file.replaceAll("\\", "/")] = {
      base64: (await readFile(file)).toString("base64"),
      bundlePath:
        isAbsolute(path) || path.startsWith(".." + sep)
          ? undefined
          : "/bundle/" + path.split(sep).join("/"),
    };
  }
  return JSON.stringify(map);
}

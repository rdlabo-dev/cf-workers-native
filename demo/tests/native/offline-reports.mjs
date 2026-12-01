import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const exec = promisify(execFile);
const app = "jp.rdlabo.workerscapacitor.opennext";
export function offlineReports(origin, platform, device) {
  const reports = [];
  const collect = (text) => {
    for (const [, encoded] of text.matchAll(
      /CFW_OFFLINE_REPORT:([A-Za-z0-9+/=]+)!/g,
    )) {
      const data = JSON.parse(Buffer.from(encoded, "base64").toString());
      if (!reports.some((r) => r.stage === data.stage)) reports.push(data);
    }
  };
  const backend = {
    url: new URL(origin),
    reports,
    close: async () => {},
    async refresh() {
      if (platform === "ios") {
        const { stdout } = await exec("xcrun", [
          "simctl",
          "get_app_container",
          device,
          app,
          "data",
        ]);
        const library = join(stdout.trim(), "Library", "WebKit");
        for (const file of await readdir(library, { recursive: true }).catch(
          () => [],
        )) {
          if (!file.endsWith("localstorage.sqlite3")) continue;
          const db = new DatabaseSync(join(library, file), {
            readOnly: true,
          });
          try {
            for (const { value } of db
              .prepare("select value from ItemTable where key like 'proof-%'")
              .all()) {
              const buf = Buffer.from(value);
              collect(buf.toString());
              collect(buf.toString("utf16le"));
            }
          } finally {
            db.close();
          }
        }
      } else {
        const { stdout } = await exec(
          "adb",
          [
            "-s",
            device,
            "exec-out",
            "run-as",
            app,
            "tar",
            "cf",
            "-",
            "app_webview/Default/Local Storage/leveldb",
          ],
          { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 },
        );
        collect(stdout.toString("latin1"));
        collect(stdout.toString("utf16le"));
      }
    },
  };
  return backend;
}

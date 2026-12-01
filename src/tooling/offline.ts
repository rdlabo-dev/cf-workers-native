import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import mime from "mime";
import ignore from "ignore";
import type { OfflineAssets } from "../cloudflare/bindings/offline/runtime.js";
import type { serverBindings } from "../cloudflare/bindings/config.js";
import { serverOnlyFiles } from "./server-only.js";
import { assertSeparatePublicAssets } from "./build-isolation.js";

export async function compileOffline(
  entry: string,
  root: string,
  bindings: Awaited<ReturnType<typeof serverBindings>>,
  serverOnly?: string[],
  publicDir?: string,
) {
  const { config, objects, d1, kv, r2, producers, consumers, images, crons } =
    bindings.offline!;
  const directory = bindings.config ? dirname(bindings.config) : root;
  const denied = serverOnlyFiles(root, serverOnly);
  const inputs: string[] = [];
  async function read(path: string) {
    denied.assertPublic(path);
    inputs.push(path);
    return readFile(path);
  }
  const declar = config.assets as
    | {
        directory: string;
        binding?: string;
        not_found_handling?: string;
        run_worker_first?: boolean | string[];
        html_handling?: string;
      }
    | undefined;
  let assets: OfflineAssets | undefined;
  if (declar) {
    const dir = resolve(directory, declar.directory);
    if (publicDir) assertSeparatePublicAssets(publicDir, dir);
    const ignored = ignore();
    const exclusion = join(dir, ".assetsignore");
    if (existsSync(exclusion)) ignored.add((await read(exclusion)).toString());
    const files: Record<string, [string, string]> = Object.create(null);
    async function visit(relative: string) {
      for (const item of await readdir(join(dir, relative), {
        withFileTypes: true,
      })) {
        const path = relative + item.name;
        if (
          (item.name.startsWith(".") &&
            !(path === ".vite" && item.isDirectory())) ||
          (relative === ".vite/" && path !== ".vite/manifest.json") ||
          ignored.ignores(path + (item.isDirectory() ? "/" : ""))
        )
          continue;
        if (item.isSymbolicLink())
          throw new Error("Unsupported offline asset symlink: " + path);
        if (item.isDirectory()) {
          await visit(path + "/");
          continue;
        }
        if (!item.isFile()) continue;
        if (join(dir, path) === bindings.config)
          throw new Error(
            "Exclude the Wrangler configuration from offline assets with .assetsignore",
          );
        if (["_headers", "_redirects"].includes(path))
          throw new Error("Unsupported offline asset control file: " + path);
        files["/" + path] = [
          mime.getType(path) ?? "application/octet-stream",
          (await read(join(dir, path))).toString("base64"),
        ];
      }
    }
    if (
      declar.html_handling ||
      (declar.not_found_handling &&
        !["none", "single-page-application"].includes(
          declar.not_found_handling,
        ))
    )
      throw new Error("Unsupported offline ASSETS HTML routing");
    if (
      Array.isArray(declar.run_worker_first) &&
      declar.run_worker_first.some(
        (path) => path !== "/**" && !/^\/[^*!]*\*?$/.test(path),
      )
    )
      throw new Error("Unsupported offline run_worker_first pattern");
    await visit("");
    assets = {
      binding: declar.binding,
      files,
      workerFirst: Array.isArray(declar.run_worker_first)
        ? declar.run_worker_first.map((path) => (path === "/**" ? "/*" : path))
        : (declar.run_worker_first ?? false),
      spa: declar.not_found_handling === "single-page-application",
    };
  }
  const migrations: Record<string, [string, string][]> = Object.create(null);
  for (const name of d1) {
    migrations[name] = [];
    const declaration = (
      config.d1_databases as
        | {
            binding: string;
            migrations_dir?: string;
            migrations_table?: string;
            migrations_pattern?: string;
          }[]
        | undefined
    )?.find((db) => db.binding === name);
    if (
      (declaration?.migrations_table &&
        declaration.migrations_table !== "d1_migrations") ||
      (declaration?.migrations_pattern &&
        declaration.migrations_pattern !== "*.sql")
    )
      throw new Error(
        "Unsupported offline D1 migration table or pattern for " + name,
      );
    const path = resolve(
      directory,
      declaration?.migrations_dir ?? "migrations",
    );
    if (declaration?.migrations_dir && !existsSync(path))
      throw new Error(
        `Offline D1 binding ${name} cannot find migrations_dir: ${path}`,
      );
    if (existsSync(path))
      for (const file of (await readdir(path))
        .filter((f) => f.endsWith(".sql"))
        .sort())
        migrations[name].push([
          file,
          (await read(join(path, file))).toString(),
        ]);
  }
  const runtime = (file: string) =>
    JSON.stringify(
      fileURLToPath(
        new URL(
          "../cloudflare/bindings/offline/" + file + ".js",
          import.meta.url,
        ),
      ),
    );
  const classes = [...new Set(Object.values(objects))];
  for (const name of classes)
    if (!/^[A-Za-z_$][\w$]*$/.test(name))
      throw new Error("Invalid offline Durable Object export: " + name);
  const plan = {
    name: String(config.name ?? "default"),
    kv,
    r2,
    objects,
    producers,
    consumers,
    images,
    assets,
    migrations,
    crons,
  };

  const wasm = d1.length
    ? (
        await readFile(
          fileURLToPath(
            import.meta.resolve("sql.js/dist/sql-wasm-browser.wasm"),
          ),
        )
      ).toString("base64")
    : "";
  if (crons.length) {
    const { nextSchedule } =
      await import("../cloudflare/bindings/offline/scheduled.js");
    for (const cron of crons) nextSchedule(cron, Date.now());
  }
  const imports = classes.map(
    (name, i) => JSON.stringify(name) + " as objectClass" + i,
  );
  const constructors = classes.map(
    (name, i) => `[${JSON.stringify(name)}]: objectClass${i}`,
  );
  const databases = d1.length
    ? "store => Object.fromEntries(Object.entries(plan.migrations).map(([name, files]) => [name, new LocalD1(store, name, wasm, files)]))"
    : "() => ({})";
  const local = `import worker, { ${imports.join(", ")} } from ${JSON.stringify(entry)};
import { offlineWorker } from ${runtime("runtime")};
${d1.length ? `import { LocalD1 } from ${runtime("d1")};` : ""}
${crons.length ? `import {startSchedules} from ${runtime("scheduled")};` : ""}
const wasm = ${JSON.stringify(wasm)};
const plan = JSON.parse(${JSON.stringify(JSON.stringify(plan))});
const classes = { ${constructors.join(", ")} };
export default () => offlineWorker(worker, plan, classes, ${databases}${crons.length ? `,(store, fire)=>startSchedules(store,plan.name,plan.crons,fire)` : ""});`;
  const reason = "Offline execution uses persistent on-device bindings";
  return {
    mode: "worker" as const,
    reason,
    local,
    selector: "export function needsRemote(){return false}",
    inputs,
    routes: [
      { router: "worker", method: "all", path: "*", remote: false, reason },
    ],
  };
}

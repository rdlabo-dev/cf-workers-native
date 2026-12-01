import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const sample = fileURLToPath(new URL("../../../void/", import.meta.url));
export const root = fileURLToPath(
  new URL("../../../artifacts/void-offline/app/", import.meta.url),
);
await mkdir(root, { recursive: true });
for (const file of [
  "pages",
  "routes",
  "db",
  "vite.config.ts",
  "void.config.ts",
  "package.json",
  "void.lock.json",
])
  await cp(join(sample, file), join(root, file), { recursive: true });
await symlink(
  join(sample, "node_modules"),
  join(root, "node_modules"),
  "dir",
).catch((e) => {
  if (e.code !== "EEXIST") throw e;
});
await cp(join(sample, "offline-fixture/auth.ts"), join(root, "auth.ts"));
await cp(
  join(sample, "offline-fixture/profile.ts"),
  join(root, "routes/api/profile.ts"),
);
const page = join(root, "pages/index.server.ts");
const source = await readFile(page, "utf8");
await writeFile(
  page,
  'import { requireAuth } from "void/auth";\n' +
    source
      .replace("async () => {", "async (c) => {\nrequireAuth(c);")
      .replace(
        "async (_c, { body }) => {",
        "async (c, { body }) => {\nrequireAuth(c);",
      ),
);
const component = join(root, "Attachments.tsx");
await cp(join(sample, "offline-fixture/attachments.tsx"), component);
const home = join(root, "pages/index.tsx");
await writeFile(
  home,
  'import Attachments from "../Attachments";\n' +
    (await readFile(home, "utf8")).replace("</main>", "<Attachments /></main>"),
);
execFileSync(
  process.execPath,
  [join(sample, "node_modules/void/dist/cli/cli.mjs"), "db", "generate"],
  { cwd: root, stdio: "inherit" },
);
execFileSync(
  process.execPath,
  [join(sample, "node_modules/vite/bin/vite.js"), "build"],
  { cwd: root, stdio: "inherit" },
);

const configFile = join(root, "dist/ssr/wrangler.json");
const config = JSON.parse(await readFile(configFile, "utf8"));
config.d1_databases[0].migrations_dir = "../../db/migrations";
config.kv_namespaces = [{ binding: "STATE" }];
config.r2_buckets = [{ binding: "FILES" }];
config.images = { binding: "IMAGES" };
config.queues = {
  producers: [{ binding: "THUMBNAILS", queue: "thumbnails" }],
  consumers: [{ queue: "thumbnails", max_retries: 2 }],
};
await writeFile(configFile, JSON.stringify(config));

// Serve the viewer locally in this acceptance app, using the same Worker asset route as its React bundle.
const pdfRoot = join(sample, "node_modules/pdfjs-dist");
for (const name of ["pdf.min.mjs", "pdf.worker.min.mjs"])
  await cp(
    join(pdfRoot, "legacy/build", name),
    join(root, "dist/client/assets", name),
  );
await cp(
  join(pdfRoot, "LICENSE"),
  join(root, "dist/client/assets", "pdfjs-LICENSE.txt"),
);

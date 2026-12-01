# Run a Worker and store its data on the device

Set `execution: "offline"` on the mobile Vite or esbuild plugin. The build bundles the complete Worker, its declared static assets and SQLite when a D1 binding is present. The installed app can initialize its database on first launch without a development server, Cloudflare credentials or a connection.

## Install and build the mobile app

1. Set up Capacitor 8 using [the installation steps](integration.md#2-install-capacitor-and-this-package). Stable npm releases through `0.1.8` predate offline execution. Pin a published version that contains this feature, or [install a tarball built from this revision](native-embedding.md#install-a-local-sdk-tarball). Check the installed version with `npm ls cf-workers-native`.
2. Create the [mobile bootstrap HTML and Capacitor configuration](integration.md#3-configure-and-build-the-native-application), with `webDir: "www"`. The examples below assume a Worker in `src/worker.ts` and Wrangler configuration at the project root. Change those paths to match your app. For a framework with a generated Worker such as Void, build the web app first and use its generated entry and Wrangler configuration.
3. Initialize the Worker from `capacitor/main.ts`:

```ts
// capacitor/main.ts
import { workersCapacitor } from "cf-workers-native/capacitor";

const app = workersCapacitor({
  baseURL: "https://notes.invalid",
  render: "/",
});
await app.ready;
```

### Build with Vite

Install Vite 7 in the app package (`npm install -D vite@7`). Use `<script type="module" src="/main.ts"></script>` in `capacitor/index.html`.

```ts
// capacitor/vite.config.ts
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { workersCapacitorPlugin } from "cf-workers-native/tooling/vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  publicDir: false,
  plugins: [
    workersCapacitorPlugin({
      worker: here("../src/worker.ts"),
      workerConfig: here("../wrangler.jsonc"),
      execution: "offline",
    }),
  ],
  build: { outDir: here("../www"), emptyOutDir: true, target: "es2022" },
});
```

```sh
npx vite build --config capacitor/vite.config.ts
```

### Build with esbuild

Install esbuild in the app package (`npm install -D esbuild@0.28`). In `capacitor/index.html`, point the module script at the **built** bootstrap:

```html
<script type="module" src="/main.js"></script>
```

Reserve `www` for generated files. The script clears that directory on each build so removed assets disappear from the installed app. It then copies the HTML before the plugin inventories the files for native document rendering. Run it from the app package root.

```js
// capacitor/build.mjs
import { copyFile, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { workersCapacitorPlugin } from "cf-workers-native/tooling/esbuild";

const appRoot = new URL("../", import.meta.url);
const output = new URL("www/", appRoot);
await rm(output, { recursive: true, force: true });
await mkdir(output);
await copyFile(
  new URL("index.html", import.meta.url),
  new URL("index.html", output),
);
await build({
  absWorkingDir: fileURLToPath(appRoot),
  entryPoints: ["capacitor/main.ts"],
  outdir: "www",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  plugins: [
    workersCapacitorPlugin({
      worker: "./src/worker.ts",
      workerConfig: "./wrangler.jsonc",
      execution: "offline",
    }),
  ],
});
```

```sh
node capacitor/build.mjs
```

### Install on a device

After either build produces `www/index.html` and its referenced JavaScript, add the platforms you want to run.

```sh
# Add each target once.
npx cap add ios
npx cap add android
```

For Android, apply the [Gradle packaging rules](development.md#capacitor-native-demo) to the generated app before its first native build. Then sync and run the chosen target.

```sh
npx cap sync
npx cap run ios
# Or use npx cap run android.
```

For the first launch, disable the device network before opening the installed app. Open a page, submit a record and attach a file through your app's UI. Terminate and reopen the app, then read back the record and attachment. For an update, keep the same app ID, origin, Worker name and binding names, add the next SQL file to the configured migrations directory, rebuild and sync, and install over the existing app. Verify both the old data and the new schema. Uninstalling the app clears the test data.

Use the `workersCapacitor` installer for offline execution. It installs the outbound fetch policy before loading the Worker. The standalone `FetchImplementation` feature rejects offline builds at startup.

For an app that fetches bundled files such as `/assets/i18n/ja.json`, use the origin root as `baseURL` and include those files in Wrangler ASSETS. A path such as `/api` limits offline fetches to that subtree.

Use a stable logical HTTPS origin and Wrangler Worker name across updates. Offline storage starts empty on each device. Cloud data import, multi-device synchronization and backup require separate application features. Clearing the app's data also clears its local database and attachments. Use this mode with Worker code, fixed data, migrations and asset directories suitable for distribution inside the app. Supply any public runtime variables through `env`.

## On-device bindings

For Vite builds with Wrangler assets, set `publicDir: false` in the mobile Vite configuration or point it to a separate directory for shell files such as app icons. The offline plugin rejects overlapping directories because Vite serves and copies its public files independently of Worker routing and `.assetsignore`.

| API             | On-device behavior                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1              | Prepared statements, positional bindings, row readers, atomic batches and ordered SQL migrations use SQLite snapshots in IndexedDB. Sessions read the same local database. The snapshot must fit in memory. FTS5, replica bookmarks and Cloudflare query statistics require a different deployment profile.                                                                                                                   |
| R2              | Binary attachments support put, head, get, bulk delete, paginated listing with prefixes and delimiters, and single byte ranges including HTTP Range headers. Multipart uploads support create, resume, uploadPart, complete and abort. A completed upload replaces the old object atomically. Incomplete parts remain local until completion or abort. Conditional writes and server-side encryption options are unsupported. |
| Images          | The WebView decodes raster images and applies orientation, resizing, fitting and quarter-turn rotation on a canvas. Use `IMAGES.info(stream)` or `IMAGES.input(stream).transform(options).output({ format })`. PNG, JPEG and WebP output depend on the platform encoder. The result exposes `image()`, `response()` and `contentType()`. Hosted image delivery and animated output require other implementations.             |
| KV              | Each binding gets its own persistent namespace. The [KV profile](kv.md) describes value types, metadata, expiration and quotas.                                                                                                                                                                                                                                                                                               |
| Queues          | A producer and its same-Worker consumer share durable messages. Sending a batch commits all messages together. Consumers support delayed delivery, individual or batch ack/retry, retry limits and configured dead-letter queues. An interrupted handler can receive the same message again. Use stable message IDs or idempotent writes.                                                                                     |
| Cron            | Five-field UTC schedules persist the next due time. At startup a missed schedule runs once with its original scheduled time, then resumes at the next future occurrence. Local timers depend on the app being active. The `W` weekday-of-month modifier is unsupported.                                                                                                                                                       |
| Durable Objects | Named same-Worker objects serialize HTTP calls. Their storage supports single or multiple keys, listing, atomic key-value transactions with rollback, and persistent alarms. SQL storage, hibernating WebSockets and cross-device delivery are outside this profile.                                                                                                                                                          |
| Cache API       | Worker handlers can store, match and delete GET responses using `caches.default` or `caches.open(name)`. Entries honor explicit freshness, request header variation and exact ETag revalidation. Each device owns its cache.                                                                                                                                                                                                  |
| ASSETS          | Public files, including the Vite client manifest, are bundled with MIME types. Exact paths, directory indexes, SPA fallback and supported Worker-first patterns work locally. The bundler honors `.assetsignore`. CDN controls require a connected deployment.                                                                                                                                                                |

Offline document requests accept up to **32 MiB** per request including form framing. For larger files, send parts in individual requests and complete the R2 multipart upload on the device. The application can resume using its saved upload ID and part ETags. Quotas and available memory depend on the WebView and device.

The plugin reads the top-level environment in the selected Wrangler file. Pass `workerConfig` to select the configuration for your offline edition. Binding names and Worker names identify local storage independently of deployed resource IDs. Set `serverOnly` to keep individual private files out of all distributed inputs.

The build reports unsupported declared services by name. For an optional service that your app already handles being absent, list it explicitly. For example, Inkstone uses this configuration for Workers AI and scheduled maintenance:

```ts
workersCapacitorPlugin({
  worker: "./dist/inkstone/index.js",
  workerConfig: "./dist/inkstone/wrangler.json",
  execution: "offline",
  offline: { unavailableBindings: ["AI"], disableScheduled: true },
});
```

The runtime uses direct execution, rejects outbound Worker fetches and socket opens, and keeps native login cookies in an offline cookie namespace. The native document renderer applies a local resource policy. Use matching JavaScript and native builds. Cloud-only features such as remote AI or Internet-hosted login providers require a connected edition.

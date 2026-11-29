# flare-stack-blog acceptance

`upstream.json` pins the GPL-3.0-only-licensed [flare-stack-blog](https://github.com/du2333/flare-stack-blog) source. Preparation installs the upstream lockfile and runs its normal build in an ignored checkout without source edits.

It applies the original migrations to local workerd D1, seeds a published article, verifies navbar CSS and the client-side navigation menu, follows its original list link and verifies the article body. Script/stylesheet failures fail the scenario. The pinned original Worker can emit React #418 when server and client locale selection differ; this recoverable baseline mismatch is recorded separately, and functional hydration is still required. R2, KV, Queue and SQLite Durable Objects use local workerd services. Authoring, OAuth, email, scheduled jobs and production Cloudflare resources are outside this scenario.

Native tests use the public `workersCapacitor` API with remote Worker execution over local HTTPS. The original pages run in the Capacitor WebView. A fixture-only driver is injected into HTML; this does not establish offline support. The native configuration keeps KV remote. The fixture configuration describes the original cf build output and bindings; application source is unchanged.

### iOS limitation

The unchanged application passes this scenario on Android, but fails on iOS. Its `createAuthClient()` call omits `baseURL`, so Better Auth derives it from `window.location.origin` and rejects `capacitor://localhost` with `BetterAuthError: Invalid base URL`. The HTML and assets load, but client initialization stops and the navigation menu cannot open. SSR output alone is not acceptance. The iOS test deliberately retains the same functional assertions and fails until this boundary is resolved.

### Configured Better Auth client

A separate acceptance page uses Better Auth 1.7.6 from the upstream lockfile and the original
Worker auth handler with a verified local test account. Set the server's
`BETTER_AUTH_URL` and the client's `baseURL` to the canonical HTTPS Worker
origin. In the native document, route that client's auth requests through the
local document path. For example:

```js
const origin = "https://your-worker.example";
const auth = createAuthClient({
  baseURL: origin,
  fetchOptions: {
    customFetchImpl(input, init) {
      const url = new URL(input);
      if (url.origin !== origin || !url.pathname.startsWith("/api/auth/"))
        throw new Error("Unexpected authentication URL");
      return fetch(url.pathname + url.search, { ...init, mode: "same-origin" });
    },
  },
});
```

The native transport uses its Worker cookie store. Better Auth receives the
canonical origin on sign-in and sign-out and retains its origin checks. On iOS
26.5 and Android API 35 the test signs in, opens a protected test page, reloads
it, restarts the app process without clearing its data, reopens the protected
page and signs out. It checks D1 session removal and looks up the previous
session with cookie caching disabled. Upstream enables a five-minute cookie
cache; these checks establish database-backed revocation only. A second scenario
expires the D1 session while the app is stopped. The relaunched app sees an
anonymous session and receives HTTP 401 from the protected page.

Direct cross-origin requests require credentialed CORS headers for the WebView's exact origin.

## Run the tests

From the repository root, prepare the original Worker and build its pinned dependencies:

```sh
npm install
npm run build
npm install --prefix demo
node demo/tests/upstream/flare-stack-blog/prepare.mjs
```

Run the article scenario in Chromium and WebKit:

```sh
node --test demo/tests/upstream/flare-stack-blog/browser.test.mjs
```

For native runs, install the checkout's package in the shared Capacitor test shell. Set `IOS_SIMULATOR_UDID` to a booted simulator's UUID, or `ANDROID_SERIAL` to the emulator serial. Run one scenario at a time. Each native run resets the test app's data.

```sh
npm install --prefix demo/opennext
pack_dir=$(mktemp -d)
package_file=$(npm pack --silent --pack-destination "$pack_dir")
npm install --prefix demo/opennext --no-save --package-lock=false "$pack_dir/$package_file"
```

**Article and navigation** (see the [iOS limitation](#ios-limitation)):

```sh
UPSTREAM_PLATFORM=ios UPSTREAM_DEVICE="${IOS_SIMULATOR_UDID:?Set IOS_SIMULATOR_UDID}" node --test demo/tests/upstream/flare-stack-blog/native.test.mjs
UPSTREAM_PLATFORM=android UPSTREAM_DEVICE="${ANDROID_SERIAL:-emulator-5554}" node --test demo/tests/upstream/flare-stack-blog/native.test.mjs
```

**Configured Better Auth session**, including process restart, expiry and logout:

```sh
UPSTREAM_PLATFORM=ios UPSTREAM_DEVICE="${IOS_SIMULATOR_UDID:?Set IOS_SIMULATOR_UDID}" node --test demo/tests/upstream/flare-stack-blog/session.native.test.mjs
UPSTREAM_PLATFORM=android UPSTREAM_DEVICE="${ANDROID_SERIAL:-emulator-5554}" node --test demo/tests/upstream/flare-stack-blog/session.native.test.mjs
```

import { existsSync, realpathSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

// Resolve existing ancestors too: an output directory may not exist yet, while
// its parent is a symlink into the server's deployment directory.
function canonical(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute
    ? absolute
    : resolve(canonical(parent), relative(parent, absolute));
}

function contains(directory: string, path: string) {
  const child = relative(directory, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

export function assertSeparatePublicAssets(publicDir: string, assets: string) {
  const publicPath = canonical(publicDir);
  const assetPath = canonical(assets);
  function assertSeparate(path: string) {
    if (contains(path, assetPath) || contains(assetPath, path))
      throw new Error(
        "Vite publicDir overlaps the offline assets directory. Set publicDir: false or select a separate directory so the Worker controls asset routing and exclusions.",
      );
  }
  assertSeparate(publicPath);
  const visited = new Set<string>();
  function inspect(directory: string) {
    if (visited.has(directory)) return;
    visited.add(directory);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) inspect(path);
      // Vite also follows links when copying publicDir, including nested links.
      if (entry.isSymbolicLink()) {
        const target = realpathSync(path);
        assertSeparate(target);
        if (statSync(target).isDirectory()) inspect(target);
      }
    }
  }
  if (existsSync(publicPath)) inspect(publicPath);
}

/** A browser build must never overwrite or empty its server inputs. */
export function assertSeparateOutput(
  output: string,
  inputs: readonly string[],
) {
  const destination = canonical(output);
  for (const input of inputs) {
    if (contains(destination, canonical(input)))
      throw new Error(
        `Capacitor output must be separate from Cloudflare/server inputs: ${output} contains ${input}`,
      );
  }
}

/** Output links can redirect ordinary bundle/report writes into server files. */
export function assertNoOutputLinks(output: string) {
  if (!existsSync(output)) return;
  for (const entry of readdirSync(output, { withFileTypes: true })) {
    const path = resolve(output, entry.name);
    if (entry.isSymbolicLink())
      throw new Error(`Capacitor output must not contain symlinks: ${path}`);
    if (entry.isDirectory()) assertNoOutputLinks(path);
  }
}

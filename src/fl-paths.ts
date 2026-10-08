import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const FACTORY_TOKEN = "%FLStudioFactoryData%";
const FL_APP_RE = /^FL Studio (\d+)\.app$/;

/**
 * Directory FL's `%FLStudioFactoryData%` token points at on macOS.
 *
 * `FLSTUDIO_FACTORY_DATA` overrides; otherwise the newest installed
 * `FL Studio <N>.app` wins (2026 > 2025 > 21). With nothing installed the
 * returned path doesn't exist, so callers fail with a clear read error.
 */
export function factoryDataRoot(
  env: Record<string, string | undefined> = process.env,
  applicationsDir = "/Applications",
): string {
  const override = env["FLSTUDIO_FACTORY_DATA"];
  if (override) return override;
  let entries: string[] = [];
  try {
    entries = readdirSync(applicationsDir);
  } catch {
    entries = [];
  }
  const installed = entries
    .map((name) => ({ name, m: FL_APP_RE.exec(name) }))
    .filter((e): e is { name: string; m: RegExpExecArray } => e.m !== null)
    .sort((a, b) => Number(b.m[1]) - Number(a.m[1]));
  const app = installed[0]?.name ?? "FL Studio.app";
  return join(applicationsDir, app, "Contents/Resources/FL");
}

/**
 * Expand FL library-token path prefixes into absolute filesystem paths.
 *
 * The factory-preset + factory-sample manifests emit FL's
 * `%FLStudioFactoryData%/...` tokens (matching what FL itself writes
 * inside `.flp` event payloads); the bridge expands them to read donor
 * `.fst` files without round-tripping through FL.
 */
export function resolveFlToken(p: string, root: string = factoryDataRoot()): string {
  if (p.startsWith(FACTORY_TOKEN)) {
    const tail = p.slice(FACTORY_TOKEN.length).replace(/^\/+/, "");
    return resolve(root, tail);
  }
  return resolve(p);
}

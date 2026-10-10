import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("JavaScript build (tsconfig.build.json)", () => {
  // Node can't import flpdiff's raw .ts from node_modules; `bun run build`
  // emits plain JS + declarations so a Node MCP server can depend on it.
  test("emits JS, declarations and JSON data with Node-resolvable imports", () => {
    const out = mkdtempSync(join(tmpdir(), "flpdiff-build-"));
    try {
      const r = Bun.spawnSync(["bunx", "tsc", "-p", "tsconfig.build.json", "--outDir", out], { cwd: ROOT });
      expect(r.stderr.toString() + r.stdout.toString()).toBe("");
      expect(r.exitCode).toBe(0);
      for (const f of ["index.js", "index.d.ts", "parser-api.js", "cli.js", "mutations/index.js", "fl-format/mixer-params.json"]) {
        expect(existsSync(join(out, f))).toBe(true);
      }
      // Every relative import in the output must name a .js/.json file Node can load.
      const bad = walk(out)
        .filter((f) => f.endsWith(".js"))
        .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)].map((m) => `${f}: ${m[1]}`))
        .filter((s) => !/\.(js|json)$/.test(s));
      expect(bad).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("bun run build", () => {
  // `files` ships dist/**/*.js; output of renamed or deleted modules must not
  // linger there, while release binaries (also written to dist/) stay put.
  test("clears stale JS output but keeps release binaries", () => {
    const dist = join(ROOT, "dist");
    mkdirSync(join(dist, "gone"), { recursive: true });
    writeFileSync(join(dist, "stale-module.js"), "export {};\n");
    writeFileSync(join(dist, "gone", "old.d.ts"), "export {};\n");
    const binary = join(dist, "flpdiff-test-binary");
    writeFileSync(binary, "\x7fELF fake release binary");
    try {
      const r = Bun.spawnSync(["bun", "run", "build"], { cwd: ROOT });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(dist, "stale-module.js"))).toBe(false);
      expect(existsSync(join(dist, "gone"))).toBe(false);
      expect(existsSync(binary)).toBe(true);
      expect(existsSync(join(dist, "index.js"))).toBe(true);
    } finally {
      rmSync(binary, { force: true });
    }
  }, 60_000);
});

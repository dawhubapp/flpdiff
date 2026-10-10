import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
type Entry = { bun: string; types: string; import: string; default: string };

// Modules the MCP server needs (everything flpdiff's bridge.ts imports today).
const NEEDED = [
  "fl-paths", "model/arrangement", "model/pattern", "mutations/automation", "mutations/index",
  "parser/errors", "parser/flp-project", "parser/flp-write", "parser/project-builder",
  "presentation/flp-info", "reorganize/index", "summary",
];

/** Resolve a src module path ("model/pattern") to the export entry serving it, if any. */
function entryFor(mod: string): Entry | undefined {
  for (const [key, value] of Object.entries(pkg.exports as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const e = value as Entry;
    const pattern = e.bun.replace(/^\.\/src\//, "").replace(/\.ts$/, "");
    if (pattern === mod) return e;
    if (pattern.endsWith("*") && mod.startsWith(pattern.slice(0, -1))) {
      const star = mod.slice(pattern.length - 1);
      return { bun: e.bun.replace("*", star), types: e.types.replace("*", star), import: e.import.replace("*", star), default: e.default.replace("*", star) };
    }
    void key;
  }
  return undefined;
}

describe("package exports", () => {
  test("every entry maps a src/ module for Bun to its dist/ build for Node", () => {
    for (const [key, value] of Object.entries(pkg.exports as Record<string, unknown>)) {
      if (key === "./package.json") continue;
      const e = value as Entry;
      // bun first: conditions match in order. `default` (= import) serves require()
      // and tools that know neither condition; Node 22.12+ can require() ESM.
      expect(Object.keys(e)).toEqual(["bun", "types", "import", "default"]);
      expect(e.default).toBe(e.import);
      const rel = e.bun.replace(/^\.\/src\//, "").replace(/\.ts$/, "");
      expect(e.types).toBe(`./dist/${rel}.d.ts`);
      expect(e.import).toBe(`./dist/${rel}.js`);
      if (!rel.includes("*")) expect(existsSync(join(ROOT, e.bun))).toBe(true);
    }
  });

  test("dev scripts in src/synth/ are not public API", () => {
    expect(Object.keys(pkg.exports).filter((k) => k.startsWith("./synth"))).toEqual([]);
  });

  test("the modules the MCP server needs are all exported", () => {
    for (const mod of NEEDED) {
      const e = entryFor(mod);
      expect(e, mod).toBeDefined();
      expect(existsSync(join(ROOT, e!.bun)), mod).toBe(true);
    }
  });

  test("Bun resolves subpaths to the TypeScript source", async () => {
    const mutations = await import("flpdiff/mutations");
    const arrangement = await import("flpdiff/model/arrangement");
    expect(typeof mutations.addClip).toBe("function");
    expect(typeof arrangement.decodeClips).toBe("function");
    expect(import.meta.resolve("flpdiff/mutations")).toContain("/src/mutations/index.ts");
  });

  test("Node 22+, and the tarball ships only the JS build, not release binaries", () => {
    expect(pkg.engines?.node).toBe(">=22");
    expect(pkg.main).toBe("./dist/index.js");
    expect(pkg.types).toBe("./dist/index.d.ts");
    expect(pkg.files).toEqual(expect.arrayContaining(["dist/**/*.js", "dist/**/*.d.ts", "dist/**/*.json"]));
    expect(pkg.files).not.toContain("dist/");
  });
});

import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const BASE = join(ROOT, "tests/corpus/re_base/fl25/base_empty.flp");
const OTHER = join(ROOT, "tests/corpus/re_base/fl25/base_one_channel.flp");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
// FLPDIFF_TEST_NODE picks the node binary (CI uses the matrix Node on PATH).
const NODE = process.env.FLPDIFF_TEST_NODE ?? "node";

const run = (cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd: ROOT, env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("the CLI under Node (bin → dist/bin.js)", () => {
  beforeAll(() => {
    const b = Bun.spawnSync(["bun", "run", "build"], { cwd: ROOT });
    if (b.exitCode !== 0) throw new Error(b.stderr.toString());
  });

  test("package bin points at the Node entry", () => {
    expect(pkg.bin.flpdiff).toBe("dist/bin.js");
    expect(readFileSync(join(ROOT, "dist/bin.js"), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  const cases: [string, string[]][] = [
    ["version", ["--version"]],
    ["usage", []],
    ["info text", ["info", BASE]],
    ["info json", ["info", BASE, "--format", "json"]],
    ["info canonical", ["info", BASE, "--format", "canonical"]],
    ["diff identical", [BASE, BASE]],
    ["diff different", [BASE, OTHER]],
    ["missing file", ["info", join(ROOT, "no-such.flp")]],
  ];
  for (const [name, args] of cases) {
    test(`${name}: node and bun agree`, () => {
      const viaNode = run([NODE, "dist/bin.js", ...args]);
      const viaBun = run(["bun", "src/cli.ts", ...args]);
      expect(viaNode).toEqual(viaBun);
    });
  }

  test("exit codes keep their meaning under Node", () => {
    expect(run([NODE, "dist/bin.js", BASE, BASE]).code).toBe(0);
    expect(run([NODE, "dist/bin.js", BASE, OTHER]).code).toBe(1);
    expect(run([NODE, "dist/bin.js", "info", join(ROOT, "no-such.flp")]).code).toBe(2);
    expect(run([NODE, "dist/bin.js", "--version"]).out.trim()).toBe(`flpdiff ${pkg.version}`);
  });
});

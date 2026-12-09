import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// packages/flpdiff is @dawhub/flpdiff: a re-export of the published flpdiff
// plus a `flpdiff` command. It resolves flpdiff from npm, like the façade.
const PKG = join(import.meta.dir, "../packages/flpdiff");
const BASE = join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp");

test("@dawhub/flpdiff re-exports flpdiff", async () => {
  const mod = await import(join(PKG, "index.js"));
  expect(typeof mod.parseFLPFile).toBe("function");
  expect(typeof mod.compareProjects).toBe("function");
});

test("@dawhub/flpdiff runs flpdiff's CLI under Node", () => {
  const version = spawnSync("node", [join(PKG, "bin.js"), "--version"], { encoding: "utf-8" });
  expect(version.status).toBe(0);
  expect(version.stdout).toMatch(/^flpdiff \d+\.\d+\.\d+/);

  const same = spawnSync("node", [join(PKG, "bin.js"), BASE, BASE], { encoding: "utf-8" });
  expect(same.status).toBe(0);
});

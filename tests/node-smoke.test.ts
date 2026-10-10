import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseFLPFile } from "../src/parser/flp-project.ts";
import { toFlpInfoJson } from "../src/presentation/flp-info.ts";

// Installs the packed tarball the way npm would (extracted into node_modules,
// with flpdiff's one runtime dependency next to it; no network) and uses it
// from plain Node: imports, subpaths, CLI and a NodeNext TypeScript consumer.
// FLPDIFF_SMOKE_NODE picks the node binary (the A.1 gate also runs Node 22).
const ROOT = join(import.meta.dir, "..");
const NODE = process.env.FLPDIFF_SMOKE_NODE ?? "node";
const BASE = join(ROOT, "tests/corpus/re_base/fl25/base_empty.flp");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
let app = "";

const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("packed tarball under Node", () => {
  beforeAll(() => {
    app = mkdtempSync(join(tmpdir(), "flpdiff-smoke-"));
    const build = sh(["bun", "run", "build"], ROOT);
    if (build.code !== 0) throw new Error(build.err);
    const pack = sh(["npm", "pack", "--pack-destination", app, "--silent"], ROOT);
    if (pack.code !== 0) throw new Error(pack.err);
    const tgz = readdirSync(app).find((f) => f.endsWith(".tgz"))!;
    const mod = join(app, "node_modules");
    mkdirSync(mod, { recursive: true });
    sh(["tar", "-xzf", join(app, tgz), "-C", mod], app);
    cpSync(join(mod, "package"), join(mod, "flpdiff"), { recursive: true });
    rmSync(join(mod, "package"), { recursive: true });
    cpSync(join(ROOT, "node_modules/typed-binary"), join(mod, "typed-binary"), { recursive: true, dereference: true });
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "smoke", type: "module", private: true }));
  }, 120_000);
  afterAll(() => rmSync(app, { recursive: true, force: true }));

  test("imports the package and its subpaths, and describes a project like Bun does", () => {
    writeFileSync(
      join(app, "smoke.mjs"),
      `import { readFileSync } from "node:fs";
       import { parseFLPFile } from "flpdiff";
       import { addClip } from "flpdiff/mutations";
       import { addAutomation } from "flpdiff/mutations/automation";
       import { decodeClips } from "flpdiff/model/arrangement";
       import { toFlpInfoJson } from "flpdiff/presentation/flp-info";
       import { serializeFLPProject } from "flpdiff/parser/flp-write";
       const b = readFileSync(process.argv[2]);
       const p = parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
       if (![addClip, addAutomation, decodeClips, serializeFLPProject].every((f) => typeof f === "function")) throw new Error("missing export");
       process.stdout.write(JSON.stringify(toFlpInfoJson(p)));`,
    );
    const r = sh([NODE, "smoke.mjs", BASE], app);
    expect(r.err).toBe("");
    const b = readFileSync(BASE);
    const viaBun = toFlpInfoJson(parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
    expect(JSON.parse(r.out)).toEqual(JSON.parse(JSON.stringify(viaBun)));
  });

  test("CommonJS consumers can require() the package", () => {
    writeFileSync(
      join(app, "smoke.cjs"),
      `const { parseFLPFile } = require("flpdiff");
       const { addClip } = require("flpdiff/mutations");
       const { decodeClips } = require("flpdiff/model/arrangement");
       process.stdout.write([parseFLPFile, addClip, decodeClips].map((f) => typeof f).join(","));`,
    );
    const r = sh([NODE, "smoke.cjs"], app);
    expect(r.err).toBe("");
    expect(r.out).toBe("function,function,function");
  });

  test("the installed CLI runs", () => {
    const r = sh([NODE, "node_modules/flpdiff/dist/bin.js", "info", BASE], app);
    expect(r.code).toBe(0);
    expect(r.out).toContain("FL Studio 25.2.4");
  });

  test("a NodeNext TypeScript consumer type-checks against the declarations", () => {
    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, module: "NodeNext", moduleResolution: "NodeNext", noEmit: true, skipLibCheck: false, types: [] }, include: ["a.ts"] }),
    );
    writeFileSync(
      join(app, "a.ts"),
      `import { parseFLPFile } from "flpdiff";
       import { addAutomation } from "flpdiff/mutations/automation";
       const p = parseFLPFile(new ArrayBuffer(0));
       const iid: number = p.channels[0]!.iid;
       // @ts-expect-error: proves real types flow through the declarations
       const wrong: string = p.channels[0]!.iid;
       export { iid, wrong, addAutomation };`,
    );
    const r = sh([join(ROOT, "node_modules/.bin/tsc"), "-p", "."], app);
    expect(r.out + r.err).toBe("");
    expect(r.code).toBe(0);
  });

  test("publishing builds and tests first", () => {
    expect(pkg.scripts.prepublishOnly).toBe("bun run build && bun test");
  });
});

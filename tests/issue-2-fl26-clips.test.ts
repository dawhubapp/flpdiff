import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseFLPFile } from "../src/parser/flp-project.ts";

// https://github.com/dawhubapp/flpdiff/issues/2: an FL Studio 26.1.3 project
// whose playlist was decoded as 32-byte records (831 clips, 568 phantom ones
// with length 0). The reporter's .flp is private and lives in the gitignored
// local corpus, so this test only runs on a machine that has it.
const FILE = join(import.meta.dir, "corpus/local/fl26/Coliguidity-id1.flp");

describe.skipIf(!existsSync(FILE))("issue #2: FL 26.1.3 playlist", () => {
  const b = existsSync(FILE) ? readFileSync(FILE) : Buffer.alloc(0);
  const project = () => parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

  test("1052 clips across 97 tracks, none of them empty, ending at bar 96", () => {
    const p = project();
    expect(p.metadata.version?.major).toBe(26);
    const clips = p.arrangements[0]!.clips;
    expect(clips.length).toBe(1052);
    expect(new Set(clips.map((c) => c.track_rvidx)).size).toBe(97);
    expect(clips.filter((c) => c.length === 0)).toEqual([]);
    const barTicks = 4 * p.header.ppq;
    expect(Math.max(...clips.map((c) => c.position + c.length))).toBe(96 * barTicks);
  });
});

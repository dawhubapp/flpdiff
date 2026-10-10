import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseFLPFile } from "../src/parser/flp-project.ts";
import { renderCanonical } from "../src/index.ts";
import { toFlpInfoJson } from "../src/presentation/flp-info.ts";

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const BASE_EMPTY = join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp");
const FL_DATA = "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data";
const MIC_CHECK = `${FL_DATA}/Demo projects/Demo songs/Jay Cactus x Confz - Mic Check Ready.flp`;
const EDM_HOUSE = `${FL_DATA}/Templates/Advanced/Electronic/EDM-House.flp`;
const INNER_DAYS = `${FL_DATA}/Demo projects/Demo songs/Electroconductor - Inner Days - Original.flp`;

describe("MixerParams attribution", () => {
  test("FL 25 records address insert k at 0x7000 + k*0x40", () => {
    const p = load(BASE_EMPTY);
    // 18 inserts, all at FL's default fader (raw 12800), centred.
    expect(p.inserts.slice(0, 17).map((i) => i.volume)).toEqual(Array(17).fill(12800));
    expect(p.inserts[1]?.pan).toBe(0);
  });

  test.skipIf(!existsSync(MIC_CHECK))("inserts above 64 read their own records (FL 25 demo)", () => {
    const p = load(MIC_CHECK);
    expect(p.inserts[1]?.volume).toBe(10276); // the one non-default fader in this song
    expect(p.inserts[65]?.volume).toBe(12800);
  });

  test.skipIf(!existsSync(INNER_DAYS))("FL 21 records (0x2000 base) still attribute 1:1", () => {
    const p = load(INNER_DAYS);
    expect(p.inserts.length).toBe(127);
    expect(p.inserts.every((i) => i.volume !== undefined)).toBe(true);
  });
});

describe("per-insert routes (0xEB)", () => {
  test("each insert's route array lists its destinations", () => {
    const p = load(BASE_EMPTY);
    expect(p.inserts[0]?.routes).toEqual([]); // master
    expect(p.inserts[1]?.routes).toEqual([0]); // insert 1 → master
    expect(toFlpInfoJson(p).mixer.inserts[1]?.routes_to).toEqual([0]);
  });

  test.skipIf(!existsSync(EDM_HOUSE))("bus routing in an Image-Line template", () => {
    const p = load(EDM_HOUSE);
    expect(p.inserts[2]?.routes).toEqual([1]);
    expect(p.inserts[4]?.routes).toEqual([117]);
  });

  test("routing only to the master is the default and isn't printed", () => {
    expect(renderCanonical(load(BASE_EMPTY))).not.toContain("routes_to: [0]");
  });
});


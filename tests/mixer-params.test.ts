import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseFLPFile } from "../src/parser/flp-project.ts";
import { decodeMixerParams, renderCanonical } from "../src/index.ts";
import { insertChannelData, mixerRecordLayout, recordInsert } from "../src/model/mixer-insert.ts";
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
  // Render-verified 2026-10-10: on FL 26, writing the 0x7000 record changed
  // insert 1 (kick routed there: 0.25 → −21.7 dB, pan −1 → fully left), and
  // writing 0x3F80 in an FL 21 song dropped the whole mix by 31 dB.
  test("FL 24.2+ records: insert k ≥ 1 at 0x7000 + (k−1)·0x40, master at 0xED40", () => {
    const p = load(BASE_EMPTY);
    expect(p.inserts.map((i) => i.volume)).toEqual(Array(18).fill(12800));
    expect(p.inserts[1]?.pan).toBe(0);
  });

  test.skipIf(!existsSync(MIC_CHECK))("inserts above 64 read their own records (FL 25 demo)", () => {
    const p = load(MIC_CHECK);
    expect(p.inserts[2]?.volume).toBe(10276); // record 0x7040: the second insert
    expect(p.inserts[66]?.volume).toBe(12800);
  });

  test.skipIf(!existsSync(INNER_DAYS))("FL ≤ 24.1 records: inserts from 0x2000, master last at 0x3F80", () => {
    const p = load(INNER_DAYS);
    expect(p.inserts.length).toBe(127);
    expect(p.inserts.every((i) => i.volume !== undefined)).toBe(true);
    const recs = p.events
      .filter((e) => e.kind === "blob" && e.opcode === 0xe1)
      .flatMap((e) => (e.kind === "blob" ? decodeMixerParams(e.payload) : []));
    const master = recs.find((r) => r.id === 192 && r.channelData === 0x3f80);
    expect(p.inserts[0]?.volume).toBe(master?.msg);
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

describe("mixer record layout helpers", () => {
  const rec = (channelData: number) => ({ id: 192, insertIdx: 0, slotIdx: 0, msg: 0, channelData, kind: 0x1f });

  test("FL ≥ 24.2: lowest is insert 1, highest (0xED40) is the master", () => {
    const layout = mixerRecordLayout([rec(0x7000), rec(0x7040), rec(0x8000), rec(0xed40)]);
    expect(layout).toEqual({ base: 0x7000, master: 0xed40 });
    expect([0x7000, 0x7040, 0x8000, 0xed40].map((cd) => recordInsert(rec(cd), layout))).toEqual([1, 2, 65, 0]);
    expect([0, 1, 65].map((i) => insertChannelData(i, layout))).toEqual([0xed40, 0x7000, 0x8000]);
  });

  test("FL ≤ 24.1: inserts from 0x2000, master at 0x3F80; slot bits ignored", () => {
    const layout = mixerRecordLayout([rec(0x2000), rec(0x2045), rec(0x3f80)]);
    expect(layout).toEqual({ base: 0x2000, master: 0x3f80 });
    expect(recordInsert(rec(0x2045), layout)).toBe(2);
  });
});


const SH1 = `${FL_DATA}/Demo projects/Demo songs/Electroconductor - Inner Days - SH-1 Rework (feat. Maja Mannila).flp`;

describe("route (send) levels", () => {
  // Ground truth: FL 26 re-saved SH-1 Rework (FL 24.1) on 2026-10-10 and wrote
  // these route records (byte 5 = 0x20, id = destination, source = cd offset).
  // Level 12800 = 100%; 0 = "sidechain to this track only".
  const SH1_SENDS: Record<number, Record<number, number>> = {
    1: { 4: 0, 5: 0, 6: 0, 7: 0, 8: 0, 14: 0, 15: 0, 16: 0, 17: 0, 20: 0 }, // "SC" sidechain feeds
    9: { 1: 16000, 2: 12008, 8: 0 }, // Kick
    10: { 13: 0 }, // Snare Bus
  };

  test.skipIf(!existsSync(SH1))("FL ≤ 24.1 route records (id 64 + destination) decode to FL 26's values", () => {
    const p = load(SH1);
    for (const [src, sends] of Object.entries(SH1_SENDS)) {
      expect(p.inserts[Number(src)]?.sendLevels).toEqual(sends);
    }
    expect(p.inserts[2]?.sendLevels ?? {}).toEqual({});
  });

  test.skipIf(!existsSync(MIC_CHECK))("FL 25 route records (byte 5 = 0x20) decode per source insert", () => {
    const p = load(MIC_CHECK);
    expect(p.inserts[31]?.sendLevels).toEqual({ 45: 2059, 46: 9264 });
    expect(p.inserts[18]?.sendLevels).toEqual({ 16: 0 });
    const ins = toFlpInfoJson(p).mixer.inserts[31]!;
    const send45 = ins.sends.find((s) => s.insert === 45);
    expect(send45?.level).toBeCloseTo(2059 / 12800, 6);
    expect(ins.sends.every((s) => ins.routes_to.includes(s.insert))).toBe(true);
  });

  test("routes without a record are at 100%", () => {
    const ins = toFlpInfoJson(load(BASE_EMPTY)).mixer.inserts[1]!;
    expect(ins.sends).toEqual([{ insert: 0, level: 1 }]);
  });
});

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { FLPProject } from "../src/parser/flp-project.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";
import { loadFactoryEffectPreset, setSlotEnabled } from "../src/mutations/index.ts";
import { decodeMixerParams, renderCanonical } from "../src/index.ts";
import { insertChannelData, mixerRecordLayout, recordInsert } from "../src/model/mixer-insert.ts";
import { toFlpInfoJson } from "../src/presentation/flp-info.ts";

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const reparse = (p: FLPProject) => {
  const b = serializeFLPProject(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const BASE_EMPTY = join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp");
const FL_DATA = "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data";
const MIC_CHECK = `${FL_DATA}/Demo projects/Demo songs/Jay Cactus x Confz - Mic Check Ready.flp`;
const EDM_HOUSE = `${FL_DATA}/Templates/Advanced/Electronic/EDM-House.flp`;
const INNER_DAYS = `${FL_DATA}/Demo projects/Demo songs/Electroconductor - Inner Days - Original.flp`;

describe("MixerParams attribution", () => {
  // Render-verified 2026-10-10 on FL 26 with the kick channel's 0x68 set to
  // insert 3: record 0x70C0 turned it down (insert 3), 0x7080 didn't
  // (insert 2), 0x7000 did (master), 0xED40 did (the last insert block).
  test("FL 24.2+ records: insert k at 0x7000 + k·0x40, the last insert block at 0xED40", () => {
    const p = load(BASE_EMPTY);
    expect(p.inserts.map((i) => i.volume)).toEqual(Array(18).fill(12800));
    expect(p.inserts[1]?.pan).toBe(0);
  });

  test.skipIf(!existsSync(MIC_CHECK))("inserts above 64 read their own records (FL 25 demo)", () => {
    const p = load(MIC_CHECK);
    expect(p.inserts[1]?.volume).toBe(10276); // record 0x7040
    expect(p.inserts[65]?.volume).toBe(12800);
  });

  test.skipIf(!existsSync(INNER_DAYS))("FL ≤ 24.1 records: insert k at 0x2000 + k·0x40, all sequential", () => {
    const p = load(INNER_DAYS);
    expect(p.inserts.length).toBe(127);
    expect(p.inserts.every((i) => i.volume !== undefined)).toBe(true);
    const recs = p.events
      .filter((e) => e.kind === "blob" && e.opcode === 0xe1)
      .flatMap((e) => (e.kind === "blob" ? decodeMixerParams(e.payload) : []));
    const at = (cd: number) => recs.find((r) => r.id === 192 && r.channelData === cd)?.msg;
    expect(p.inserts[0]?.volume).toBe(at(0x2000));
    expect(p.inserts[126]?.volume).toBe(at(0x3f80));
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

  test("FL ≥ 24.2: sequential from 0x7000, the last insert block at 0xED40", () => {
    const layout = mixerRecordLayout([rec(0x7000), rec(0x7040), rec(0x8000), rec(0xed40)]);
    expect(layout).toEqual({ base: 0x7000, last: 0xed40 });
    expect([0x7000, 0x7040, 0x8000].map((cd) => recordInsert(rec(cd), layout, 70))).toEqual([0, 1, 64]);
    expect(recordInsert(rec(0xed40), layout, 70)).toBe(69);
    expect([0, 1, 64, 69].map((i) => insertChannelData(i, layout, 70))).toEqual([0x7000, 0x7040, 0x8000, 0xed40]);
  });

  test("FL ≤ 24.1: fully sequential from 0x2000; slot bits ignored", () => {
    // FL ≤ 24.1 writes all 127 positions, so the sequence is unbroken.
    const layout = mixerRecordLayout([...Array(127).keys()].map((k) => rec(0x2000 + k * 0x40)));
    expect(layout).toEqual({ base: 0x2000 });
    expect(recordInsert(rec(0x2045), layout, 127)).toBe(1);
    expect(recordInsert(rec(0x3f80), layout, 127)).toBe(126);
  });
});


test("describe exposes each slot's dry/wet mix (1.0 = fully wet)", () => {
  const slot = toFlpInfoJson(load(BASE_EMPTY)).mixer.inserts[2]!.slots[3]!;
  expect(slot.mix).toBe(1);
});

test("describe reports a switched-off slot", () => {
  const out = reparse(setSlotEnabled(load(BASE_EMPTY), 2, 3, false));
  expect(toFlpInfoJson(out).mixer.inserts[2]!.slots[3]!.enabled).toBe(false);
});

const PURPS = `${FL_DATA}/Demo projects/Demo songs/Purps On The Beat Feat Luclover - Stroll Up.flp`;

describe("effect slot numbering follows FL", () => {
  // FL writes slot k's events right before the 0x62 marker with value k, and
  // the plugin's 0xD4 blob names the same slot. Render-verified 2026-10-10: a
  // reverb spliced after marker 0 (0xD4 slot 1) only went dry with slot 1's mix.
  test("a plugin after marker 0 is slot 1", () => {
    const donor = {
      header: { format: 0x0030, n_channels: 6, ppq: 96 },
      events: [
        { kind: "blob", opcode: 0xc9, payload: new TextEncoder().encode("Fruity Reeverb 2\0") },
        { kind: "blob", opcode: 0xd4, payload: new Uint8Array(52) },
        { kind: "blob", opcode: 0xd5, payload: new Uint8Array(24) },
      ],
    } as unknown as FLPProject;
    const { project } = loadFactoryEffectPreset(load(BASE_EMPTY), donor, { insert_index: 2, slot_marker: 0 });
    const slots = reparse(project).inserts[2]!.slots;
    expect(slots.find((s) => s.hasPlugin)?.index).toBe(1);
    expect(slots.find((s) => s.index === 1)?.mix).toBe(12800);
  });

  test.skipIf(!existsSync(PURPS))("slot indices match each plugin's own 0xD4 slot (FL 25 demo)", () => {
    const p = load(PURPS);
    let checked = 0;
    for (const ins of p.inserts.slice(0, 12)) {
      for (const s of ins.slots) {
        if (s.d4Slot !== undefined) {
          expect(s.index).toBe(s.d4Slot);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(10);
  });
});

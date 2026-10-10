import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  MutationError,
  insertVolumeFromDb,
  setChannelRouting,
  setInsertPan,
  setInsertRoutes,
  setInsertVolume,
  setSlotEnabled,
  setSlotMix,
} from "../src/mutations/index.ts";
import type { FLPProject } from "../src/parser/flp-project.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const reparse = (p: FLPProject) => {
  const b = serializeFLPProject(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const base = () => load(join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp"));
const MIC_CHECK =
  "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data/Demo projects/Demo songs/Jay Cactus x Confz - Mic Check Ready.flp";

describe("insert volume/pan writers", () => {
  test("volume updates the insert's record in place", () => {
    const before = base();
    const out = reparse(setInsertVolume(before, 3, 0.5));
    expect(out.inserts[3]?.volume).toBe(6400);
    expect(out.inserts[2]?.volume).toBe(12800);
    expect(serializeFLPProject(setInsertVolume(before, 3, 0.5)).byteLength).toBe(
      serializeFLPProject(before).byteLength,
    );
  });

  test("index 0 writes the master's record", () => {
    const out = reparse(setInsertVolume(base(), 0, 0.5));
    expect(out.inserts[0]?.volume).toBe(6400);
    expect(out.inserts[1]?.volume).toBe(12800);
  });

  test("pan round-trips and other inserts keep theirs", () => {
    const out = reparse(setInsertPan(base(), 5, -1));
    expect(out.inserts[5]?.pan).toBe(-6400);
    expect(out.inserts[4]?.pan).toBe(0);
  });

  test.skipIf(!existsSync(MIC_CHECK))("inserts above 64 (FL 25 records cross 0x8000)", () => {
    const before = load(MIC_CHECK);
    const out = reparse(setInsertVolume(before, 70, 0.25));
    expect(out.inserts[70]?.volume).toBe(3200);
    expect(out.inserts.map((i, k) => (k === 70 ? null : i.volume))).toEqual(
      before.inserts.map((i, k) => (k === 70 ? null : i.volume)),
    );
  });

  test("appends a record for an insert that has none yet", () => {
    const p = base();
    const at = p.events.findIndex((e) => e.kind === "blob" && e.opcode === 0xe1);
    const ev = p.events[at]!;
    if (ev.kind !== "blob") throw new Error("no 0xE1");
    const v = new DataView(ev.payload.buffer, ev.payload.byteOffset, ev.payload.byteLength);
    const kept: number[] = [];
    for (let o = 0; o + 12 <= ev.payload.byteLength; o += 12) {
      const isInsert3Volume = ev.payload[o + 4] === 192 && v.getUint16(o + 6, true) === 0x7000 + (3 << 6);
      if (!isInsert3Volume) kept.push(o);
    }
    const payload = new Uint8Array(kept.length * 12);
    kept.forEach((o, k) => payload.set(ev.payload.slice(o, o + 12), k * 12));
    const events = [...p.events];
    events[at] = { kind: "blob", opcode: 0xe1, payload };
    const stripped = reparse({ ...p, events });
    expect(stripped.inserts[3]?.volume).toBeUndefined();
    const out = reparse(setInsertVolume(stripped, 3, 0.75));
    expect(out.inserts[3]?.volume).toBe(9600);
    expect(out.inserts[4]?.volume).toBe(12800);
  });

  test("rejects out-of-range values and inserts that don't exist", () => {
    expect(() => setInsertVolume(base(), 3, 2)).toThrow(MutationError);
    expect(() => setInsertVolume(base(), 3, -0.1)).toThrow(MutationError);
    expect(() => setInsertPan(base(), 3, 1.5)).toThrow(MutationError);
    expect(() => setInsertVolume(base(), 40, 0.5)).toThrow(/no mixer insert/);
  });
});

describe("insert routes writer", () => {
  test("routes an insert to a bus instead of the master", () => {
    const out = reparse(setInsertRoutes(base(), 2, [10]));
    expect(out.inserts[2]?.routes).toEqual([10]);
    expect(out.inserts[3]?.routes).toEqual([0]);
  });

  test("the route array is trimmed after the highest destination, like FL writes it", () => {
    const routed = setInsertRoutes(base(), 2, [10]);
    const arrays = routed.events.filter((e) => e.kind === "blob" && e.opcode === 0xeb);
    expect(arrays[2]?.kind === "blob" && arrays[2].payload.byteLength).toBe(11);
  });

  test("an insert can feed the master and a send at once", () => {
    expect(reparse(setInsertRoutes(base(), 4, [12, 0])).inserts[4]?.routes).toEqual([0, 12]);
  });

  test("refuses master outputs, self-routes, duplicates, cycles and missing inserts", () => {
    const b = base();
    expect(() => setInsertRoutes(b, 0, [1])).toThrow(MutationError); // master has no outputs
    expect(() => setInsertRoutes(b, 2, [2])).toThrow(MutationError); // self
    expect(() => setInsertRoutes(b, 2, [3, 3])).toThrow(MutationError); // duplicate
    const chained = reparse(setInsertRoutes(b, 2, [3]));
    expect(() => setInsertRoutes(chained, 3, [2])).toThrow(/cycle/); // 2 → 3 → 2
    expect(() => setInsertRoutes(b, 2, [40])).toThrow(MutationError); // beyond the 18 inserts
    expect(() => setInsertRoutes(b, 40, [0])).toThrow(/no mixer insert/);
  });
});


describe("insert volume in dB (measured FL 26 curve)", () => {
  test("0 dB is FL's default fader and the measured points map back exactly", () => {
    expect(insertVolumeFromDb(0)).toBeCloseTo(1.0, 6);
    expect(insertVolumeFromDb(-12.7)).toBeCloseTo(0.5, 6);
    expect(insertVolumeFromDb(-31.34)).toBeCloseTo(0.1, 6);
  });

  test("between measured points it interpolates monotonically", () => {
    const v = insertVolumeFromDb(-6);
    expect(v).toBeGreaterThan(0.5);
    expect(v).toBeLessThan(0.8);
    expect(insertVolumeFromDb(-9)).toBeLessThan(v);
  });

  test("outside the measured range is refused rather than guessed", () => {
    expect(() => insertVolumeFromDb(3)).toThrow(MutationError);
    expect(() => insertVolumeFromDb(-60)).toThrow(/measured range/);
  });
});

const SH1 =
  "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data/Demo projects/Demo songs/Electroconductor - Inner Days - SH-1 Rework (feat. Maja Mannila).flp";

describe("send levels", () => {
  test("a send at a level writes a route record; default level writes none", () => {
    const out = reparse(setInsertRoutes(base(), 3, [{ to: 0 }, { to: 12, level: 0.25 }]));
    expect(out.inserts[3]?.routes).toEqual([0, 12]);
    expect(out.inserts[3]?.sendLevels).toEqual({ 12: 3200 });
  });

  test("setting a send back to 100% removes its record", () => {
    const quiet = reparse(setInsertRoutes(base(), 3, [{ to: 0 }, { to: 12, level: 0.5 }]));
    const back = reparse(setInsertRoutes(quiet, 3, [{ to: 0 }, { to: 12 }]));
    expect(back.inserts[3]?.sendLevels ?? {}).toEqual({});
  });

  test("level 0 is FL's 'sidechain to this track only'", () => {
    const out = reparse(setInsertRoutes(base(), 2, [{ to: 0 }, { to: 5, level: 0 }]));
    expect(out.inserts[2]?.sendLevels).toEqual({ 5: 0 });
  });

  test.skipIf(!existsSync(MIC_CHECK))("FL 25: replaces only this insert's records", () => {
    const before = load(MIC_CHECK);
    const out = reparse(setInsertRoutes(before, 31, [{ to: 45, level: 0.5 }]));
    expect(out.inserts[31]?.routes).toEqual([45]);
    expect(out.inserts[31]?.sendLevels).toEqual({ 45: 6400 });
    expect(out.inserts[32]?.sendLevels).toEqual(before.inserts[32]?.sendLevels);
  });

  test.skipIf(!existsSync(SH1))("FL 24.1 files get records in their own layout", () => {
    const out = reparse(setInsertRoutes(load(SH1), 9, [{ to: 1, level: 0.5 }, { to: 2 }]));
    expect(out.inserts[9]?.sendLevels).toEqual({ 1: 6400 });
    expect(out.inserts[1]?.sendLevels?.[4]).toBe(0); // the SC insert's sidechain feeds stay
  });

  test("rejects send levels outside FL's range", () => {
    expect(() => setInsertRoutes(base(), 3, [{ to: 0, level: 1.5 }])).toThrow(MutationError);
    expect(() => setInsertRoutes(base(), 3, [{ to: 0, level: -0.1 }])).toThrow(MutationError);
  });
});

test("route records go right after their channel_data group, like FL writes them", () => {
  const out = setInsertRoutes(base(), 3, [{ to: 0 }, { to: 12, level: 0.25 }]);
  const ev = out.events.find((e) => e.kind === "blob" && e.opcode === 0xe1)!;
  if (ev.kind !== "blob") throw new Error("no 0xE1");
  const v = new DataView(ev.payload.buffer, ev.payload.byteOffset, ev.payload.byteLength);
  const n = ev.payload.byteLength / 12;
  const cdAt = (k: number) => v.getUint16(k * 12 + 6, true);
  const route = [...Array(n).keys()].find((k) => ev.payload[k * 12 + 5] === 0x20)!;
  expect(cdAt(route)).toBe(0x7000 + (3 << 6));
  expect(cdAt(route - 1)).toBe(0x7000 + (3 << 6)); // preceded by that group's own records
  expect(ev.payload[(route - 1) * 12 + 4]).toBe(226);
});

describe("channel → insert routing (0x68)", () => {
  // FL 25+ keeps a channel's mixer insert in 0x68 (u16); the legacy 0x16 is
  // ignored by FL 26 (render check 2026-10-10: a kick with 0x16 = 1 and
  // 0x68 = 0 played on the master).
  const channel68 = (p: FLPProject, iid: number) => {
    let cur = -1;
    for (const e of p.events) {
      if (e.kind === "u16" && e.opcode === 0x40) cur = e.value;
      if (cur === iid && e.kind === "u16" && e.opcode === 0x68) return e.value;
    }
    return undefined;
  };

  test("set_channel_routing writes 0x68 on FL 25 projects and describe reads it", () => {
    const out = reparse(setChannelRouting(base(), 0, 3));
    expect(channel68(out, 0)).toBe(3);
    expect(out.channels.find((c) => c.iid === 0)?.targetInsert).toBe(3);
  });

  test("describe reports 0x68 even when a stale 0x16 disagrees", () => {
    const p = setChannelRouting(base(), 0, 5);
    const at = p.events.findIndex((e) => e.kind === "u16" && e.opcode === 0x40 && e.value === 0);
    const events = [...p.events];
    events.splice(at + 1, 0, { kind: "u8", opcode: 0x16, value: 7 }); // stale legacy routing
    expect(reparse({ ...p, events }).channels.find((c) => c.iid === 0)?.targetInsert).toBe(5);
  });
});

describe("effect slot mix and on/off", () => {
  test("mix writes only that slot's record", () => {
    const out = reparse(setSlotMix(base(), 2, 3, 0.5));
    expect(out.inserts[2]?.slots[3]?.mix).toBe(6400);
    expect(out.inserts[2]?.slots[2]?.mix).toBe(12800);
    expect(out.inserts[3]?.slots[3]?.mix).toBe(12800);
  });

  test("a slot can be switched off and back on", () => {
    const off = reparse(setSlotEnabled(base(), 4, 0, false));
    expect(off.inserts[4]?.slots[0]?.enabled).toBe(false);
    expect(reparse(setSlotEnabled(off, 4, 0, true)).inserts[4]?.slots[0]?.enabled).toBe(true);
  });

  test("slot 0 mix doesn't collide with a route-level record to insert 1 (same id + channel_data)", () => {
    const routed = reparse(setInsertRoutes(base(), 2, [{ to: 0 }, { to: 1, level: 0.25 }]));
    const out = reparse(setSlotMix(routed, 2, 0, 0.5));
    expect(out.inserts[2]?.slots[0]?.mix).toBe(6400);
    expect(out.inserts[2]?.sendLevels).toEqual({ 1: 3200 });
  });

  test.skipIf(!existsSync(MIC_CHECK))("inserts above 64", () => {
    const out = reparse(setSlotMix(load(MIC_CHECK), 70, 1, 0.25));
    expect(out.inserts[70]?.slots[1]?.mix).toBe(3200);
  });

  test("rejects slots beyond FL's ten and out-of-range mix", () => {
    expect(() => setSlotMix(base(), 2, 10, 0.5)).toThrow(MutationError);
    expect(() => setSlotMix(base(), 2, 0, 1.5)).toThrow(MutationError);
  });
});

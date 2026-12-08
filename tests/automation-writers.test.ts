import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

import type { FLPProject } from "../src/parser/flp-project.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";
import { MutationError } from "../src/mutations/index.ts";
import {
  addAutomationClip,
  decodeAutomationRecords,
  encodeAutomationRecords,
  encodeRemoteController,
} from "../src/mutations/automation.ts";
import { classifyAutomationTarget } from "../src/model/automation.ts";

const BASE_EMPTY = join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp");
const FL_DATA = "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data";
const LOCAL = join(import.meta.dir, "corpus/local");

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const reparse = (p: FLPProject) => {
  const b = serializeFLPProject(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

// FL's bundled demo projects always run (the tests skip without FL); the
// private, gitignored local corpus adds coverage on machines that have it.
// The minimum counts below are about half of what FL 2026's demos alone give
// (755 bindings, 476 point lists), so they hold without the local corpus.
function* realProjects(): Generator<[FLPProject, boolean]> {
  for (const root of [FL_DATA, LOCAL]) {
    if (!existsSync(root)) continue;
    for (const f of new Glob("**/*.flp").scanSync({ cwd: root, absolute: true })) {
      let p: FLPProject;
      try {
        p = load(f);
      } catch {
        continue;
      }
      if ((p.metadata?.version?.major ?? 0) >= 20) yield [p, root === FL_DATA];
    }
  }
}

describe("encoders match FL's bytes", () => {
  test.skipIf(!existsSync(FL_DATA))("0xE3 bindings with FL's default extra bytes re-encode byte-equal", () => {
    let fromFl = 0;
    for (const [p, isFl] of realProjects()) {
      const autos = new Set(p.channels.filter((c) => c.kind === "automation").map((c) => c.iid));
      for (const ev of p.events) {
        if (ev.opcode !== 0xe3 || ev.kind !== "blob" || ev.payload.byteLength !== 20) continue;
        const v = new DataView(ev.payload.buffer, ev.payload.byteOffset, 20);
        const src = v.getUint16(2, true);
        if (!autos.has(src) || v.getUint32(4, true) !== 0 || v.getUint32(12, true) !== 8) continue;
        if (v.getUint32(16, true) !== 469) continue;
        const enc = encodeRemoteController(src, { param: v.getUint16(8, true), destination: v.getUint16(10, true) });
        expect(Buffer.from(enc).toString("hex")).toBe(Buffer.from(ev.payload).toString("hex"));
        if (isFl) fromFl++;
      }
    }
    expect(fromFl).toBeGreaterThan(350);
  });

  test.skipIf(!existsSync(FL_DATA))("0xEA points with FL's standard header and trailer re-encode byte-equal", () => {
    let fromFl = 0;
    for (const [p, isFl] of realProjects()) {
      for (const ev of p.events) {
        if (ev.opcode !== 0xea || ev.kind !== "blob") continue;
        const recs = decodeAutomationRecords(ev.payload);
        if (recs === null) continue;
        expect(Buffer.from(encodeAutomationRecords(recs)).toString("hex")).toBe(Buffer.from(ev.payload).toString("hex"));
        if (isFl) fromFl++;
      }
    }
    expect(fromFl).toBeGreaterThan(200);
  });
});

describe("addAutomationClip", () => {
  const ramp = [
    { ticks: 0, value: 0 },
    { ticks: 4 * 384, value: 1 },
  ];

  test("an insert volume ramp on the playlist", () => {
    const { project, iid } = addAutomationClip(load(BASE_EMPTY), {
      target: { kind: "insert", insert: 1, param: "volume" },
      points: ramp,
      name: "Insert 1 - Volume",
      position_ticks: 384,
      track_index: 3,
    });
    const p = reparse(project);
    const ch = p.channels.find((c) => c.iid === iid)!;
    expect(ch.kind).toBe("automation");
    expect(ch.name).toBe("Insert 1 - Volume");
    expect(classifyAutomationTarget(ch.automationTarget!, p)).toEqual({ kind: "insert", insert: 1, param: "volume", param_id: 192 });
    // Points are stored in beats; 4 bars of 4/4 = 16 beats.
    expect(ch.automationPoints!.map((x) => [x.position, x.value])).toEqual([
      [0, 0],
      [16, 1],
    ]);
    const clip = p.arrangements[0]!.clips.find((c) => c.item_index === iid)!;
    expect(clip.position).toBe(384);
    expect(clip.length).toBe(4 * 384);
    expect(clip.start_offset).toBe(-1);
    expect(clip.end_offset).toBe(-1);
  });

  test("the channel carries FL's automation defaults, not a sampler's", () => {
    // FL scales a clip's output to the channel's 0xDB range (bytes 0-3 / 4-7);
    // a cloned sampler (6400 / 10000) made value 1.0 render at fader 0.977.
    const { project, iid } = addAutomationClip(load(BASE_EMPTY), {
      target: { kind: "insert", insert: 1, param: "volume" },
      points: ramp,
      position_ticks: 0,
      track_index: 3,
    });
    const ev = reparse(project).events;
    const start = ev.findIndex((e) => e.kind === "u16" && e.opcode === 0x40 && e.value === iid);
    let end = start + 1;
    while (end < ev.length && !(ev[end]!.kind === "u16" && (ev[end]!.opcode === 0x40 || ev[end]!.opcode === 0x63))) end++;
    const scope = ev.slice(start + 1, end);
    // The one event order all 123 automation channels in FL 25/26's shipped projects use.
    expect(scope.map((e) => e.opcode.toString(16)).join(",")).toBe(
      "15,c9,d4,cb,9b,80,29,0,d1,8a,8b,59,61,30,45,56,47,53,4a,4b,4c,55,83,46,68,32,db,e5,dd,d7,84,90,91,ea,20,e4,e4,da,da,da,da,da,8f,14,aa,33",
    );
    const db = scope.find((e) => e.opcode === 0xdb)!;
    if (db.kind !== "blob") throw new Error("0xDB is a blob");
    const v = new DataView(db.payload.buffer, db.payload.byteOffset, db.payload.byteLength);
    expect([v.getUint32(0, true), v.getUint32(4, true)]).toEqual([0, 12800]);
  });

  test("a second automation gets its own channel, binding and clip", () => {
    const one = addAutomationClip(load(BASE_EMPTY), {
      target: { kind: "insert", insert: 1, param: "volume" },
      points: ramp,
      position_ticks: 0,
      track_index: 3,
    });
    const two = addAutomationClip(one.project, {
      target: { kind: "effect", insert: 2, slot: 1, param_index: 0 },
      points: ramp,
      position_ticks: 0,
      track_index: 4,
    });
    const p = reparse(two.project);
    expect(two.iid).not.toBe(one.iid);
    const t1 = classifyAutomationTarget(p.channels.find((c) => c.iid === one.iid)!.automationTarget!, p);
    const t2 = classifyAutomationTarget(p.channels.find((c) => c.iid === two.iid)!.automationTarget!, p);
    expect(t1).toMatchObject({ kind: "insert", insert: 1 });
    expect(t2).toMatchObject({ kind: "effect", insert: 2, slot: 1, param_index: 0 });
    const ids = p.arrangements[0]!.clips.map((c) => c.item_index);
    expect(ids).toContain(one.iid);
    expect(ids).toContain(two.iid);
  });

  test("master and the last insert address FL's own inserts", () => {
    const base = load(BASE_EMPTY);
    const last = base.inserts.length - 1;
    for (const insert of [0, last]) {
      const { project, iid } = addAutomationClip(base, {
        target: { kind: "insert", insert, param: "pan" },
        points: ramp,
        position_ticks: 0,
        track_index: 2,
      });
      const p = reparse(project);
      expect(classifyAutomationTarget(p.channels.find((c) => c.iid === iid)!.automationTarget!, p)).toMatchObject({
        kind: "insert",
        insert,
        param: "pan",
      });
    }
  });

  test("channel targets and unsorted points", () => {
    const { project, iid } = addAutomationClip(load(BASE_EMPTY), {
      target: { kind: "channel", channel: 0, param: "pitch" },
      points: [
        { ticks: 192, value: 1 },
        { ticks: 0, value: 0.5 },
      ],
      position_ticks: 0,
      track_index: 2,
    });
    const p = reparse(project);
    const ch = p.channels.find((c) => c.iid === iid)!;
    expect(classifyAutomationTarget(ch.automationTarget!, p)).toEqual({ kind: "channel", channel: 0, param: "pitch", param_id: 4 });
    expect(ch.automationPoints!.map((x) => x.value)).toEqual([0.5, 1]);
  });

  test("rejects bad targets and values", () => {
    const base = load(BASE_EMPTY);
    const bad = (opts: Partial<Parameters<typeof addAutomationClip>[1]>) => () =>
      addAutomationClip(base, {
        target: { kind: "insert", insert: 1, param: "volume" },
        points: ramp,
        position_ticks: 0,
        track_index: 2,
        ...opts,
      });
    expect(bad({ target: { kind: "insert", insert: 999, param: "volume" } })).toThrow(MutationError);
    expect(bad({ target: { kind: "effect", insert: 1, slot: 10, param_index: 0 } })).toThrow(MutationError);
    expect(bad({ target: { kind: "channel", channel: 77, param: "volume" } })).toThrow(MutationError);
    expect(bad({ points: [{ ticks: 0, value: 1.5 }] })).toThrow(MutationError);
    expect(bad({ points: [{ ticks: -1, value: 0 }] })).toThrow(MutationError);
    expect(bad({ points: [] })).toThrow(MutationError);
    expect(bad({ points: ramp, length_ticks: 100 })).toThrow(MutationError);
  });
});

describe("addAutomation (the add_automation kind)", () => {
  const BAR = 384;
  const pointsOf = (p: FLPProject, iid: number) =>
    p.channels.find((c) => c.iid === iid)!.automationPoints!.map((x) => [x.position * 96, Number(x.value.toFixed(4)), x.tension]);

  test("a linear shape over bars, with FL-style name and the next free track", async () => {
    const { addAutomation } = await import("../src/mutations/automation.ts");
    const r = addAutomation(load(BASE_EMPTY), {
      target: { insert: 1, param: "volume" },
      shape: { from: 0, to: 0.8 },
      start_bar: 2,
      bars: 4,
    });
    expect([r.position_ticks, r.length_ticks, r.track_index, r.name]).toEqual([2 * BAR, 4 * BAR, 0, "Insert 1 - Volume"]);
    const p = reparse(r.project);
    expect(pointsOf(p, r.iid)).toEqual([
      [0, 0, 0],
      [4 * BAR, 0.8, 0],
    ]);
    const next = addAutomation(r.project, { target: { insert: 2, param: "pan" }, shape: { from: 0, to: 1 }, bars: 1 });
    expect(next.track_index).toBe(1);
  });

  test("volume in dB uses the measured fader curve (0 dB = 0.8)", async () => {
    const { addAutomation } = await import("../src/mutations/automation.ts");
    const r = addAutomation(load(BASE_EMPTY), {
      target: { insert: 1, param: "volume" },
      shape: { from_db: -12.7, to_db: 0 },
      bars: 2,
    });
    expect(pointsOf(reparse(r.project), r.iid).map((x) => x[1])).toEqual([0.4, 0.8]);
  });

  test("ease_in, ease_out and hold_then_ramp", async () => {
    const { addAutomation } = await import("../src/mutations/automation.ts");
    const base = load(BASE_EMPTY);
    const shape = (s: Record<string, unknown>) => {
      const r = addAutomation(base, { target: { insert: 1, param: "volume" }, shape: { from: 0, to: 1, ...s }, bars: 4 });
      return pointsOf(reparse(r.project), r.iid);
    };
    // FL 26 render: tension -0.5 starts slow and builds late, +0.5 rises early.
    expect(shape({ curve: "ease_in" })[1]![2]).toBeCloseTo(-0.5);
    expect(shape({ curve: "ease_out" })[1]![2]).toBeCloseTo(0.5);
    expect(shape({ curve: "hold_then_ramp", hold_bars: 3 })).toEqual([
      [0, 0, 0],
      [3 * BAR, 0, 0],
      [4 * BAR, 1, 0],
    ]);
  });

  test("target forms and their errors", async () => {
    const { addAutomation } = await import("../src/mutations/automation.ts");
    const base = load(BASE_EMPTY);
    const kindOf = (target: Record<string, unknown>) => {
      const r = addAutomation(base, { target, shape: { from: 0, to: 1 }, bars: 1 });
      const p = reparse(r.project);
      return [classifyAutomationTarget(p.channels.find((c) => c.iid === r.iid)!.automationTarget!, p).kind, r.name];
    };
    expect(kindOf({ insert: 1, to: 2 })).toEqual(["insert", "Insert 1 - Send to Insert 2"]);
    expect(kindOf({ insert: 1, slot: 2, param: "mix" })).toEqual(["effect_slot", "Slot 2 - Insert 1 - Mix level"]);
    expect(kindOf({ insert: 1, slot: 2, param_index: 7 })).toEqual(["effect", "Slot 2 - Insert 1 - Param 7"]);
    expect(kindOf({ channel: 0, param: "pitch" })).toEqual(["channel", "Sampler - Channel pitch"]);
    expect(kindOf({ channel: 0, param_index: 3 })).toEqual(["generator", "Sampler - Param 3"]);
    expect(kindOf({ insert: 0, param: "volume" })[1]).toBe("Master - Volume");
    const bad = (spec: Record<string, unknown>) => () => addAutomation(base, { shape: { from: 0, to: 1 }, bars: 1, ...spec } as never);
    expect(bad({ target: { insert: 1 } })).toThrow(MutationError);
    expect(bad({ target: { insert: 1, param: "pan" }, shape: { from_db: -6, to_db: 0 } })).toThrow(MutationError);
    expect(bad({ target: { insert: 1, param: "volume" }, shape: undefined, points: undefined })).toThrow(MutationError);
  });
});

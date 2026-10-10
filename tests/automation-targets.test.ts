import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { FLPEvent } from "../src/parser/event.ts";
import type { FLPProject } from "../src/parser/flp-project.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";
import { createChannel } from "../src/mutations/index.ts";
import { classifyAutomationTarget } from "../src/model/automation.ts";

const BASE_EMPTY = join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp");
const DEMOS = "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data/Demo projects/Demo songs";
const THIEF = `${DEMOS}/Ookay - Thief.flp`;

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const reparse = (p: FLPProject) => {
  const b = serializeFLPProject(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

/** base_empty plus one automation channel bound by a hand-made 0xE3. */
function withBinding(param: number, destination: number): { project: FLPProject; iid: number } {
  const { project, iid } = createChannel(load(BASE_EMPTY), { kind: "automation", name: "auto" });
  const payload = new Uint8Array(20);
  const v = new DataView(payload.buffer);
  v.setUint16(2, iid, true);
  v.setUint16(8, param, true);
  v.setUint16(10, destination, true);
  const events: FLPEvent[] = [...project.events];
  const firstChannel = events.findIndex((e) => e.opcode === 0x40);
  events.splice(firstChannel, 0, { kind: "blob", opcode: 0xe3, payload });
  return { project: reparse({ ...project, events }), iid };
}

describe("mixer automation destinations use the MixerParams layout", () => {
  // FL ≥ 24.2 writes base 0x7000 + insert<<6 + slot, like its MixerParams
  // records; the old 0x2000 mask read every such target 64 inserts too high.
  test("FL 25 destination 0x72C5 is insert 11 slot 5", () => {
    const { project, iid } = withBinding(0x8000, 0x7000 + (11 << 6) + 5);
    const t = project.channels.find((c) => c.iid === iid)!.automationTarget!;
    expect(t.kind).toBe("mixer_slot");
    expect(t.targetInsertIndex).toBe(11);
    expect(t.targetSlotIndex).toBe(5);
  });

  test.skipIf(!existsSync(THIEF))("clip names agree with the decoded insert (FL 25 demo)", () => {
    const p = load(THIEF);
    const byName = (n: string) => p.channels.find((c) => c.name === n)!.automationTarget!;
    // The reverb's mix on the "CRASH 2" insert: a Fruity Reeverb 2 sits in that slot.
    const crash = byName("CRASH REVERB");
    const slot = p.inserts[crash.targetInsertIndex!]!.slots.find((s) => s.index === crash.targetSlotIndex);
    expect(slot?.internalName).toBe("Fruity Reeverb 2");
    const gb = byName("GROSS BEAT - Saw Bass");
    expect(p.inserts[gb.targetInsertIndex!]!.name).toBe("Saw Bass");
  });
});

describe("classifyAutomationTarget", () => {
  const classify = (param: number, destination: number) => {
    const { project, iid } = withBinding(param, destination);
    return classifyAutomationTarget(project.channels.find((c) => c.iid === iid)!.automationTarget!, project);
  };

  test("insert volume and pan", () => {
    expect(classify(0x1f00 + 192, 0x7000 + (3 << 6))).toEqual({ kind: "insert", insert: 3, param: "volume", param_id: 192 });
    expect(classify(0x1f00 + 193, 0x7000)).toEqual({ kind: "insert", insert: 0, param: "pan", param_id: 193 });
  });

  test("effect slot mix and on/off", () => {
    expect(classify(0x1f01, 0x7000 + (2 << 6) + 4)).toEqual({ kind: "effect_slot", insert: 2, slot: 4, param: "mix", param_id: 1 });
    expect(classify(0x1f00, 0x7000 + (2 << 6) + 4)).toEqual({ kind: "effect_slot", insert: 2, slot: 4, param: "enabled", param_id: 0 });
  });

  test("send level to another insert", () => {
    expect(classify(0x1f00 + 64 + 5, 0x7000 + (2 << 6))).toEqual({ kind: "insert", insert: 2, param: "send", to: 5, param_id: 69 });
  });

  test("effect plugin parameter names the plugin in that slot", () => {
    expect(classify(0x8000 | 12, 0x7000 + (1 << 6) + 3)).toEqual({
      kind: "effect",
      insert: 1,
      slot: 3,
      param_index: 12,
      plugin: null,
    });
  });

  test("channel params and generator plugin params", () => {
    expect(classify(0, 0)).toEqual({ kind: "channel", channel: 0, param: "volume", param_id: 0 });
    expect(classify(4, 0)).toEqual({ kind: "channel", channel: 0, param: "pitch", param_id: 4 });
    expect(classify(0x8000 | 476, 0)).toMatchObject({ kind: "generator", channel: 0, param_index: 476 });
  });

  test("describe shows each automation's target", async () => {
    const { project } = withBinding(0x1f00 + 192, 0x7000 + (3 << 6));
    const { toFlpInfoJson } = await import("../src/presentation/flp-info.ts");
    const auto = toFlpInfoJson(project).channels.find((c) => c.kind === "automation")!;
    expect(auto.automation_target).toEqual({ kind: "insert", insert: 3, param: "volume", param_id: 192 });
  });
});

describe("describe automation points", () => {
  test("carry exact ticks; `position` is FL's beats", async () => {
    const { addAutomationClip } = await import("../src/mutations/automation.ts");
    const { toFlpInfoJson } = await import("../src/presentation/flp-info.ts");
    const { project, iid } = addAutomationClip(load(BASE_EMPTY), {
      target: { kind: "insert", insert: 1, param: "volume" },
      points: [
        { ticks: 0, value: 0 },
        { ticks: 1536 + 48, value: 1 },
      ],
      position_ticks: 0,
      track_index: 2,
    });
    const auto = toFlpInfoJson(reparse(project)).channels.find((c) => c.iid === iid)!;
    expect(auto.automation_points.map((p) => p.ticks)).toEqual([0, 1584]);
  });
});

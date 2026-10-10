import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { FLPEvent } from "../src/parser/event.ts";
import type { FLPProject } from "../src/parser/flp-project.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";
import { instantiateNativePlugin, loadFactoryEffectPreset } from "../src/mutations/index.ts";
import { extractPluginSlotScope } from "../src/synth/craft-plugin-fixture.ts";
import { toFlpInfoJson } from "../src/presentation/flp-info.ts";

const BASE_EMPTY = join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp");
const DEMOS = "/Applications/FL Studio 2026.app/Contents/Resources/FL/Data/Demo projects/Demo songs";
const AFRICA = `${DEMOS}/Cuebur & Thandi Draai - Africa's Calling.flp`;
const PURPS = `${DEMOS}/Purps On The Beat Feat Luclover - Stroll Up.flp`;

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const reparse = (p: FLPProject) => {
  const b = serializeFLPProject(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const utf16 = (s: string) => new Uint8Array(Buffer.from(`${s}\0`, "utf16le"));
const into = (insert: number) => ({ kind: "mixer_slot" as const, insert_index: insert, slot_marker: 0 });

describe("stateless slots are plugins at FL's defaults", () => {
  // FL loads a plugin named in a slot (0xC9 + 0xD4) without a 0xD5 state with
  // its defaults (FL 26 render + re-save, 2026-10-10), and writes such slots
  // itself (FL 12 Balance / Reeverb 2, FL 24-25 dB meter).
  test("a named slot without state still holds the plugin", () => {
    const donor = {
      header: { format: 0x0030, n_channels: 6, ppq: 96 },
      events: [
        { kind: "blob", opcode: 0xc9, payload: utf16("Fruity Reeverb 2") },
        { kind: "blob", opcode: 0xd4, payload: new Uint8Array(52) },
        { kind: "blob", opcode: 0xd5, payload: new Uint8Array(24) },
      ],
    } as unknown as FLPProject;
    const { project } = loadFactoryEffectPreset(load(BASE_EMPTY), donor, { insert_index: 2, slot_marker: 0 });
    const stateless = { ...project, events: project.events.filter((e) => e.opcode !== 0xd5) };
    const slot = reparse(stateless).inserts[2]!.slots.find((s) => s.index === 1)!;
    expect(slot.hasPlugin).toBe(true);
    expect(slot.internalName).toBe("Fruity Reeverb 2");
  });
});

describe("copying a donor slot", () => {
  test.skipIf(!existsSync(AFRICA))("takes the exact slot asked for, not the first match", () => {
    const donor = load(AFRICA);
    // Fruity Reeverb 2 sits at insert 40 slot 3 and insert 47 slot 0 (FL numbering).
    expect(extractPluginSlotScope(donor, "Fruity Reeverb 2")).toMatchObject({ donorInsert: 40, donorSlot: 3 });
    expect(extractPluginSlotScope(donor, "Fruity Reeverb 2", { insert: 47, slot: 0 })).toMatchObject({
      donorInsert: 47,
      donorSlot: 0,
    });
    expect(() => extractPluginSlotScope(donor, "Fruity Reeverb 2", { insert: 47, slot: 1 })).toThrow();
  });

  test.skipIf(!existsSync(PURPS))("drops the producer's slot name", () => {
    const donor = load(PURPS);
    const renamed = toFlpInfoJson(donor)
      .mixer.inserts.flatMap((i) => i.slots.map((s) => ({ insert: i.index, ...s })))
      .find((s) => s.plugin?.name === "Sandy crust")!;
    const { project } = instantiateNativePlugin(load(BASE_EMPTY), donor, renamed.plugin!.internal_name!, into(1), {
      donorInsert: renamed.insert,
      donorSlot: renamed.index,
    });
    const slot = toFlpInfoJson(reparse(project)).mixer.inserts[1]!.slots.find((s) => s.plugin)!;
    expect(slot.plugin!.name).toBe(renamed.plugin!.internal_name!);
  });

  test.skipIf(!existsSync(AFRICA))("resetSettings leaves the state to FL's defaults", () => {
    const { project } = instantiateNativePlugin(load(BASE_EMPTY), load(AFRICA), "Fruity Reeverb 2", into(1), {
      resetSettings: true,
    });
    const p = reparse(project);
    const slot = p.inserts[1]!.slots.find((s) => s.internalName === "Fruity Reeverb 2")!;
    expect(slot.hasPlugin).toBe(true);
    const insertScopeStates = p.events.filter((e) => e.opcode === 0xd5).length;
    expect(insertScopeStates).toBe(load(BASE_EMPTY).events.filter((e) => e.opcode === 0xd5).length);
  });

  test("a VST keeps its state: the wrapper state names the plugin", () => {
    const events: FLPEvent[] = [
      { kind: "blob", opcode: 0xec, payload: new Uint8Array(12) },
      { kind: "blob", opcode: 0xc9, payload: utf16("Fruity Wrapper") },
      { kind: "blob", opcode: 0xd4, payload: new Uint8Array(52) },
      { kind: "blob", opcode: 0xd5, payload: new Uint8Array([1, 2, 3, 4]) },
      { kind: "u16", opcode: 0x62, value: 0 },
      { kind: "u32", opcode: 0x93, value: 0 },
    ];
    const donor = { ...load(BASE_EMPTY), events } as FLPProject;
    const { project } = instantiateNativePlugin(load(BASE_EMPTY), donor, "Fruity Wrapper", into(1), { resetSettings: true });
    const states = project.events.filter((e) => e.opcode === 0xd5 && e.kind === "blob" && e.payload.byteLength === 4);
    expect(states.length).toBe(1);
  });
});

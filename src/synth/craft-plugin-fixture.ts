/**
 * Craft a minimal FLP carrying a single named plugin, suitable as a
 * baseline for `sweep_plugin_layout.py` (Epic 5 / F2.4+).
 *
 * Strategy:
 * 1. Read a baseline FLP — typically `base_empty.flp` (no plugins,
 *    just the FL skeleton — channels=1, mixer=master+17 user inserts,
 *    1 empty arrangement).
 * 2. Read a donor FLP that has the target plugin in any mixer slot
 *    (e.g. `junie.flp` for Fruity Limiter at master slot 7).
 * 3. Locate the donor slot's full event scope (events from its
 *    `0x62` marker through the next `0x62` / `0x93`). FL needs the
 *    entire scope, not just `0xC9` + `0xD5` — the supporting
 *    `0xD4` (52-byte runtime data), `0x9B` u32, `0x80` u32 (color),
 *    `0x29` u8 metadata are all required for FL's runtime API to
 *    BIND the plugin (not just open its UI).
 * 4. Splice that scope into the baseline at the requested target
 *    `(insert, slotMarker)` — meaning "between `0x62 slotMarker`
 *    and the next `0x62`". Note: FL's IPC `getPluginName(insert,
 *    slot)` reports this plugin at `slotMarker + 1`. (Events before
 *    the first `0x62` of an insert appear at FL slot 0; events
 *    between `0x62 N` and `0x62 N+1` appear at FL slot N+1.)
 *
 * Empirically verified: the resulting FLP has FL accept + render the
 * plugin's UI AND bind it via `plugins.getPluginName` /
 * `plugins.setParamValue`, making it a valid input to the auto-sweep
 * RE tool.
 */
import { parseFLPFile } from "../parser/flp-project.ts";
import { serializeFLPProject } from "../parser/flp-write.ts";
import { readFileSync, writeFileSync } from "node:fs";
import type { FLPEvent } from "../parser/event.ts";
import type { FLPProject } from "../parser/flp-project.ts";

function toAB(b: Buffer): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

function readPath(path: string): FLPProject {
  return parseFLPFile(toAB(readFileSync(path)));
}

const OP_INSERT_FLAGS = 0xec;
const OP_NEW_SLOT = 0x62;
const OP_INSERT_END = 0x93;
const OP_PLUGIN_INTERNAL_NAME = 0xc9;
const OP_PLUGIN_NAME = 0xcb;

function decodeName(payload: Uint8Array): string {
  let end = payload.byteLength;
  while (end >= 2 && payload[end - 1] === 0 && payload[end - 2] === 0) end -= 2;
  return new TextDecoder("utf-16le" as "utf-8").decode(payload.subarray(0, end));
}

/**
 * Extract a single plugin slot's event scope from a donor FLP.
 * Matches by plugin name (checked against the slot's `0xC9` internal
 * name and `0xCB` display name); `at` pins the donor insert and slot
 * (FL's numbering, as describe reports it) instead of the first match.
 * Returns the full event subarray suitable for splicing into a target file.
 *
 * Slot numbering follows FL: the `0x62` marker with value k closes slot k;
 * events after an insert's last marker form the next slot.
 */
export function extractPluginSlotScope(
  donor: FLPProject,
  pluginName: string,
  at?: { insert: number; slot: number },
): { scope: FLPEvent[]; donorInsert: number; donorSlot: number } {
  let curInsert = 0;
  let nextSlot = 0;
  let inMixer = false;
  let candidateStart = -1;
  let candidateName: string | null = null;
  // Producers rename slots (0xCB); the internal name (0xC9) still identifies the plugin.
  let candidateInternal: string | null = null;
  const matches = (slot: number) =>
    (candidateName === pluginName || candidateInternal === pluginName) &&
    (at === undefined || (at.insert === curInsert && at.slot === slot));

  for (let i = 0; i < donor.events.length; i++) {
    const ev = donor.events[i]!;
    if (ev.opcode === OP_INSERT_FLAGS) {
      inMixer = true;
      nextSlot = 0;
      candidateStart = i + 1;
      candidateName = null;
      candidateInternal = null;
      continue;
    }
    if (!inMixer) continue;

    if (ev.kind === "u16" && ev.opcode === OP_NEW_SLOT) {
      if (candidateStart >= 0 && matches(ev.value)) {
        return { scope: donor.events.slice(candidateStart, i), donorInsert: curInsert, donorSlot: ev.value };
      }
      nextSlot = ev.value + 1;
      candidateStart = i + 1;
      candidateName = null;
      candidateInternal = null;
      continue;
    }

    if (ev.opcode === OP_INSERT_END) {
      if (candidateStart >= 0 && matches(nextSlot)) {
        return { scope: donor.events.slice(candidateStart, i), donorInsert: curInsert, donorSlot: nextSlot };
      }
      curInsert++;
      nextSlot = 0;
      candidateStart = -1;
      candidateName = null;
      candidateInternal = null;
      continue;
    }

    if (ev.kind === "blob" && ev.opcode === OP_PLUGIN_INTERNAL_NAME) {
      const n = decodeName(ev.payload);
      if (n.length > 0 && candidateInternal === null) candidateInternal = n;
      if (n.length > 0 && candidateName === null) candidateName = n;
    }
    if (ev.kind === "blob" && ev.opcode === OP_PLUGIN_NAME) {
      const n = decodeName(ev.payload);
      if (n.length > 0) candidateName = n;
    }
  }

  const where = at === undefined ? "" : ` at insert ${at.insert} slot ${at.slot}`;
  throw new Error(`plugin "${pluginName}" not found in donor FLP${where}`);
}

/**
 * Splice a plugin scope into the baseline at `(targetInsert,
 * targetSlotMarker)`. The slot scope is inserted RIGHT AFTER the
 * `0x62 targetSlotMarker` event of `targetInsert`, before any
 * subsequent `0x62`. FL's IPC reports the plugin at slot
 * `targetSlotMarker + 1`.
 */
export function craftPluginFixture(
  baseline: FLPProject,
  scope: FLPEvent[],
  targetInsert: number,
  targetSlotMarker: number,
): FLPProject {
  const events = [...baseline.events];
  let curInsert = 0;
  let inMixer = false;
  let insertedAt = -1;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.opcode === OP_INSERT_FLAGS) {
      inMixer = true;
      continue;
    }
    if (!inMixer) continue;
    if (ev.opcode === OP_INSERT_END) {
      curInsert++;
      continue;
    }
    if (curInsert === targetInsert && ev.kind === "u16" && ev.opcode === OP_NEW_SLOT) {
      if (ev.value === targetSlotMarker) {
        insertedAt = i + 1;
        break;
      }
    }
  }

  if (insertedAt < 0) {
    throw new Error(
      `target insert ${targetInsert} slot marker ${targetSlotMarker} not found in baseline`,
    );
  }
  events.splice(insertedAt, 0, ...withSlotLocation(scope, targetInsert, targetSlotMarker + 1));
  return { ...baseline, events };
}

/** Plugin runtime blob; starts with the u32 insert and u32 slot FL places the plugin at. */
const OP_PLUGIN_RUNTIME = 0xd4;

/**
 * Point the scope's `0xD4` runtime blob at (insert, slot). FL 26 places a
 * mixer plugin by these two fields, not by event position — a preset saved
 * on the master's first slot otherwise lands there (verified by FL re-save,
 * 2026-10-10).
 */
function withSlotLocation(scope: FLPEvent[], insert: number, slot: number): FLPEvent[] {
  return scope.map((ev) => {
    if (ev.kind !== "blob" || ev.opcode !== OP_PLUGIN_RUNTIME || ev.payload.byteLength < 8) return ev;
    const payload = new Uint8Array(ev.payload);
    const view = new DataView(payload.buffer);
    view.setUint32(0, insert, true);
    view.setUint32(4, slot, true);
    return { kind: "blob", opcode: OP_PLUGIN_RUNTIME, payload };
  });
}

/**
 * Top-level CLI entry. Parses argv and writes the synthesized FLP.
 * Run via `bun src/synth/craft-plugin-fixture.ts <args>`.
 */
function cliMain(argv: string[]): number {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--") && i + 1 < argv.length) {
      args[a.slice(2)] = argv[i + 1]!;
      i++;
    }
  }
  const required = ["baseline", "donor", "plugin", "out"];
  for (const k of required) {
    if (!args[k]) {
      console.error(`required: --baseline <flp> --donor <flp> --plugin "<name>" --out <flp>`);
      console.error(`optional: --target-insert N (default 0)  --target-slot-marker N (default 7)`);
      return 2;
    }
  }
  const targetInsert = args["target-insert"] ? Number(args["target-insert"]) : 0;
  const targetSlotMarker = args["target-slot-marker"] ? Number(args["target-slot-marker"]) : 7;

  const baseline = readPath(args["baseline"]!);
  const donor = readPath(args["donor"]!);
  const { scope, donorInsert, donorSlot } = extractPluginSlotScope(donor, args["plugin"]!);
  console.error(
    `[craft] extracted ${scope.length} events from donor insert=${donorInsert} slotMarker=${donorSlot}`,
  );
  const result = craftPluginFixture(baseline, scope, targetInsert, targetSlotMarker);
  const bytes = serializeFLPProject(result);
  writeFileSync(args["out"]!, bytes);
  console.error(
    `[craft] wrote ${args["out"]} (${bytes.byteLength} bytes); FL IPC slot index = ${targetSlotMarker + 1}`,
  );

  // Verify by re-parsing.
  const verify = parseFLPFile(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
  for (const ins of verify.inserts) {
    for (const slot of ins.slots ?? []) {
      if (slot.hasPlugin) {
        console.error(
          `[craft]   verify: insert ${ins.index} slot ${slot.index}: ${slot.pluginName || slot.internalName}`,
        );
      }
    }
  }
  return 0;
}

if (import.meta.main) {
  process.exit(cliMain(process.argv.slice(2)));
}

import { describe, expect, test } from "bun:test";

import type { FLPEvent } from "../src/parser/event.ts";
import type { ProjectMetadata } from "../src/model/metadata.ts";
import { buildArrangements } from "../src/parser/project-builder.ts";

const OP_ARRANGEMENT_NEW = 0x63;
const OP_PLAYLIST = 0xe9;
const OP_TIMEMARKER_POSITION = 0x94;
const PATTERN_BASE = 20480;

/** One 32-byte pre-FL-21 clip record placing pattern `patternId` at `position`. */
function clipRecord(position: number, patternId: number, length: number): Uint8Array {
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);
  view.setUint32(0, position, true);
  view.setUint16(4, PATTERN_BASE, true);
  view.setUint16(6, PATTERN_BASE + patternId, true);
  view.setUint32(8, length, true);
  view.setUint16(12, 499, true); // track 1 (reversed index)
  view.setFloat32(24, -1, true);
  view.setFloat32(28, -1, true);
  return buf;
}

const FL12 = { version: { major: 12, minor: 5, patch: 1, build: 5 } } as unknown as ProjectMetadata;

describe("buildArrangements on pre-FL-20 projects (no 0x63 arrangement events)", () => {
  test("playlist clips land in an implicit arrangement 0", () => {
    const events: FLPEvent[] = [
      { kind: "blob", opcode: OP_PLAYLIST, payload: clipRecord(384, 1, 1536) },
    ];
    const arrs = buildArrangements(events, [], [{ id: 1 }], FL12);
    expect(arrs).toHaveLength(1);
    expect(arrs[0]?.id).toBe(0);
    expect(arrs[0]?.clips.map((c) => [c.position, c.length])).toEqual([[384, 1536]]);
  });

  test("time markers attach to the implicit arrangement", () => {
    const events: FLPEvent[] = [
      { kind: "u32", opcode: OP_TIMEMARKER_POSITION, value: 768 },
      { kind: "blob", opcode: OP_PLAYLIST, payload: clipRecord(0, 1, 384) },
    ];
    const arrs = buildArrangements(events, [], [{ id: 1 }], FL12);
    expect(arrs[0]?.timemarkers.map((m) => m.position)).toEqual([768]);
  });

  test("projects with 0x63 keep ignoring events before the first arrangement", () => {
    const events: FLPEvent[] = [
      { kind: "blob", opcode: OP_PLAYLIST, payload: clipRecord(0, 1, 384) },
      { kind: "u16", opcode: OP_ARRANGEMENT_NEW, value: 0 },
    ];
    const arrs = buildArrangements(events, [], [{ id: 1 }], FL12);
    expect(arrs).toHaveLength(1);
    expect(arrs[0]?.clips).toEqual([]);
  });
});

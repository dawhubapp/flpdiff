import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { FLPEvent } from "../src/parser/event.ts";
import type { ProjectMetadata } from "../src/model/metadata.ts";
import { decodeClips, trackIndexOf } from "../src/model/arrangement.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { buildArrangements } from "../src/parser/project-builder.ts";
import { toFlpInfoJson } from "../src/presentation/flp-info.ts";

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

describe("track index of a clip", () => {
  const tracks = (n: number) => Array.from({ length: n }, (_, index) => ({ index }));
  const clip = (track_rvidx: number) => ({
    position: 0, item_index: 1, length: 96, track_rvidx, group: 0, item_flags: 0, start_offset: -1, end_offset: -1,
  });

  test("FL 12.5 playlists have 199 tracks, so the reversed index counts from 198", () => {
    expect(trackIndexOf({ id: 0, tracks: tracks(199), clips: [], timemarkers: [] }, clip(196))).toBe(2);
  });

  test("FL 12.9.1+ playlists have 500 tracks", () => {
    expect(trackIndexOf({ id: 0, tracks: tracks(500), clips: [], timemarkers: [] }, clip(497))).toBe(2);
  });

  test("no track descriptors falls back to the 500-track layout", () => {
    expect(trackIndexOf({ id: 0, tracks: [], clips: [], timemarkers: [] }, clip(497))).toBe(2);
  });

  test("FL 12.9.1+ files may save fewer track descriptors than the 500 their clips count on", () => {
    // Exoplanet (FL 12.9.3) writes 108 0xEE descriptors per arrangement, but
    // its clips' reversed indices are relative to 499.
    const fl129 = { version: { major: 12, minor: 9, patch: 3, build: 321 } } as unknown as ProjectMetadata;
    const arr = { id: 0, tracks: tracks(108), clips: [], timemarkers: [] };
    expect(trackIndexOf(arr, clip(454), fl129)).toBe(45);
    // Pre-12.9.1 versions keep the 199-track numbering whatever the descriptor count.
    expect(trackIndexOf(arr, clip(196), FL12)).toBe(2);
  });

  test("describe JSON puts FL 12.5 clips on their tracks", () => {
    const buf = readFileSync(join(import.meta.dir, "corpus/re_base/fl25/base_empty.flp"));
    const project = parseFLPFile(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    project.metadata = { ...project.metadata, version: { major: 12, minor: 5, patch: 1, build: 5 } };
    project.arrangements = [{ id: 0, tracks: tracks(199), clips: [clip(196)], timemarkers: [] }];
    const json = toFlpInfoJson(project);
    expect(json.arrangements[0]?.tracks[2]?.items).toHaveLength(1);
  });
});

describe("clip record size", () => {
  // Eight 60-byte FL 21-format records = 480 bytes, which also divides by 32.
  const sixty = (n: number) => {
    const buf = new Uint8Array(60 * n);
    const v = new DataView(buf.buffer);
    for (let i = 0; i < n; i++) {
      v.setUint32(i * 60, i * 384, true);
      v.setUint16(i * 60 + 4, PATTERN_BASE, true);
      v.setUint16(i * 60 + 6, PATTERN_BASE + 1, true);
      v.setUint32(i * 60 + 8, 384, true);
      v.setUint16(i * 60 + 12, 499, true);
    }
    return buf;
  };

  test("decodes at the size whose pattern base checks out, not the version guess", () => {
    const clips = decodeClips(sixty(8), 32); // FL 20.99: the version rule says 32
    expect(clips.map((c) => c.position)).toEqual([0, 384, 768, 1152, 1536, 1920, 2304, 2688]);
  });

  test("keeps the preferred size when its records are valid", () => {
    expect(decodeClips(clipRecord(384, 1, 1536), 32).map((c) => c.position)).toEqual([384]);
  });
});

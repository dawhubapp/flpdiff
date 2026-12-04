import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { clipRecordSize, decodeClips } from "../src/model/arrangement.ts";
import { FLPParseError } from "../src/parser/errors.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";

const PATTERN_BASE = 0x5000;

/** `n` clip records of `size` bytes, each carrying the pattern base at bytes 4-5. */
function records(n: number, size: number, patternBase = true): Uint8Array {
  const out = new Uint8Array(n * size);
  const view = new DataView(out.buffer);
  for (let i = 0; i < n; i++) {
    const p = i * size;
    view.setUint32(p, i * 384, true);
    if (patternBase) view.setUint16(p + 4, PATTERN_BASE, true);
    view.setUint16(p + 6, PATTERN_BASE + 1, true);
    view.setUint32(p + 8, 384, true);
    view.setUint16(p + 12, 499 - (i % 3), true);
  }
  return out;
}

describe("clip record size", () => {
  test("FL 26: 1052 records of 88 bytes, a length that 32 also divides (issue #2)", () => {
    const payload = records(1052, 88);
    expect(payload.byteLength).toBe(92_576);
    expect(clipRecordSize(payload, 88)).toBe(88);
    // Even when the FL version asks for 80, the records themselves decide.
    expect(clipRecordSize(payload, 80)).toBe(88);
    const clips = decodeClips(payload, 80);
    expect(clips.length).toBe(1052);
    expect(clips.every((c) => c.length === 384)).toBe(true);
  });

  test("pre-FL 21 records without a pattern base still decode at the version's size", () => {
    const payload = records(5, 32, false);
    expect(clipRecordSize(payload, 32)).toBe(32);
    expect(decodeClips(payload, 32).length).toBe(5);
  });

  test("an empty playlist has no clips", () => {
    expect(clipRecordSize(new Uint8Array(0), 88)).toBe(0);
    expect(decodeClips(new Uint8Array(0), 88)).toEqual([]);
  });

  test("records that fit no layout are not guessed at another size", () => {
    // 800 bytes divide by 80 and 32, but no 80-byte stride carries the
    // pattern base, and the FL version asks for 88.
    const payload = new Uint8Array(800);
    payload.set(records(9, 88));
    expect(clipRecordSize(payload, 88)).toBe(0);
    expect(() => decodeClips(payload, 88)).toThrow(/800 bytes/);
  });
});

describe("a playlist with an unknown record layout", () => {
  const FL26 = join(import.meta.dir, "corpus/re_base/fl26/automation_resaved.flp");

  test("fails the parse with the event's position instead of inventing clips", () => {
    const b = readFileSync(FL26);
    const project = parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    const index = project.events.findIndex((e) => e.opcode === 0xe9);
    const ev = project.events[index]!;
    if (ev.kind !== "blob") throw new Error("no playlist");
    const longer = new Uint8Array(ev.payload.byteLength + 8);
    longer.set(ev.payload);
    const events = project.events.map((e, i) => (i === index ? { ...ev, payload: longer } : e));
    const bytes = serializeFLPProject({ ...project, events });

    let error: unknown;
    try {
      parseFLPFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(FLPParseError);
    const err = error as FLPParseError;
    expect(err.ctx.opcode).toBe(0xe9);
    expect(err.ctx.eventIndex).toBe(index);
    // The reported offset points at the playlist event's opcode byte.
    expect(bytes[err.ctx.byteOffsetAbsolute]).toBe(0xe9);
    expect(err.message).toMatch(/800 bytes/);
  });
});

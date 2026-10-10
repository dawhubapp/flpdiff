import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { FLPProject } from "../src/parser/flp-project.ts";
import { parseFLPFile } from "../src/parser/flp-project.ts";
import { serializeFLPProject } from "../src/parser/flp-write.ts";
import { addClip, moveClip, removeClip } from "../src/mutations/index.ts";
import { addAutomationClip } from "../src/mutations/automation.ts";

// base_empty + a kick pattern on 8 one-bar clips + an insert 1 volume
// automation clip (track 5, 8 bars), written by flpdiff and re-saved by
// FL Studio 26.1.7. FL 26 writes 88-byte clip records.
const FL26 = join(import.meta.dir, "corpus/re_base/fl26/automation_resaved.flp");

const load = (p: string) => {
  const b = readFileSync(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const reparse = (p: FLPProject) => {
  const b = serializeFLPProject(p);
  return parseFLPFile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const playlist = (p: FLPProject) => {
  const ev = p.events.find((e) => e.opcode === 0xe9);
  if (ev?.kind !== "blob") throw new Error("no playlist");
  return ev.payload;
};

describe("FL 26 playlists (88-byte clip records)", () => {
  test("reads every clip", () => {
    const p = load(FL26);
    expect(playlist(p).byteLength).toBe(9 * 88);
    const clips = p.arrangements[0]!.clips;
    expect(clips.length).toBe(9);
    const auto = clips.find((c) => c.item_index === 2)!;
    expect([auto.position, auto.length, auto.track_rvidx]).toEqual([0, 3072, 494]);
  });

  test("addClip appends a record of FL 26's size", () => {
    const out = reparse(
      addClip(load(FL26), 0, { kind: "pattern", ref_id: 1, position_ticks: 3072, length_ticks: 384, track_index: 0 }),
    );
    const bytes = playlist(out);
    expect(bytes.byteLength).toBe(10 * 88);
    const last = new DataView(bytes.buffer, bytes.byteOffset + 9 * 88, 88);
    expect(last.getUint32(76, true)).toBe(0xffffffff);
    expect(out.arrangements[0]!.clips.length).toBe(10);
  });

  test("removeClip and moveClip keep the 88-byte layout", () => {
    const removed = reparse(removeClip(load(FL26), 0, { track_index: 5 }));
    expect(playlist(removed).byteLength).toBe(8 * 88);
    expect(removed.arrangements[0]!.clips.some((c) => c.item_index === 2)).toBe(false);

    const moved = reparse(moveClip(load(FL26), 0, { track_index: 5 }, { position_ticks: 384 }));
    const clips = moved.arrangements[0]!.clips;
    expect(clips.length).toBe(9);
    expect(clips.find((c) => c.item_index === 2)!.position).toBe(384);
    expect(clips.filter((c) => c.item_index !== 2).every((c) => c.length === 384)).toBe(true);
  });

  test("an automation clip added to an FL 26 project", () => {
    const { project, iid } = addAutomationClip(load(FL26), {
      target: { kind: "insert", insert: 1, param: "pan" },
      points: [
        { ticks: 0, value: 0 },
        { ticks: 384, value: 1 },
      ],
      position_ticks: 0,
      track_index: 6,
    });
    const p = reparse(project);
    expect(playlist(p).byteLength).toBe(10 * 88);
    expect(p.arrangements[0]!.clips.find((c) => c.item_index === iid)?.length).toBe(384);
  });
});

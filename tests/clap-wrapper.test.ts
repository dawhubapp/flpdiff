import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parseFLPFile } from "../src/parser/flp-project.ts";
import { decodeVSTWrapper } from "../src/parser/vst-wrapper.ts";
import type { MixerSlot } from "../src/model/mixer-insert.ts";

/**
 * Wrapper record 58 carries a CLAP plugin id. Fabricated payloads below
 * mirror the byte layout FL 26 writes (4-byte `type` header, then
 * id/len64/data records) so the decoder's format inference is covered
 * without depending on a fixture for every shape.
 *
 * The committed fixture `corpus/re_base/fl26/clap_one_proq4.flp` is a real
 * FabFilter Pro-Q 4 CLAP slot spliced into `base_one_insert.flp` with
 * `extractPluginSlotScope(donor, "Fruity Wrapper", { insert: 1, slot: 0 })`
 * + `craftPluginFixture` from `src/synth/craft-plugin-fixture.ts`. The
 * donor was an FL 26.1.3 save; only this one slot's events were copied.
 */

const RECORD_HEADER = 12;

function record(id: number, data: Uint8Array | string): Uint8Array {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const out = new Uint8Array(RECORD_HEADER + bytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, id, true);
  view.setBigUint64(4, BigInt(bytes.byteLength), true);
  out.set(bytes, RECORD_HEADER);
  return out;
}

/** A `0xD5` wrapper blob: type header (12 for FL 26) + records. */
function wrapper(...records: Uint8Array[]): Uint8Array {
  const total = 4 + records.reduce((n, r) => n + r.byteLength, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, 12, true);
  let pos = 4;
  for (const r of records) {
    out.set(r, pos);
    pos += r.byteLength;
  }
  return out;
}

const CLAP_ID = "com.FabFilter.Pro-Q.4";
const VST3_GUID = new Uint8Array(16).fill(0xab);

describe("decodeVSTWrapper — hosting format from identity record", () => {
  test("record 58 marks CLAP and surfaces the plugin id", () => {
    const info = decodeVSTWrapper(
      wrapper(record(54, "Pro-Q 4"), record(55, "/x/FabFilter Pro-Q 4.clap"), record(58, CLAP_ID)),
    );
    expect(info.format).toBe("clap");
    expect(info.clapId).toBe(CLAP_ID);
    expect(info.fourCC).toBeUndefined();
    expect(info.name).toBe("Pro-Q 4");
  });

  test("record 52 marks VST3 (no CLAP id, no FourCC)", () => {
    const info = decodeVSTWrapper(wrapper(record(52, VST3_GUID), record(54, "Serum2")));
    expect(info.format).toBe("vst3");
    expect(info.clapId).toBeUndefined();
  });

  test("record 51 marks VST2", () => {
    const info = decodeVSTWrapper(wrapper(record(51, "XfrX"), record(54, "Serum")));
    expect(info.format).toBe("vst2");
    expect(info.fourCC).toBe("XfrX");
  });

  test("CLAP wins when both a CLAP id and a GUID are present", () => {
    const info = decodeVSTWrapper(wrapper(record(52, VST3_GUID), record(58, CLAP_ID)));
    expect(info.format).toBe("clap");
  });

  test("no identity record leaves format undefined (native-looking wrapper)", () => {
    const info = decodeVSTWrapper(wrapper(record(54, "Mystery")));
    expect(info.format).toBeUndefined();
  });
});

const FL26_CORPUS = resolve(import.meta.dir, "./corpus/re_base/fl26");

function clapSlots(): MixerSlot[] {
  const buf = readFileSync(resolve(FL26_CORPUS, "clap_one_proq4.flp"));
  const project = parseFLPFile(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  return project.inserts.flatMap((i) => i.slots).filter((s) => s.hasPlugin === true);
}

describe("CLAP plugin slot (clap_one_proq4.flp fixture)", () => {
  test("slot plugin is decoded with format clap and the FabFilter identity", () => {
    // The baseline shell carries its own native EQ slot, so pick the wrapped one.
    const slots = clapSlots().filter((s) => s.internalName === "Fruity Wrapper");
    expect(slots).toHaveLength(1);
    const slot = slots[0]!;
    expect(slot.pluginFormat).toBe("clap");
    expect(slot.pluginClapId).toBe("com.FabFilter.Pro-Q.4");
    expect(slot.pluginVstName).toBe("Pro-Q 4");
    expect(slot.pluginVendor).toBe("FabFilter");
  });
});

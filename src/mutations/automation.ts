/**
 * Automation clip writers (Epic 10 / F12.3): the `0xE3` binding, the `0xEA`
 * points and a playlist clip for a new automation channel.
 *
 * Formats were surveyed on 2026-10-10 across 170 FL ≥ 20 projects (FL's
 * shipped demos and templates plus the local corpus):
 *
 * - `0xE3` is 20 bytes: `u16 0 | u16 source iid | u32 0 | u16 param |
 *   u16 destination | u32 8 | u32 469`, in one block before the first
 *   channel. Destinations and params: see `model/automation.ts`.
 * - `0xEA` is a 17-byte header, `u32 count`, `count × 24` point records
 *   `{f64 delta beats, f64 value, f32 tension, u8 curve, 0, 0, u8 sign}`, and
 *   a 112-byte trailer. The header and trailer are constant in >95% of clips.
 *   `sign` is 0 on the first point, else 1 / 2 / 0xFF for positive / zero /
 *   negative tension.
 */

import type { FLPEvent } from "../parser/event.ts";
import type { FLPProject } from "../parser/flp-project.ts";
import { MIXER_PARAM_BASE, PLUGIN_PARAM_FLAG, CHANNEL_PARAMS } from "../model/automation.ts";
import { decodeMixerParams, insertChannelData, mixerRecordLayout } from "../model/mixer-insert.ts";
import { MutationError, addClip, createChannel, encodeUtf16LeNullTerminated, insertVolumeFromDb } from "./index.ts";
import { clipRecordSizeForVersion, decodeClips, trackIndexOf } from "../model/arrangement.ts";

const OP_NEW_CHANNEL = 0x40;
const OP_ARRANGEMENT_NEW = 0x63;
const OP_INSERT_FLAGS = 0xec;
const OP_INSERT_END = 0x93;
const OP_REMOTE_CONTROLLER = 0xe3;
const OP_AUTOMATION_POINTS = 0xea;
const OP_MIXER_PARAMS = 0xe1;
const OP_PLAYLIST = 0xe9;
const OP_NAME = 0xcb;
const OP_PLUGIN_RUNTIME = 0xd4;

const MIXER_SLOT_COUNT = 10;
const POINT_RECORD_SIZE = 24;
const POINTS_HEADER = hex("0100000040000000000400000003000000");
const POINTS_TRAILER = hex(
  "01000000ffffffffffffffffffffffffffffffff800000008000000000000000800000000500000003000000" +
    "010000000000000000000000000000000000f03f00000000000000000100000000000000ffffffffffffffff" +
    "fffffffffbb2000000000000000000000000000000000000",
);

function hex(s: string): Uint8Array {
  return new Uint8Array(s.match(/../g)!.map((b) => parseInt(b, 16)));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);
}

/**
 * FL's automation-channel scope after `0x40`: the one event order and the
 * modal values shared by all 123 automation channels in FL 25/26's shipped
 * projects (2026-10-10). Blobs are hex; `0xCB` (name) and `0xEA` (points)
 * are filled per clip, `0xD4` gets the channel's unique voice UIDs (bytes 36
 * and 40). `0xDB` bytes 0-3 / 4-7 are the clip's output range, 0..12800:
 * FL maps a point value v to lo + v * (hi - lo) of the target's range.
 */
const AUTOMATION_CHANNEL_TEMPLATE: ReadonlyArray<readonly [number, number | string]> = [
  [0x15, 5],
  [0xc9, "0000"],
  [0xd4, "0000000000000000ffffffff00000000500000000000000000000000000000000000000006000000300000000000000000000000"],
  [0xcb, ""],
  [0x9b, 0],
  [0x80, 9854857],
  [0x29, 1],
  [0x00, 1],
  [0xd1, "0000000000190000000000000400000090000000"],
  [0x8a, 8388736],
  [0x8b, 65536],
  [0x59, 0],
  [0x61, 128],
  [0x30, 0],
  [0x45, 128],
  [0x56, 256],
  [0x47, 1024],
  [0x53, 0],
  [0x4a, 0],
  [0x4b, 0],
  [0x4c, 0],
  [0x55, 2048],
  [0x83, 8388608],
  [0x46, 0],
  [0x68, 0],
  [0x32, 1],
  [0xdb, "000000000032000000000000000100000000000000000000"],
  [0xe5, "0000000000320000000000000000000000000000"],
  [0xdd, "01000000f401000000"],
  [0xd7, "ffffffff0000000001000000ffffffff3c0000000000803f0000803f0000803f0000803f0000803f0000000001000000ffffffff000400003000000000000100a7050000000000000001000000000000000000000000000000000000010000000000000000000000000000000000000002000000feffffffffffffff000000000000000000000000000000000000f03f0000000000000000ffffffff01010000000000000000e03f"],
  [0x84, 0],
  [0x90, 0],
  [0x91, 0],
  [0xea, ""],
  [0x20, 0],
  [0xe4, "64000000000000000000000000000000"],
  [0xe4, "3c000000000000000000000000000000"],
  [0xda, "000000000000000064000000204e0000204e00003075000032000000204e00000000000064000000204e000000000000b680000000000000000000000000000000000000"],
  [0xda, "040000000000000064000000204e0000204e00003075000032000000204e00000000000064000000204e000000000000b68000000000000000000000000000009bffffff"],
  [0xda, "000000000000000064000000204e0000204e00003075000032000000204e00000000000064000000204e000000000000b680000000000000000000000000000000000000"],
  [0xda, "000000000000000064000000204e0000204e00003075000032000000204e00000000000064000000204e000000000000b680000000000000000000000000000000000000"],
  [0xda, "000000000000000064000000204e0000204e00003075000032000000204e00000000000064000000204e000000000000b680000000000000000000000000000000000000"],
  [0x8f, 3],
  [0x14, 0],
  [0xaa, 0],
  [0x33, 0],
];

function automationChannelScope(name: string, d4Uids: readonly [number, number], points: Uint8Array): FLPEvent[] {
  return AUTOMATION_CHANNEL_TEMPLATE.map(([opcode, value]): FLPEvent => {
    if (opcode === OP_NAME) return { kind: "blob", opcode, payload: encodeUtf16LeNullTerminated(name) };
    if (opcode === OP_AUTOMATION_POINTS) return { kind: "blob", opcode, payload: points };
    if (typeof value === "string") {
      const payload = hex(value);
      if (opcode === OP_PLUGIN_RUNTIME) {
        const v = new DataView(payload.buffer);
        v.setUint32(36, d4Uids[0], true);
        v.setUint32(40, d4Uids[1], true);
      }
      return { kind: "blob", opcode, payload };
    }
    if (opcode < 0x40) return { kind: "u8", opcode, value };
    if (opcode < 0x80) return { kind: "u16", opcode, value };
    return { kind: "u32", opcode, value };
  });
}

/** Parameter word + destination word of a `0xE3` binding. */
export type AutomationBinding = { param: number; destination: number };

/** The 20-byte `0xE3` payload FL writes for a fresh binding. */
export function encodeRemoteController(sourceIid: number, binding: AutomationBinding): Uint8Array {
  const out = new Uint8Array(20);
  const v = new DataView(out.buffer);
  v.setUint16(2, sourceIid, true);
  v.setUint16(8, binding.param, true);
  v.setUint16(10, binding.destination, true);
  v.setUint32(12, 8, true);
  v.setUint32(16, 469, true);
  return out;
}

/** One stored point: `delta` in beats since the previous point. */
export type AutomationRecord = { delta: number; value: number; tension: number; curve: number };

function signByte(first: boolean, tension: number): number {
  if (first) return 0;
  return tension > 0 ? 1 : tension < 0 ? 0xff : 2;
}

/**
 * Raw point records of a `0xEA` payload, or null when its header, trailer or
 * per-point bytes differ from what `encodeAutomationRecords` writes.
 */
export function decodeAutomationRecords(payload: Uint8Array): AutomationRecord[] | null {
  if (payload.byteLength < 21 || !equalBytes(payload.subarray(0, 17), POINTS_HEADER)) return null;
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = v.getUint32(17, true);
  const end = 21 + count * POINT_RECORD_SIZE;
  if (payload.byteLength !== end + POINTS_TRAILER.byteLength) return null;
  if (!equalBytes(payload.subarray(end), POINTS_TRAILER)) return null;
  const out: AutomationRecord[] = [];
  for (let i = 0; i < count; i++) {
    const o = 21 + i * POINT_RECORD_SIZE;
    const tension = v.getFloat32(o + 16, true);
    if (payload[o + 21] !== 0 || payload[o + 22] !== 0 || payload[o + 23] !== signByte(i === 0, tension)) return null;
    out.push({ delta: v.getFloat64(o, true), value: v.getFloat64(o + 8, true), tension, curve: payload[o + 20]! });
  }
  return out;
}

/** A `0xEA` payload with FL's standard header and trailer. */
export function encodeAutomationRecords(records: readonly AutomationRecord[]): Uint8Array {
  const end = 21 + records.length * POINT_RECORD_SIZE;
  const out = new Uint8Array(end + POINTS_TRAILER.byteLength);
  const v = new DataView(out.buffer);
  out.set(POINTS_HEADER, 0);
  v.setUint32(17, records.length, true);
  records.forEach((r, i) => {
    const o = 21 + i * POINT_RECORD_SIZE;
    v.setFloat64(o, r.delta, true);
    v.setFloat64(o + 8, r.value, true);
    v.setFloat32(o + 16, r.tension, true);
    out[o + 20] = r.curve;
    out[o + 23] = signByte(i === 0, r.tension);
  });
  out.set(POINTS_TRAILER, end);
  return out;
}

/** What a new automation controls. Inserts and slots use FL's numbering (0 = master). */
export type AutomationTargetInput =
  | { kind: "insert"; insert: number; param: "volume" | "pan" | "stereo_separation" }
  | { kind: "send"; insert: number; to: number }
  | { kind: "effect_slot"; insert: number; slot: number; param: "mix" | "enabled" }
  | { kind: "effect"; insert: number; slot: number; param_index: number }
  | { kind: "channel"; channel: number; param: string }
  | { kind: "generator"; channel: number; param_index: number };

const INSERT_PARAM_IDS = { volume: 192, pan: 193, stereo_separation: 194 } as const;
const SLOT_PARAM_IDS = { mix: 1, enabled: 0 } as const;
const SEND_BASE = 64;

/** Encode a target as FL's `0xE3` param + destination for this project. */
export function automationBinding(project: FLPProject, target: AutomationTargetInput): AutomationBinding {
  const invalid = (msg: string) => new MutationError("INVALID_ARGS", msg);
  const insertCount = project.inserts.length;
  const mixerDestination = (insert: number, slot: number): number => {
    if (!Number.isInteger(insert) || insert < 0 || insert >= insertCount) {
      throw invalid(`insert must be 0..${insertCount - 1}, got ${insert}`);
    }
    if (!Number.isInteger(slot) || slot < 0 || slot >= MIXER_SLOT_COUNT) {
      throw invalid(`effect slot must be 0..${MIXER_SLOT_COUNT - 1}, got ${slot}`);
    }
    const params = project.events.find((e) => e.opcode === OP_MIXER_PARAMS && e.kind === "blob");
    const layout = mixerRecordLayout(params?.kind === "blob" ? decodeMixerParams(params.payload) : []);
    return insertChannelData(insert, layout, insertCount) + slot;
  };
  const paramIndex = (index: number): number => {
    if (!Number.isInteger(index) || index < 0 || index >= PLUGIN_PARAM_FLAG) {
      throw invalid(`param_index must be 0..${PLUGIN_PARAM_FLAG - 1}, got ${index}`);
    }
    return PLUGIN_PARAM_FLAG | index;
  };
  const channel = (iid: number): number => {
    const ch = project.channels.find((c) => c.iid === iid);
    if (ch === undefined || ch.kind === "automation") throw invalid(`no channel with iid ${iid} to automate`);
    return iid;
  };
  switch (target.kind) {
    case "insert": {
      const id = INSERT_PARAM_IDS[target.param];
      if (id === undefined) throw invalid(`insert param must be volume, pan or stereo_separation`);
      return { param: MIXER_PARAM_BASE + id, destination: mixerDestination(target.insert, 0) };
    }
    case "send": {
      if (!Number.isInteger(target.to) || target.to < 0 || target.to >= insertCount || target.to === target.insert) {
        throw invalid(`send target must be another insert 0..${insertCount - 1}, got ${target.to}`);
      }
      return { param: MIXER_PARAM_BASE + SEND_BASE + target.to, destination: mixerDestination(target.insert, 0) };
    }
    case "effect_slot": {
      const id = SLOT_PARAM_IDS[target.param];
      if (id === undefined) throw invalid(`effect slot param must be mix or enabled`);
      return { param: MIXER_PARAM_BASE + id, destination: mixerDestination(target.insert, target.slot) };
    }
    case "effect":
      return { param: paramIndex(target.param_index), destination: mixerDestination(target.insert, target.slot) };
    case "channel": {
      const entry = Object.entries(CHANNEL_PARAMS).find(([, name]) => name === target.param);
      if (entry === undefined) {
        throw invalid(`channel param must be one of ${Object.values(CHANNEL_PARAMS).join(", ")}`);
      }
      return { param: Number(entry[0]), destination: channel(target.channel) };
    }
    case "generator":
      return { param: paramIndex(target.param_index), destination: channel(target.channel) };
    default:
      throw invalid(`unknown automation target kind`);
  }
}

/** A point on the new clip: `ticks` from the clip start, `value` 0..1 of the parameter's range. */
export type AutomationPointInput = { ticks: number; value: number; tension?: number };

export type AddAutomationClipOptions = {
  target: AutomationTargetInput;
  points: readonly AutomationPointInput[];
  name?: string;
  /** Playlist position of the clip. */
  position_ticks: number;
  /** Clip length; defaults to the last point (at least one beat). */
  length_ticks?: number;
  /** 0-based playlist track (FL display order). */
  track_index: number;
  arrangement_id?: number;
};

/**
 * Add an automation channel bound to `target`, with `points`, and place it on
 * the playlist. Returns the new channel's iid.
 */
export function addAutomationClip(
  project: FLPProject,
  opts: AddAutomationClipOptions,
): { project: FLPProject; iid: number } {
  const invalid = (msg: string) => new MutationError("INVALID_ARGS", msg);
  if ((project.metadata?.version?.major ?? 0) < 20) {
    throw invalid("automation clips are written for FL 20 and later projects only");
  }
  const binding = automationBinding(project, opts.target);
  if (!Array.isArray(opts.points) || opts.points.length === 0) throw invalid("points must be a non-empty list");
  for (const p of opts.points) {
    if (!Number.isInteger(p.ticks) || p.ticks < 0) throw invalid(`point ticks must be non-negative integers, got ${p.ticks}`);
    if (!Number.isFinite(p.value) || p.value < 0 || p.value > 1) throw invalid(`point value must be in [0, 1], got ${p.value}`);
    const t = p.tension ?? 0;
    if (!Number.isFinite(t) || t < -1 || t > 1) throw invalid(`point tension must be in [-1, 1], got ${t}`);
  }
  const ppq = project.header.ppq;
  const points = [...opts.points].sort((a, b) => a.ticks - b.ticks);
  const lastTick = points[points.length - 1]!.ticks;
  const length = opts.length_ticks ?? Math.max(lastTick, ppq);
  if (!Number.isInteger(length) || length < 1) throw invalid(`length_ticks must be a positive integer, got ${length}`);
  if (lastTick > length) throw invalid(`a point at ${lastTick} ticks lies past the clip length ${length}`);

  const created = createChannel(project, { kind: "automation", name: opts.name ?? "" });
  const iid = created.iid;
  const events: FLPEvent[] = [...created.project.events];

  // The new channel's scope runs to the next channel or the arrangements.
  const start = events.findIndex((e) => e.kind === "u16" && e.opcode === OP_NEW_CHANNEL && e.value === iid);
  let end = start + 1;
  while (
    end < events.length &&
    !(events[end]!.opcode === OP_NEW_CHANNEL && events[end]!.kind === "u16") &&
    !(events[end]!.opcode === OP_ARRANGEMENT_NEW && events[end]!.kind === "u16") &&
    events[end]!.opcode !== OP_INSERT_FLAGS &&
    events[end]!.opcode !== OP_INSERT_END
  ) {
    end++;
  }
  let prev = 0;
  const records = points.map((p) => {
    const r = { delta: (p.ticks - prev) / ppq, value: p.value, tension: p.tension ?? 0, curve: 0 };
    prev = p.ticks;
    return r;
  });
  // createChannel cloned a sampler; rebuild the scope from FL's automation
  // defaults, keeping the voice UIDs it allocated.
  const d4 = events.slice(start, end).find((e) => e.opcode === OP_PLUGIN_RUNTIME && e.kind === "blob");
  const d4View = d4?.kind === "blob" && d4.payload.byteLength >= 44 ? new DataView(d4.payload.buffer, d4.payload.byteOffset, d4.payload.byteLength) : null;
  const uids: [number, number] = d4View ? [d4View.getUint32(36, true), d4View.getUint32(40, true)] : [0, 0];
  events.splice(start + 1, end - start - 1, ...automationChannelScope(opts.name ?? "", uids, encodeAutomationRecords(records)));

  // The binding joins FL's 0xE3 block before the first channel.
  let at = -1;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.opcode === OP_REMOTE_CONTROLLER) at = i + 1;
    if (e.kind === "u16" && e.opcode === OP_NEW_CHANNEL) {
      if (at < 0) at = i;
      break;
    }
  }
  events.splice(at, 0, { kind: "blob", opcode: OP_REMOTE_CONTROLLER, payload: encodeRemoteController(iid, binding) });

  const withClip = addClip({ ...created.project, events }, opts.arrangement_id ?? 0, {
    kind: "channel",
    ref_id: iid,
    position_ticks: opts.position_ticks,
    length_ticks: length,
    track_index: opts.track_index,
  });
  return { project: withClip, iid };
}

/** Loose target form the `add_automation` kind takes. */
export type AutomationTargetSpec = {
  insert?: number;
  slot?: number;
  /** Send level from `insert` to this insert. */
  to?: number;
  channel?: number;
  param?: string;
  param_index?: number;
};

/** A ramp between two values; `*_db` only for insert volume. */
export type AutomationShape = {
  from?: number;
  to?: number;
  from_db?: number;
  to_db?: number;
  curve?: "linear" | "ease_in" | "ease_out" | "hold_then_ramp";
  /** hold_then_ramp: bars `from` holds before the ramp. */
  hold_bars?: number;
};

export type AutomationSpec = {
  target: AutomationTargetSpec;
  points?: readonly { ticks: number; value?: number; db?: number; tension?: number }[];
  shape?: AutomationShape;
  /** Bar the clip starts on, 0 = song start (or position_ticks). */
  start_bar?: number;
  bars?: number;
  position_ticks?: number;
  length_ticks?: number;
  /** Default: the track below the lowest one holding clips. */
  track_index?: number;
  name?: string;
  arrangement_id?: number;
};

/** FL 26 render: tension -0.5 starts slow and builds late, +0.5 rises early. */
const EASE_TENSION = 0.5;
/** Automation values span the target's full range; FL's fader tops out at 1.25. */
const FADER_MAX = 1.25;

function resolveTarget(spec: AutomationTargetSpec): AutomationTargetInput {
  const { insert, slot, to, channel, param, param_index } = spec;
  if (insert !== undefined && channel === undefined) {
    if (slot !== undefined) {
      if (param_index !== undefined) return { kind: "effect", insert, slot, param_index };
      if (param === "mix" || param === "enabled") return { kind: "effect_slot", insert, slot, param };
    } else if (to !== undefined) {
      return { kind: "send", insert, to };
    } else if (param === "volume" || param === "pan" || param === "stereo_separation") {
      return { kind: "insert", insert, param };
    }
  }
  if (channel !== undefined && insert === undefined) {
    if (param_index !== undefined) return { kind: "generator", channel, param_index };
    if (param !== undefined) return { kind: "channel", channel, param };
  }
  throw new MutationError(
    "INVALID_ARGS",
    "target must be one of {insert, param: volume|pan|stereo_separation}, {insert, to}, " +
      "{insert, slot, param: mix|enabled}, {insert, slot, param_index}, " +
      `{channel, param: ${Object.values(CHANNEL_PARAMS).join("|")}}, {channel, param_index}`,
  );
}

function defaultName(project: FLPProject, target: AutomationTargetInput): string {
  const insertName = (i: number) => project.inserts[i]?.name ?? (i === 0 ? "Master" : `Insert ${i}`);
  const slotName = (i: number, s: number) => {
    const slot = project.inserts[i]?.slots.find((x) => x.index === s);
    return (slot?.hasPlugin ? (slot.pluginName ?? slot.internalName) : undefined) ?? `Slot ${s}`;
  };
  const channelName = (iid: number) => project.channels.find((c) => c.iid === iid)?.name ?? `Channel ${iid}`;
  const word = (s: string) => s[0]!.toUpperCase() + s.slice(1).replaceAll("_", " ");
  switch (target.kind) {
    case "insert":
      return `${insertName(target.insert)} - ${word(target.param)}`;
    case "send":
      return `${insertName(target.insert)} - Send to ${insertName(target.to)}`;
    case "effect_slot":
      return `${slotName(target.insert, target.slot)} - ${insertName(target.insert)} - ${target.param === "mix" ? "Mix level" : "On/off"}`;
    case "effect":
      return `${slotName(target.insert, target.slot)} - ${insertName(target.insert)} - Param ${target.param_index}`;
    case "channel":
      return `${channelName(target.channel)} - Channel ${target.param.replaceAll("_", " ")}`;
    case "generator":
      return `${channelName(target.channel)} - Param ${target.param_index}`;
  }
}

function nextFreeTrack(project: FLPProject, arrangementId: number): number {
  // From the events, not `project.arrangements`: that is the parse-time view
  // and misses clips added since.
  const arr = project.arrangements.find((a) => a.id === arrangementId) ?? project.arrangements[0];
  if (arr === undefined) return 0;
  const size = clipRecordSizeForVersion(project.metadata);
  let current = -1;
  const used: number[] = [];
  for (const ev of project.events) {
    if (ev.kind === "u16" && ev.opcode === OP_ARRANGEMENT_NEW) current = ev.value;
    else if (ev.kind === "blob" && ev.opcode === OP_PLAYLIST && current === arrangementId) {
      for (const c of decodeClips(ev.payload, size)) used.push(trackIndexOf(arr, c, project.metadata));
    }
  }
  return used.length === 0 ? 0 : Math.max(...used) + 1;
}

/**
 * `add_automation`: resolve a loose target, turn a shape or points (values or
 * insert-volume dB) into points, place the clip by bars or ticks, and name it
 * the way FL names automation clips.
 */
export function addAutomation(
  project: FLPProject,
  spec: AutomationSpec,
): { project: FLPProject; iid: number; track_index: number; position_ticks: number; length_ticks: number; name: string } {
  const invalid = (msg: string) => new MutationError("INVALID_ARGS", msg);
  const target = resolveTarget(spec.target ?? {});
  const isVolume = target.kind === "insert" && target.param === "volume";
  const valueOf = (value: number | undefined, db: number | undefined, what: string): number => {
    if (db !== undefined) {
      if (!isVolume) throw invalid(`${what}: dB values are only for insert volume; use 0..1 values`);
      return Number((insertVolumeFromDb(db) / FADER_MAX).toFixed(6));
    }
    if (value === undefined) throw invalid(`${what}: give a value (0..1)${isVolume ? " or dB" : ""}`);
    return value;
  };
  const num = project.metadata?.timeSignatureNumerator ?? 4;
  const den = project.metadata?.timeSignatureDenominator ?? 4;
  const bar = (project.header.ppq * 4 * num) / den;
  const position = spec.position_ticks ?? Math.round((spec.start_bar ?? 0) * bar);
  const length = spec.length_ticks ?? (spec.bars !== undefined ? Math.round(spec.bars * bar) : undefined);

  let points: AutomationPointInput[];
  if (spec.points !== undefined) {
    points = spec.points.map((p, i) => ({ ticks: p.ticks, value: valueOf(p.value, p.db, `points[${i}]`), tension: p.tension }));
  } else if (spec.shape !== undefined) {
    if (length === undefined) throw invalid("a shape needs bars or length_ticks");
    const s = spec.shape;
    const from = valueOf(s.from, s.from_db, "shape.from");
    const to = valueOf(s.to, s.to_db, "shape.to");
    const curve = s.curve ?? "linear";
    if (curve === "hold_then_ramp") {
      const hold = Math.round((s.hold_bars ?? 0) * bar);
      if (hold < 0 || hold > length) throw invalid(`hold_bars must lie within the clip`);
      points = [
        { ticks: 0, value: from },
        { ticks: hold, value: from },
        { ticks: length, value: to },
      ];
    } else {
      const tension = curve === "ease_in" ? -EASE_TENSION : curve === "ease_out" ? EASE_TENSION : 0;
      if (curve !== "linear" && tension === 0) throw invalid(`unknown curve ${curve}`);
      points = [
        { ticks: 0, value: from },
        { ticks: length, value: to, tension },
      ];
    }
  } else {
    throw invalid("give points or a shape");
  }

  const arrangementId = spec.arrangement_id ?? 0;
  const track = spec.track_index ?? nextFreeTrack(project, arrangementId);
  const name = spec.name ?? defaultName(project, target);
  const r = addAutomationClip(project, {
    target,
    points,
    name,
    position_ticks: position,
    length_ticks: length,
    track_index: track,
    arrangement_id: arrangementId,
  });
  const ppqLen = length ?? Math.max(...points.map((p) => p.ticks), project.header.ppq);
  return { project: r.project, iid: r.iid, track_index: track, position_ticks: position, length_ticks: ppqLen, name };
}

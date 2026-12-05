/**
 * Channel kinds used by the TS parser.
 *
 * Opcode 0x15 (channel type) on the FLP event stream carries a uint8
 * whose value maps to a channel kind. Known values (verified against
 * Python's `flp-info` output on the 5 public fixtures):
 *
 *   0 → sampler
 *   2 → instrument (FL labels this "Native"; Python's flp-info renders
 *        it as "instrument" in human-readable output, and so do we for
 *        oracle parity)
 *   3 → layer
 *   4 → instrument
 *   5 → automation
 *
 * Unrecognized values (including the absence of a 0x15 event for a
 * channel) fall through to "unknown".
 */
export type ChannelKind = "sampler" | "instrument" | "layer" | "automation" | "unknown";

import type { PluginFormat } from "../parser/vst-wrapper.ts";

/**
 * Plugin hosted on a channel.
 *
 * `internalName` is always set — it's FL's identifier for the plugin's
 * wrapper class, sourced from opcode `0xC9`. For FL-native plugins it
 * equals the plugin's display name (e.g. `"Fruity Parametric EQ 2"`).
 * For VST/CLAP-hosted plugins it's `"Fruity Wrapper"` (FL's generic
 * external-plugin host class).
 *
 * `name`, `vendor` and `format` are populated ONLY when the plugin is
 * hosted in a wrapper (internalName === `"Fruity Wrapper"`) — decoded
 * from the `0xD5` plugin-state blob's id-length-value record stream.
 * See `parser/vst-wrapper.ts`.
 */
export type ChannelPlugin = {
  internalName: string;
  /** VST/CLAP display name (e.g. `"Serum"`). Set only for wrapped plugins. */
  name?: string;
  /** VST/CLAP vendor string (e.g. `"Xfer Records"`). Set only for wrapped plugins. */
  vendor?: string;
  /** Hosting format, from the wrapper's identity record. */
  format?: PluginFormat;
  /** CLAP plugin id (wrapper record 58). Only set when `format === "clap"`. */
  clapId?: string;
};

/**
 * 8-bit-per-channel RGBA color, stored as ints 0-255. FL serializes
 * colors as a uint32 LE in opcode `0x80` with bytes in `[R, G, B, A]`
 * order; this type preserves the raw integer bytes rather than
 * pre-normalizing to float, so consumers can choose their own
 * representation and the oracle stays byte-faithful.
 */
export type RGBA = {
  r: number;
  g: number;
  b: number;
  a: number;
};

export function unpackRGBA(value: number): RGBA {
  return {
    r: value & 0xff,
    g: (value >> 8) & 0xff,
    b: (value >> 16) & 0xff,
    a: (value >> 24) & 0xff,
  };
}

/**
 * Per-channel raw levels struct from opcode `0xDB` on FL 25
 * (pre-FL-25 saves emit Levels at `0xCB`; the 24-byte struct
 * lives at `0xDB` on FL 25, one blob per channel).
 *
 * All values are raw FL-internal integers — no normalization to
 * 0..1. Consumers that want "normalized" values should divide:
 *   volume / 12800   (Python flp-info's convention, so 10000 → 0.78125)
 *   pan    / 6400    (Python flp-info's convention, so 6400 → 1.0)
 * Other fields stored as-is; interpretation depends on per-field
 * convention we haven't catalogued yet.
 */
export type Levels = {
  /** Raw pan. Default 6400 on a fresh channel. */
  pan: number;
  /** Raw volume. Default 10000 on a fresh channel (= 0.78125 normalized). */
  volume: number;
  /** Raw pitch-shift, default 0. */
  pitch_shift: number;
  /** Filter envelope mod-X. */
  filter_mod_x: number;
  /** Filter envelope mod-Y. */
  filter_mod_y: number;
  /** Filter type enum value (FastLP/LP/BP/HP/BS/LPx2/SVFLP/SVFLPx2, 0..7). */
  filter_type: number;
};

/**
 * Human-readable names for the `filter_type` enum values stored in
 * `Levels.filter_type`. Matches FL's in-app terminology for each filter
 * topology. Values outside the 0..7 range fall through to `"unknown"`.
 */
export type FilterTypeName =
  | "FastLP"
  | "LP"
  | "BP"
  | "HP"
  | "BS"
  | "LPx2"
  | "SVFLP"
  | "SVFLPx2"
  | "unknown";

export function filterTypeName(raw: number): FilterTypeName {
  switch (raw) {
    case 0:
      return "FastLP";
    case 1:
      return "LP";
    case 2:
      return "BP";
    case 3:
      return "HP";
    case 4:
      return "BS";
    case 5:
      return "LPx2";
    case 6:
      return "SVFLP";
    case 7:
      return "SVFLPx2";
    default:
      return "unknown";
  }
}

export function decodeLevels(payload: Uint8Array): Levels | undefined {
  if (payload.byteLength < 24) return undefined;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    pan: view.getInt32(0, true),
    volume: view.getUint32(4, true),
    pitch_shift: view.getInt32(8, true),
    filter_mod_x: view.getUint32(12, true),
    filter_mod_y: view.getUint32(16, true),
    filter_type: view.getUint32(20, true),
  };
}

export type Channel = {
  /** Stable FL-assigned channel index from opcode 0x40. */
  iid: number;
  kind: ChannelKind;
  /**
   * Per-channel volume/pan/pitch-shift/filter struct decoded from the
   * 24-byte `0xDB` blob. Absent if FL didn't emit a Levels event on
   * this channel (shouldn't happen on modern FL 25 saves — every
   * channel carries a Levels blob even when values are defaults).
   */
  levels?: Levels;
  /**
   * Channel color from opcode `0x80`. FL assigns a default gray
   * (`{r: 65, g: 69, b: 72, a: 0}`) to fresh sampler channels;
   * users can override via the channel-rack color picker.
   */
  color?: RGBA;
  /**
   * User-visible channel name. Sourced from opcode `0xCB` (shared with
   * mixer-slot plugin names — the walker attributes it to the current
   * channel only while the current scope is a channel, not a slot).
   * On a freshly-saved base FL 25 sampler channel the default name is
   * `"Sampler"`.
   */
  name?: string;
  /**
   * Full sample-library path for sampler channels with a sample loaded.
   * Sourced from opcode `0xC4` (SamplePath), a UTF-16LE null-terminated
   * string in a DATA-range blob. Typical form includes FL's library
   * tokens, e.g. `%FLStudioFactoryData%/Data/Patches/Packs/Drums/…`.
   * Undefined for channels without a sample (non-sampler kinds, or
   * samplers before a file is dragged in).
   */
  sample_path?: string;
  /**
   * Plugin hosted on this channel. Set only for channels that actually
   * have a plugin loaded — sampler channels emit an empty `0xC9`, which
   * the walker treats as "no plugin" and leaves this field undefined.
   */
  plugin?: ChannelPlugin;
  /**
   * Whether the channel is audible. Sourced from opcode `0x00` (u8
   * bool). FL 25 emits this for every channel on save; typical
   * freshly-saved channels report `enabled: true`.
   */
  enabled?: boolean;
  /**
   * Sampler ping-pong loop flag. Opcode `0x14` (u8 bool). Default
   * false; opcode emitted on every channel regardless.
   */
  pingPongLoop?: boolean;
  /**
   * Whether the user has locked this channel against edits (FL's
   * padlock icon). Opcode `0x20` (u8 bool, FL 12.3+). Default false;
   * opcode emitted on every channel on FL 25.
   */
  locked?: boolean;
  /**
   * Whether the channel is zipped / minimized in the channel rack
   * (collapsed button strip). Opcode `0x0F` (u8 bool). FL only
   * emits this when the channel is zipped — if the event is absent
   * the channel is not zipped. We preserve the same semantics:
   * field is `undefined` (≡ `false`) when FL didn't emit the opcode.
   * Not surfaced in the Python `flp-info` JSON output, so this is a
   * TS-internal enrichment for future diff-engine use.
   */
  zipped?: boolean;
  /**
   * Mixer insert this channel routes its audio into. Opcode `0x16`
   * (int8). `flp-info` emits this as `target_insert`. Value `-1`
   * means "unrouted / default to master"; we preserve the raw int
   * (Python does too).
   */
  targetInsert?: number;
  /**
   * Automation keyframes for automation-kind channels. Sourced from
   * opcode `0xEA`. Each point has `{position, value, tension}`.
   * Empty on non-automation channels (and on fresh automation
   * channels with no points written).
   */
  automationPoints?: AutomationPoint[];
  /**
   * For automation-kind channels: what does this automation control?
   * Decoded from opcode `0xE3` (RemoteController, DATA+19, see
   * `docs/fl-format/fl25-event-format.md`).
   *
   * - `kind: "channel"` → controls a parameter on `targetChannelIid`
   *   directly. The most common case (and the one we render as a
   *   nested track in playlist reorganize).
   * - `kind: "mixer_slot"` → controls a parameter on a plugin in a
   *   mixer-insert slot. Destination encoding RE'd 2026-05-09:
   *     bit  13 (0x2000) → mixer-slot marker (1 = this kind)
   *     bits 6..12       → mixer insert index (0..127)
   *     bits 0..5        → slot index (0..63)
   *   Surfaced as `targetInsertIndex` + `targetSlotIndex`.
   * - `kind: "unknown"` → 0xE3 was present but the destination
   *   doesn't match any known channel iid and doesn't fit the
   *   mixer-slot-encoding heuristic.
   *
   * Absent for non-automation channels (and for automations on FLPs
   * that don't emit a `0xE3` — i.e. unlinked automations).
   */
  automationTarget?: AutomationTarget;
};

export type AutomationTarget = {
  kind: "channel" | "mixer_slot" | "unknown";
  /** Set only when `kind === "channel"` and the destination matches a real `Channel.iid`. */
  targetChannelIid?: number;
  /** Set only when `kind === "mixer_slot"` — the mixer insert index decoded from bits 6..12 of the destination. */
  targetInsertIndex?: number;
  /** Set only when `kind === "mixer_slot"` — the slot index within the insert decoded from bits 0..5 of the destination. */
  targetSlotIndex?: number;
  /** Parameter id within the target plugin/object. Bytes 8-9 of the 0xE3 payload, lower 15 bits. */
  paramId: number;
  /** True when the target parameter belongs to a VST plugin (high bit of bytes 8-9). */
  isVstParam: boolean;
  /** Raw destination uint16 (bytes 10-11). Useful for forensic logging when `kind` falls back to mixer_slot/unknown. */
  rawDestination: number;
};

/**
 * One keyframe on an automation channel's curve. Matches Python
 * `flp-info`'s `AutomationPoint` shape — `position` in PPQ ticks
 * (rounded to an int), `value` in 0..1, `tension` in -1..1.
 */
export type AutomationPoint = {
  /** Beats from the clip start, rounded to an integer (Python reference parity). */
  position: number;
  value: number;
  tension: number;
  /** Exact beats from the clip start (FL stores f64 beat deltas). */
  beats?: number;
};

/**
 * Python's round-half-to-even (banker's rounding). JavaScript's
 * `Math.round` rounds half up (0.5 → 1) but Python's built-in
 * `round()` uses banker's (0.5 → 0, 1.5 → 2). Automation-point
 * positions go through `round(float(position))` in the reference
 * Python output; match that rounding so a 0.5 doesn't drift to 1
 * on the TS side.
 */
function pythonRound(x: number): number {
  const floor = Math.floor(x);
  const frac = x - floor;
  if (frac < 0.5) return floor;
  if (frac > 0.5) return floor + 1;
  // Exactly 0.5: round to even.
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * Decode a `0xEA` channel-automation payload into keyframes.
 * Payload layout:
 *
 *   offset 0  : 4 bytes reserved (always 1)
 *   offset 4  : int32 lfo.amount
 *   offset 8  : 1 byte reserved
 *   offset 9  : 2 bytes reserved
 *   offset 11 : 2 bytes reserved
 *   offset 13 : 4 bytes reserved
 *   offset 17 : uint32 point_count
 *   offset 21 : point_count × 24-byte records
 *
 * Each 24-byte record:
 *   offset 0  : float64 _offset (change in X since previous point)
 *   offset 8  : float64 value (0..1)
 *   offset 16 : float32 tension (-1..1)
 *   offset 20 : 4 bytes reserved (linked to tension)
 *
 * Point 0's position = its _offset. Point N's position = sum of
 * _offsets up to and including N. Python rounds to int to kill
 * IEEE noise from consecutive float64 additions (`128.000000381...`).
 */
export function decodeAutomationPoints(payload: Uint8Array): AutomationPoint[] {
  if (payload.byteLength < 21) return [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint32(17, true);
  const recStart = 21;
  const recSize = 24;
  if (payload.byteLength < recStart + count * recSize) return [];
  const out: AutomationPoint[] = new Array(count);
  let position = 0;
  for (let i = 0; i < count; i++) {
    const p = recStart + i * recSize;
    const offset = view.getFloat64(p, true);
    position += offset;
    const value = view.getFloat64(p + 8, true);
    const tension = view.getFloat32(p + 16, true);
    out[i] = { position: pythonRound(position), value, tension, beats: Math.round(position * 1e6) / 1e6 };
  }
  return out;
}

/**
 * Extract the filename component of a sample_path — the last
 * path segment after the final '/' or '\'. Mirrors what Python's
 * `flp-info` prints under "Samples:".
 */
export function sampleFilename(path: string): string {
  const lastFwd = path.lastIndexOf("/");
  const lastBack = path.lastIndexOf("\\");
  const i = Math.max(lastFwd, lastBack);
  return i < 0 ? path : path.slice(i + 1);
}

/**
 * Comma-separated filenames of channels with a sample, in declaration
 * order. Returns "(none)" when no channel carries one — matching the
 * convention in Python's `flp-info` output.
 */
export function formatSampleSummary(channels: readonly Channel[]): string {
  const names = channels
    .filter((c) => c.sample_path !== undefined)
    .map((c) => sampleFilename(c.sample_path!));
  return names.length === 0 ? "(none)" : names.join(", ");
}

export function classifyChannelKind(raw: number): ChannelKind {
  switch (raw) {
    case 0:
      return "sampler";
    case 2:
    case 4:
      return "instrument";
    case 3:
      return "layer";
    case 5:
      return "automation";
    default:
      return "unknown";
  }
}

/**
 * Counts of channels grouped by kind, in the order Python's `flp-info`
 * renders them ("2 samplers, 1 instrument") — see `formatChannelSummary`.
 */
export type ChannelCountsByKind = Record<ChannelKind, number>;

export function countChannelsByKind(channels: readonly Channel[]): ChannelCountsByKind {
  const counts: ChannelCountsByKind = {
    sampler: 0,
    instrument: 0,
    layer: 0,
    automation: 0,
    unknown: 0,
  };
  for (const ch of channels) counts[ch.kind]++;
  return counts;
}

/**
 * Human-readable summary matching Python's `flp-info` convention:
 *   "1 sampler"
 *   "2 samplers"
 *   "1 instrument, 1 sampler"   (alphabetical by kind name)
 */
export function formatChannelSummary(counts: ChannelCountsByKind): string {
  const parts: string[] = [];
  const order: ChannelKind[] = ["automation", "instrument", "layer", "sampler", "unknown"];
  for (const k of order) {
    const n = counts[k];
    if (n === 0) continue;
    parts.push(`${n} ${pluralize(k, n)}`);
  }
  return parts.join(", ") || "0 channels";
}

function pluralize(kind: ChannelKind, n: number): string {
  if (n === 1) return kind;
  if (kind === "unknown") return "unknown";
  return `${kind}s`;
}

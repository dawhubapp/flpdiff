import { type FLPEvent, flpEvent } from "./event.ts";
import { FLPParseError } from "./errors.ts";
import { decodeUtf16LeBytes, decodeUtf8Bytes } from "./primitives.ts";
import { decodeVSTWrapper } from "./vst-wrapper.ts";
import { type Channel, classifyChannelKind, unpackRGBA, decodeLevels, decodeAutomationPoints } from "../model/channel.ts";
// unpackRGBA is re-used for pattern color (0x96) — same byte packing as 0x80.
import {
  type MixerInsert,
  type MixerSlot,
  type MixerParamRecord,
  decodeInsertFlags,
  decodeInsertRouting,
  decodeMixerParams,
  channelDataInsert,
  mixerRecordLayout,
  recordInsert,
  routeRecord,
  recordSlot,
} from "../model/mixer-insert.ts";
import { type Pattern, decodeNotes, decodeControllers } from "../model/pattern.ts";
import { type Arrangement, type Track, type TimeMarker, clipRecordSizeForVersion, decodeClips, decodeTimeMarkerPosition, decodeTrackData } from "../model/arrangement.ts";
import { type ProjectMetadata, decodeTimestamp } from "../model/metadata.ts";

/**
 * Opcode constants for the entity-boundary events. Each is a format
 * fact cross-referenced against `docs/fl-format/fl25-event-format.md`
 * and the clean-room spec at `docs/fl-format/flp-format-spec.md`.
 */
const OP_NEW_CHANNEL = 0x40;
const OP_CHANNEL_TYPE = 0x15;
/** Channel "is enabled" flag (u8 bool). Emitted per channel. */
const OP_CHANNEL_ENABLED = 0x00;
/** Channel ping-pong loop flag (u8 bool). */
const OP_CHANNEL_PING_PONG = 0x14;
/** Channel "is locked" flag (u8 bool, FL 12.3+). */
const OP_CHANNEL_LOCKED = 0x20;
/**
 * Channel "zipped" flag (u8 bool). FL only writes this when the
 * channel is collapsed/minimized in the rack; absence ≡
 * `zipped: false`.
 */
const OP_CHANNEL_ZIPPED = 0x0f;
/**
 * Channel "routed to" — int8 (signed). Mixer insert index this
 * channel feeds into; `-1` means unrouted / default.
 */
const OP_CHANNEL_ROUTED_TO = 0x16;
/** FL 25+ channel → mixer insert (u16). FL 26 routes by this, not 0x16. */
const OP_CHANNEL_INSERT = 0x68;
/**
 * Channel automation keyframe stream. Decoded by
 * `decodeAutomationPoints` for automation-kind channels.
 */
const OP_CHANNEL_AUTOMATION = 0xea;
/**
 * RemoteController link, DATA+19 = 0xE3. Carries the
 * automation-channel → target-parameter binding. See
 * `docs/fl-format/fl25-event-format.md` for the 20-byte layout.
 * Used to nest automation tracks under the channel they automate
 * during playlist reorganize.
 */
const OP_REMOTE_CONTROLLER = 0xe3;
const OP_CHANNEL_SAMPLE_PATH = 0xc4;
/** Plugin internal-class name (UTF-16LE). On a bare sampler channel
 *  FL emits this as an empty string. */
const OP_PLUGIN_INTERNAL_NAME = 0xc9;
/**
 * Plugin color (uint32 LE). FL packs RGBA bytes in order [R, G, B, A]
 * — reading as uint32 LE gives `value & 0xFF = R`,
 * `(value >> 8) & 0xFF = G`, etc. Shared between channels and mixer
 * slots; scope gating (before first 0x62) keeps channel attribution
 * clean.
 */
const OP_PLUGIN_COLOR = 0x80;
/**
 * Channel levels struct. 24-byte blob with 6 × int32 fields: pan,
 * volume, pitch_shift, filter_mod_x, filter_mod_y, filter_type.
 */
const OP_CHANNEL_LEVELS = 0xdb;
/**
 * Plugin state blob. For VST-wrapped plugins
 * (`internalName === "Fruity Wrapper"`) the payload is the FL
 * VST-wrapper's id-length-value record stream containing the VST's
 * display name, vendor, path, etc. — decoded via `decodeVSTWrapper`.
 * For native plugins it's plugin-specific state (opaque to us for now).
 */
const OP_PLUGIN_STATE = 0xd5;
/** Shared name opcode. In a channel scope it's the channel name; in a
 *  mixer-slot scope it's the plugin name. Scope tracked via OP_NEW_SLOT. */
const OP_NAME = 0xcb;
/**
 * Legacy channel-name fallback (UTF-16LE). FL 9-era files emit 0xC0
 * for channel names where FL 25 files emit 0xCB; when both are
 * present, 0xCB wins (matches the reference parser's first-wins
 * priority over identifier order).
 */
const OP_CHANNEL_NAME = 0xc0;
/** Mixer-effect-slot boundary. Each new slot flips the walker's
 *  current-scope to "slot", ending channel attribution for subsequent
 *  0xCB events. */
const OP_NEW_SLOT = 0x62;
/** Mixer insert boundary (uint32 LE). Each 0x93 closes the current
 *  insert; the total count matches FL's "active inserts" number
 *  (18 on a freshly-saved base project). The event's VALUE is the
 *  insert's output-routing target (int32; -1 = default). */
const OP_INSERT_END = 0x93;
/** Per-insert name (UTF-16LE null-terminated). */
const OP_INSERT_NAME = 0xcc;
/** Insert color (uint32 LE RGBA-packed). */
const OP_INSERT_COLOR = 0x95;
/** Insert icon id (int16 LE). */
const OP_INSERT_ICON = 0x5f;
/** Insert audio input source (int32 LE, -1 sentinel). */
const OP_INSERT_INPUT = 0x9a;
/**
 * Insert flags bitmask blob. FL 25 relocated this opcode from the
 * pre-FL-25 `0xDC` to `0xEC`, matching the same +16 offset seen
 * with track data and pattern notes. 12-byte payload:
 * 4 reserved + uint32 flags + 4 reserved.
 */
const OP_INSERT_FLAGS = 0xec;
/**
 * Project-level bool-byte stream before the first insert (meaning
 * unknown; not routing). Collected by `collectInsertRouting` for
 * byte-exact round trips.
 */
const OP_INSERT_ROUTING = 0xe7;
/**
 * Per-insert route array: one byte per mixer position, trimmed after the
 * highest destination (FL writes 1 byte for "master only"); non-zero ⇔
 * this insert sends to that insert (0 = master). Sits near
 * the end of the insert block, before `0x93`. PyFLP's `0xDB` moved here
 * with FL's DATA+16 relocation.
 */
const OP_INSERT_ROUTES = 0xeb;
/** Plugin runtime blob; u32 insert + u32 slot FL places the plugin at. */
const OP_PLUGIN_RUNTIME = 0xd4;
/**
 * Project-level MixerParams blob. Carries all per-insert /
 * per-slot "MixerParams" records in a single payload. Record
 * layout decoded by `decodeMixerParams` — each record's
 * `channel_data` field packs `(insertIdx << 6) | slotIdx`.
 * The walker collects all records and applies them post-walk.
 */
const OP_MIXER_PARAMS = 0xe1;
/** MixerParams record IDs we surface in the project model. */
const MP_SLOT_ENABLED = 0;
const MP_SLOT_MIX = 1;
const MP_INSERT_VOLUME = 192;
const MP_INSERT_PAN = 193;
const MP_INSERT_STEREO_SEP = 194;
/** Int32 value indicating "no explicit routing" — stored as 0xFFFFFFFF (-1 signed). */
const ROUTING_UNSET = 0xffffffff;
/**
 * Pattern identity marker (uint16 LE). FL emits this event twice
 * per pattern (once for note/controller events, once for the rest);
 * the walker dedupes by pattern id.
 */
const OP_PATTERN_NEW = 0x41;
/** Per-pattern name (UTF-16LE null-terminated). */
const OP_PATTERN_NAME = 0xc1;
/**
 * Per-pattern note list. FL 25 emits notes at `0xE0`; pre-FL-25
 * saves emit them at `0xD0` (one of several FL 25 +16 relocations
 * also seen with track data). Payload is a dense array of 24-byte
 * note records; see `decodeNotes`.
 */
const OP_PATTERN_NOTES = 0xe0;
/**
 * Per-pattern controller-event blob. (This TS constant used to be
 * 0xCF — the project artists opcode — which is unrelated; the parity
 * harness on the local corpus caught the mistake. Controllers never
 * fired on real files with thousands of per-pattern controller
 * records.)
 */
const OP_PATTERN_CONTROLLERS = 0xdf;
/** Pattern color (uint32 LE, RGBA byte-packed per unpackRGBA). */
const OP_PATTERN_COLOR = 0x96;
/** Pattern length (uint32 LE, length in PPQ ticks). Zero = default. */
const OP_PATTERN_LENGTH = 0xa4;
/** Pattern looped flag (u8 bool). Only emitted when looped=true. */
const OP_PATTERN_LOOPED = 0x1a;
/**
 * Arrangement identity marker (uint16 LE id). FL 25 base projects
 * have exactly one, id=0, default name "Arrangement".
 */
const OP_ARRANGEMENT_NEW = 0x63;
/** Arrangement name (UTF-16LE null-terminated). */
const OP_ARRANGEMENT_NAME = 0xf1;
/**
 * Per-track data blob (FL 25's location for the 70-byte per-track
 * descriptor). FL 25 emits 500 track slots by default even when
 * most are empty; counting these gives the project's track count.
 */
const OP_TRACK_DATA = 0xee;
/** Track name (UTF-16LE on FL 25; blank / not emitted by default). */
const OP_TRACK_NAME = 0xef;
/**
 * Arrangement playlist clips — array of 32-byte (pre-FL-21) or
 * 60-byte (FL 21+) clip records. FL simply omits the event when the
 * arrangement has no clips, so the absence of `0xE9` is a valid
 * "empty playlist" encoding rather than a parse failure.
 *
 * Note: the TS parser historically used 0xD9 here, which was wrong;
 * the parity harness (tools/parity/) caught the drift on the first
 * real corpus run.
 */
const OP_PLAYLIST = 0xe9;
/** Time-marker position (uint32 with high bit 0x08000000 flagging signature markers). */
const OP_TIMEMARKER_POSITION = 0x94;
/** Time-marker numerator (u8). Only meaningful for signature markers. */
const OP_TIMEMARKER_NUMERATOR = 0x21;
/** Time-marker denominator (u8). Only meaningful for signature markers. */
const OP_TIMEMARKER_DENOMINATOR = 0x22;
/** Time-marker name (UTF-16LE null-terminated). */
const OP_TIMEMARKER_NAME = 0xcd;

/**
 * Project-level metadata opcodes. These fire in the envelope section
 * before channels/patterns/mixer. We pick up the ones
 * `flp-info --format=json` exposes.
 */
const OP_PROJECT_LOOP_ACTIVE = 0x09; // loop-active flag (u8 bool)
const OP_PROJECT_SHOW_INFO = 0x0a; // show-info flag (u8 bool)
/**
 * Legacy master-volume opcode (u8). Not emitted by FL 25; retained
 * as a decode point for any older file that still carries it.
 */
const OP_PROJECT_VOLUME = 0x0c;
/**
 * Time signature numerator / denominator (u8 each). FL writes the
 * time signature as two independent u8 events in the project header
 * (not inside any arrangement subtree), so they're walkable from
 * the flat event stream.
 */
const OP_PROJECT_TIME_SIG_NUM = 0x11;
const OP_PROJECT_TIME_SIG_DENOM = 0x12;
/** Pan law (u8): 0 = Circular (default), 2 = Triangular. */
const OP_PROJECT_PAN_LAW = 0x17;
const OP_PROJECT_PITCH = 0x50; // main pitch (i16 signed)
const OP_PROJECT_TITLE = 0xc2; // UTF-16LE null-terminated
const OP_PROJECT_COMMENTS = 0xc3; // UTF-16LE (plaintext, pre-FL-1.2.10)
const OP_PROJECT_URL = 0xc5; // UTF-16LE
const OP_PROJECT_RTF_COMMENTS = 0xc6; // UTF-16LE (RTF, FL 1.2.10+)
const OP_PROJECT_FL_VERSION = 0xc7; // ASCII "A.B.C" or "A.B.C.D"
const OP_PROJECT_DATA_PATH = 0xca; // UTF-16LE
const OP_PROJECT_GENRE = 0xce; // UTF-16LE
const OP_PROJECT_ARTISTS = 0xcf; // UTF-16LE
const OP_PROJECT_FL_BUILD = 0x9f; // uint32 LE
const OP_PROJECT_TIMESTAMP = 0xed; // 16-byte timestamp (2× float64 LE)

function parseFlVersionAscii(value: string): ProjectMetadata["version"] | undefined {
  // Format is either "A.B.C" (build=null default) or "A.B.C.D".
  // Normalize missing build → null; the 0x9F FL-build fallback can
  // still upgrade it when present.
  const parts = value.split(".").map((p) => Number(p));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return {
    major: parts[0]!,
    minor: parts[1]!,
    patch: parts[2]!,
    build: parts.length >= 4 ? parts[3]! : null,
  };
}

/**
 * Two-pass scan over the event stream to pull out project metadata.
 * First pass determines the FL version from `0xC7` (ASCII) so we know
 * which encoding to apply to the other text events — pre-FL-11.5
 * files use ASCII, later files use UTF-16LE. Second pass reads every
 * other project-level event with the right codec.
 */
/**
 * Collect every `0xE7` insert-routing payload in stream order and
 * concatenate into a single `boolean[]`.
 *
 * FL typically emits one 0xE7 event for the mixer, but some files
 * split the routing stream across several events (observed:
 * three back-to-back at 12, 22, and 18 bytes on one fixture).
 * Semantically they form one bit-stream paired with the project's
 * MixerParams RouteVolStart records. Concatenating in stream order
 * preserves the pairing for any downstream consumer.
 */
export function collectInsertRouting(events: readonly FLPEvent[]): boolean[] {
  const parts: boolean[][] = [];
  for (const ev of events) {
    if (ev.opcode === OP_INSERT_ROUTING && ev.kind === "blob") {
      parts.push(decodeInsertRouting(ev.payload));
    }
  }
  if (parts.length === 0) return [];
  if (parts.length === 1) return parts[0]!;
  const out: boolean[] = [];
  for (const p of parts) for (const b of p) out.push(b);
  return out;
}

export function buildMetadata(events: readonly FLPEvent[]): ProjectMetadata {
  const out: ProjectMetadata = {};
  let flBuild: number | undefined;

  // Pass 1: FL version (always ASCII at 0xC7 regardless of era).
  for (const ev of events) {
    if (ev.opcode === OP_PROJECT_FL_VERSION && ev.kind === "blob") {
      const s = decodeUtf8Bytes(ev.payload);
      const v = parseFlVersionAscii(s);
      if (v !== undefined) {
        out.version = v;
        break;
      }
    }
  }

  const legacy = isLegacyText(out);
  const decodeText = (payload: Uint8Array): string => decodeTextEvent(payload, legacy);

  // Pass 2: everything else.
  for (const ev of events) {
    if (ev.opcode === OP_PROJECT_TITLE && ev.kind === "blob" && out.title === undefined) {
      const s = decodeText(ev.payload);
      if (s.length > 0) out.title = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_ARTISTS && ev.kind === "blob" && out.artists === undefined) {
      const s = decodeText(ev.payload);
      if (s.length > 0) out.artists = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_GENRE && ev.kind === "blob" && out.genre === undefined) {
      const s = decodeText(ev.payload);
      if (s.length > 0) out.genre = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_URL && ev.kind === "blob" && out.url === undefined) {
      const s = decodeText(ev.payload);
      if (s.length > 0) out.url = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_DATA_PATH && ev.kind === "blob" && out.dataPath === undefined) {
      const s = decodeText(ev.payload);
      if (s.length > 0) out.dataPath = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_COMMENTS && ev.kind === "blob" && out.comments === undefined) {
      const s = decodeText(ev.payload);
      if (s.length > 0) out.comments = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_RTF_COMMENTS && ev.kind === "blob" && out.comments === undefined) {
      // Prefer plaintext `0xC3` if both are present (first-wins order).
      const s = decodeText(ev.payload);
      if (s.length > 0) out.comments = s;
      continue;
    }
    if (ev.opcode === OP_PROJECT_FL_BUILD && ev.kind === "u32") {
      flBuild = ev.value;
      continue;
    }
    if (ev.opcode === OP_PROJECT_LOOP_ACTIVE && ev.kind === "u8" && out.looped === undefined) {
      out.looped = ev.value !== 0;
      continue;
    }
    if (ev.opcode === OP_PROJECT_SHOW_INFO && ev.kind === "u8" && out.showInfo === undefined) {
      out.showInfo = ev.value !== 0;
      continue;
    }
    if (ev.opcode === OP_PROJECT_PITCH && ev.kind === "u16" && out.mainPitch === undefined) {
      // WORD+16 is stored as uint16 by the walker; interpret as signed int16.
      out.mainPitch = ev.value > 0x7fff ? ev.value - 0x10000 : ev.value;
      continue;
    }
    if (ev.opcode === OP_PROJECT_VOLUME && ev.kind === "u8" && out.mainVolume === undefined) {
      out.mainVolume = ev.value;
      continue;
    }
    if (ev.opcode === OP_PROJECT_PAN_LAW && ev.kind === "u8" && out.panLaw === undefined) {
      out.panLaw = ev.value;
      continue;
    }
    if (ev.opcode === OP_PROJECT_TIME_SIG_NUM && ev.kind === "u8" && out.timeSignatureNumerator === undefined) {
      out.timeSignatureNumerator = ev.value;
      continue;
    }
    if (ev.opcode === OP_PROJECT_TIME_SIG_DENOM && ev.kind === "u8" && out.timeSignatureDenominator === undefined) {
      out.timeSignatureDenominator = ev.value;
      continue;
    }
    if (ev.opcode === OP_PROJECT_TIMESTAMP && ev.kind === "blob" && out.createdOn === undefined) {
      const ts = decodeTimestamp(ev.payload);
      if (ts !== undefined) {
        out.createdOn = ts.createdOn;
        out.timeSpent = ts.timeSpent;
      }
      continue;
    }
  }
  // If the 0xC7 FL-version string lacked a 4th (build) component,
  // fall back to the 0x9F FL-build uint32 when present.
  if (out.version !== undefined && out.version.build === null && flBuild !== undefined) {
    out.version = { ...out.version, build: flBuild };
  }
  return out;
}

/**
 * Walks the event stream and accumulates channels.
 *
 * Channel-boundary rule: opcode 0x40 (WORD, uint16 LE value) announces a
 * new channel with the carried iid. Subsequent events up to the next
 * channel-affecting event belong to that channel. Opcode 0x15 (BYTE)
 * carries the channel-type enum for the *currently active* channel.
 *
 * Everything else in the event stream is ignored at this step — pattern,
 * mixer, and arrangement extraction are separate walkers (Phase 3.3.x).
 */
/**
 * Text-event encoding predicate. Text events (TEXT range 0xC0–0xCF)
 * are ASCII on FL <11.5 and UTF-16LE on FL 11.5+. When the channel
 * walker sees a text-range event (0xC0 channel name, primarily), it
 * needs to know which encoding to use. `legacyText` is true for
 * pre-FL-11.5.
 */
export function isLegacyText(meta: ProjectMetadata | undefined): boolean {
  const v = meta?.version;
  if (!v) return false;
  return v.major < 11 || (v.major === 11 && v.minor < 5);
}

function decodeTextEvent(payload: Uint8Array, legacy: boolean): string {
  if (legacy) return decodeUtf8Bytes(payload);
  return decodeUtf16LeBytes(payload);
}

export function buildChannels(
  events: readonly FLPEvent[],
  metadata?: ProjectMetadata,
): Channel[] {
  const legacy = isLegacyText(metadata);
  const channels: Channel[] = [];
  let current: Channel | undefined;
  /**
   * Walker scope. Starts as "outside" (neither channel nor slot). Flips
   * to "channel" on every 0x40 and to "slot" on every 0x62. Only
   * channel-scoped events are attributed to `current`.
   */
  let scope: "outside" | "channel" | "slot" = "outside";
  /**
   * Tracks, per channel iid, whether a channel-level `0xC9`
   * plugin-internal-name event fired — regardless of its payload
   * value. The sampler-reclassification rule below requires the
   * event to be PRESENT (even if empty); pre-FL-12 layouts often
   * skip `0xC9` on certain channel types and TS was happily
   * flipping those to sampler when the reference left them as
   * instrument.
   */
  const sawPluginEvent = new Set<number>();
  /** True once the current channel carried 0x68, which then wins over a stale 0x16. */
  let sawChannelInsert = false;

  for (const ev of events) {
    if (ev.opcode === OP_NEW_CHANNEL && ev.kind === "u16") {
      current = { iid: ev.value, kind: "unknown" };
      channels.push(current);
      scope = "channel";
      sawChannelInsert = false;
      continue;
    }
    if (ev.opcode === OP_NEW_SLOT) {
      scope = "slot";
      continue;
    }
    // Mixer-section structural opcodes close channel scope. 0x93
    // (insert close) and 0xEC (insert flags) are reliable exit
    // markers on both FL 9 and FL 25 layouts. 0xCC (insert name)
    // is NOT used as an exit marker — on FL 9 it fires for every
    // insert but the last channel's 0xCB (plugin name) can still
    // appear INTERLEAVED with mixer events, and the reference
    // parser's coarser channel-divide includes those 0xCB events
    // as the channel's name source. Keeping channel scope open
    // through 0xCC matches that.
    if (ev.opcode === OP_INSERT_END || ev.opcode === OP_INSERT_FLAGS) {
      scope = "outside";
      continue;
    }
    if (scope !== "channel" || !current) continue;

    if (ev.opcode === OP_CHANNEL_TYPE && ev.kind === "u8") {
      current.kind = classifyChannelKind(ev.value);
      continue;
    }
    if (ev.opcode === OP_CHANNEL_ENABLED && ev.kind === "u8" && current.enabled === undefined) {
      current.enabled = ev.value !== 0;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_PING_PONG && ev.kind === "u8" && current.pingPongLoop === undefined) {
      current.pingPongLoop = ev.value !== 0;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_LOCKED && ev.kind === "u8" && current.locked === undefined) {
      current.locked = ev.value !== 0;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_ZIPPED && ev.kind === "u8" && current.zipped === undefined) {
      current.zipped = ev.value !== 0;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_INSERT && ev.kind === "u16") {
      current.targetInsert = ev.value === 0xffff ? -1 : ev.value;
      sawChannelInsert = true;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_ROUTED_TO && ev.kind === "u8" && !sawChannelInsert && current.targetInsert === undefined) {
      // The event is BYTE-range u8; treat as signed int8. 0xFF → -1 (unrouted).
      current.targetInsert = ev.value > 127 ? ev.value - 256 : ev.value;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_AUTOMATION && ev.kind === "blob" && current.automationPoints === undefined) {
      current.automationPoints = decodeAutomationPoints(ev.payload);
      continue;
    }
    if (ev.opcode === OP_PLUGIN_COLOR && ev.kind === "u32" && current.color === undefined) {
      current.color = unpackRGBA(ev.value);
      continue;
    }
    if (ev.opcode === OP_CHANNEL_LEVELS && ev.kind === "blob" && current.levels === undefined) {
      const levels = decodeLevels(ev.payload);
      if (levels !== undefined) current.levels = levels;
      continue;
    }
    if (ev.opcode === OP_CHANNEL_SAMPLE_PATH && ev.kind === "blob") {
      current.sample_path = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (ev.opcode === OP_PLUGIN_INTERNAL_NAME && ev.kind === "blob" && current.plugin === undefined) {
      sawPluginEvent.add(current.iid);
      const internalName = decodeTextEvent(ev.payload, legacy);
      // Sampler channels emit an empty 0xC9 as a placeholder; treat
      // that as "no plugin" so the field stays undefined.
      if (internalName.length > 0) current.plugin = { internalName };
      continue;
    }
    if (
      ev.opcode === OP_PLUGIN_STATE &&
      ev.kind === "blob" &&
      current.plugin !== undefined &&
      current.plugin.internalName === "Fruity Wrapper" &&
      current.plugin.name === undefined
    ) {
      const info = decodeVSTWrapper(ev.payload);
      if (info.name !== undefined) current.plugin.name = info.name;
      if (info.vendor !== undefined) current.plugin.vendor = info.vendor;
      if (info.format !== undefined) current.plugin.format = info.format;
      if (info.clapId !== undefined) current.plugin.clapId = info.clapId;
      continue;
    }
    if (ev.opcode === OP_NAME && ev.kind === "blob") {
      // 0xCB is the preferred source for channel name. The reference
      // parser walks plugin/channel name ids in declaration order
      // and picks the first id present — so 0xCB wins over 0xC0
      // even if 0xC0 fires first in the stream. Overwrite any
      // earlier 0xC0 name.
      current.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (
      ev.opcode === OP_CHANNEL_NAME &&
      ev.kind === "blob" &&
      current.name === undefined
    ) {
      // Fallback only — 0xCB takes priority. FL 9 legacy files often
      // emit 0xC0 for sample-derived channel names; when no 0xCB
      // fires we use this. When BOTH fire, the 0xCB handler above
      // clobbers whatever 0xC0 set here first.
      current.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    // scope hygiene: `current` loses channel-scope events once we cross
    // into a slot pack, but that's intentional — slot content is handled
    // by buildMixerInserts.
  }

  // FL writes `channel-type enum == Instrument (4)` as a placeholder for
  // "audio clip slot before a sample is loaded" as well as for real
  // VST instrument channels. When the channel also has a sample
  // path AND a channel-level `0xC9` plugin-internal-name event
  // (even if empty-valued), reclassify as Sampler — that matches
  // the reference parser's behaviour. The `sawPluginEvent` check
  // matters on pre-FL-12 files where some instrument channels don't
  // emit `0xC9` at all — without it TS would flip them wrongly.
  for (const ch of channels) {
    if (
      ch.kind === "instrument" &&
      ch.sample_path !== undefined &&
      sawPluginEvent.has(ch.iid) &&
      ch.plugin === undefined
    ) {
      ch.kind = "sampler";
    }
  }

  // Channel-name post-walk override. The reference parser walks
  // name ids in declaration order and returns `first(id)` from the
  // channel's FULL event subtree (from its `0x40` to the next `0x40`
  // or end-of-events) — id priority trumps event order. On FL 9 the
  // mixer section's `0xCB` events can fire AFTER `0x93` / `0xEC`
  // within the last channel's subtree, and the reference picks them
  // as the channel name. Our main-walker scope closes before those
  // events reach it, so we need a second pass: for each channel,
  // find the first `0xCB` between its `0x40` and the next `0x40`
  // — if found, override whatever `0xC0` set.
  const channelBoundaries: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (events[i]!.opcode === OP_NEW_CHANNEL && events[i]!.kind === "u16") {
      channelBoundaries.push(i);
    }
  }
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c]!;
    const start = channelBoundaries[c]! + 1;
    const end = c + 1 < channelBoundaries.length ? channelBoundaries[c + 1]! : events.length;
    for (let i = start; i < end; i++) {
      const ev = events[i]!;
      if (ev.opcode === OP_NAME && ev.kind === "blob") {
        ch.name = decodeTextEvent(ev.payload, legacy);
        break;
      }
    }
  }

  // Second pass: 0xE3 RemoteController events live at project scope
  // (NOT inside channel blocks), so we sweep all events and attach
  // each by `source_iid` (bytes 2-3) to the matching automation
  // channel. Then resolve `automationTarget.kind` against the known
  // channel-iid set. See `docs/fl-format/fl25-event-format.md` for
  // the 20-byte payload layout.
  const channelByIid = new Map<number, Channel>();
  for (const c of channels) channelByIid.set(c.iid, c);
  for (const ev of events) {
    if (ev.opcode !== OP_REMOTE_CONTROLLER || ev.kind !== "blob") continue;
    if (ev.payload.byteLength < 12) continue;
    const view = new DataView(ev.payload.buffer, ev.payload.byteOffset, ev.payload.byteLength);
    const sourceIid = view.getUint16(2, true);
    const ch = channelByIid.get(sourceIid);
    // Only attach to automation channels — the same opcode is also
    // used for project-level MIDI/remote-control mappings (e.g. in
    // `nucleon-orbit.flp`), and those don't correspond to a
    // channel-rack slot.
    if (!ch || ch.kind !== "automation" || ch.automationTarget !== undefined) continue;
    const paramData = view.getUint16(8, true);
    const rawDestination = view.getUint16(10, true);
    ch.automationTarget = {
      kind: "unknown",
      paramId: paramData & 0x7fff,
      isVstParam: (paramData & 0x8000) !== 0,
      rawDestination,
    };
  }

  // Third pass: resolve `kind` now that every channel iid is known.
  // Mixer-slot destinations are flagged by bit `0x2000` (RE'd
  // 2026-05-09 across 57/57 corpus samples — see D-57). Layout:
  //   bit  13 (0x2000) → mixer-slot marker
  //   bits 6..12       → mixer insert index (0..127)
  //   bits 0..5        → slot index (0..63)
  // Channel-targeted automations have the marker bit clear and
  // the raw destination matching an existing `Channel.iid`.
  // The mixer destination is a MixerParams `channel_data` (base + insert<<6
  // + slot; base 0x2000 on FL ≤ 24.1, 0x7000 on FL ≥ 24.2), so decode it with
  // this project's record layout. A fixed 0x2000 base put every FL 24.2+
  // target 64 inserts too high.
  const channelIids = new Set(channels.map((c) => c.iid));
  const MIXER_SLOT_MARKER = 0x2000;
  let insertCount = 0;
  let mixerRecords: ReturnType<typeof decodeMixerParams> = [];
  for (const ev of events) {
    if (ev.opcode === OP_INSERT_END && ev.kind === "u32") insertCount++;
    else if (ev.opcode === OP_MIXER_PARAMS && ev.kind === "blob" && mixerRecords.length === 0) {
      mixerRecords = decodeMixerParams(ev.payload);
    }
  }
  const layout = mixerRecordLayout(mixerRecords);
  for (const ch of channels) {
    const target = ch.automationTarget;
    if (!target) continue;
    if ((target.rawDestination & MIXER_SLOT_MARKER) !== 0) {
      target.kind = "mixer_slot";
      target.targetInsertIndex = channelDataInsert(target.rawDestination, layout, insertCount);
      target.targetSlotIndex = target.rawDestination & 0x3f;
    } else if (channelIids.has(target.rawDestination)) {
      target.kind = "channel";
      target.targetChannelIid = target.rawDestination;
    }
    // else: leave `kind = "unknown"` (no marker bit, no matching iid).
  }

  return channels;
}

/**
 * A slot naming a plugin (0xC9) with its runtime blob (0xD4) but no state
 * (0xD5) holds that plugin at FL's defaults: FL loads it so (FL 26 render +
 * re-save) and writes such slots itself (FL 12 Balance / Reeverb 2, FL 24–25
 * dB meter).
 */
function markStatelessPlugin(slot: MixerSlot): void {
  if (!slot.hasPlugin && slot.internalName !== undefined && slot.d4Slot !== undefined) slot.hasPlugin = true;
}

/**
 * Walks the event stream and accumulates mixer inserts.
 *
 * Insert-boundary rule: opcode 0x93 (uint32 LE) CLOSES the current
 * insert — the inverse of the channel walker's opening rule at 0x40.
 * A pending insert accumulates events (name, in this skeleton) until
 * a 0x93 fires, at which point the pending is pushed and a fresh
 * pending is opened for the next insert.
 *
 * Index 0 = master. The 18 0x93 events in an FL 25 base project
 * therefore produce inserts indexed 0..17 — matching Python's
 * `flp-info` "18 active inserts" line.
 *
 * Scope isolation: OP_INSERT_NAME (0xCC) is distinct from channel-scope
 * opcodes, so no extra scope tracking is needed. If future decode work
 * uncovers an insert opcode that shares bytes with a channel opcode,
 * the same scope pattern used for 0xCB can be extended here.
 */
export function buildMixerInserts(
  events: readonly FLPEvent[],
  metadata?: ProjectMetadata,
): MixerInsert[] {
  const legacy = isLegacyText(metadata);
  const inserts: MixerInsert[] = [];
  /**
   * MixerParams records buffered during the walk for post-attribution.
   * FL emits a single 0xE1 blob with records for ALL inserts/slots;
   * we can't attribute them to `pendingInsert` as we go because the
   * blob lands before most inserts exist. Collect, then apply after
   * the walk.
   */
  let mixerParamsRecords: MixerParamRecord[] = [];
  let pendingInsert: MixerInsert = { index: 0, slots: [] };
  /**
   * Slot currently being *accumulated*. Unlike `pendingInsert`, this is
   * pre-open: events destined for slot K accumulate into `pendingSlot`
   * until the 0x62 event that carries K closes it and pushes to
   * `pendingInsert.slots`.
   *
   * Why this shape: FL writes a slot's plugin-identifying events (0xCB
   * plugin name, 0xD5 plugin state, etc.) BEFORE the 0x62 marker that
   * names the slot. So 0x62 is the slot CLOSER, not an opener.
   */
  let pendingSlot: MixerSlot = { index: 0 };
  /**
   * Tracks whether the current insert has seen its first slot-index
   * (0x62) marker yet. The reference parser's slot-divide step skips
   * the FIRST separator (doesn't yield a group before it); subsequent
   * separators each close a slot group. Concretely: events BEFORE
   * 0x62 value=0 AND events BETWEEN 0x62 value=0 AND 0x62 value=1
   * both belong to slot 0 in the reference's accounting. Our walker
   * used to push a slot on EVERY 0x62, creating a phantom extra slot
   * whenever plugin events straddled the first marker — a 46-slot
   * over-count on one fixture. We now match: swallow the first 0x62
   * per insert, push only on subsequent ones, then flush the final
   * pendingSlot at 0x93.
   */
  let firstSlotSeen = false;
  /**
   * True once we've seen any insert-section marker — 0x62 (slot close),
   * 0x93 (insert close), or 0xCC (insert name). Before this point, the
   * walker is still in the channel section of the stream and must not
   * attribute shared opcodes (0xCB) to slots. The channel walker
   * handles those in its own scope.
   */
  let inMixerSection = false;

  for (const ev of events) {
    if (ev.opcode === OP_INSERT_END && ev.kind === "u32") {
      inMixerSection = true;
      // The 0x93 value IS the output-routing target. Two default
      // sentinels in the wild:
      //   - `-1` / 0xFFFFFFFF — standard "no route, implicit to master"
      //   - value === insert.index — master (index 0) outputs to 0
      //     as its own default. Python flp-info treats this as
      //     "no user-set routing" and reports None; we mirror that.
      // Anything else is a genuine routing override that diffs
      // should surface.
      if (ev.value !== ROUTING_UNSET && ev.value !== pendingInsert.index) {
        pendingInsert.output = ev.value;
      }
      // Final slot flush at insert close. Two layout regimes:
      //  - FL 25 (10 0x62 markers per insert): the last 0x62 opened
      //    slot 9; 0x93 closes it. firstSlotSeen is true, so push.
      //  - FL 9 (zero 0x62 markers): firstSlotSeen never flipped.
      //    The reference parser's slot-divide step still yields one
      //    catch-all group at end of loop regardless of whether any
      //    plugin events landed in it — so we push pendingSlot too,
      //    empty or not.
      // Events after the last marker (FL 25 writes ten, 0..9) or an insert
      // with no markers at all (FL 9) still form a slot.
      markStatelessPlugin(pendingSlot);
      if (!firstSlotSeen || pendingSlot.hasPlugin || pendingSlot.pluginName !== undefined) {
        pendingInsert.slots.push(pendingSlot);
      }
      inserts.push(pendingInsert);
      pendingInsert = { index: inserts.length, slots: [] };
      pendingSlot = { index: 0 };
      firstSlotSeen = false;
      continue;
    }
    if (ev.opcode === OP_NEW_SLOT && ev.kind === "u16") {
      inMixerSection = true;
      // The marker with value k closes slot k: FL writes a slot's events
      // right before it (and the plugin's 0xD4 names the same slot).
      // Render-verified on FL 26; the Python reference merged slots 0 and 1.
      firstSlotSeen = true;
      pendingSlot.index = ev.value;
      markStatelessPlugin(pendingSlot);
      pendingInsert.slots.push(pendingSlot);
      pendingSlot = { index: ev.value + 1 };
      continue;
    }
    if (ev.opcode === OP_INSERT_NAME && ev.kind === "blob" && pendingInsert.name === undefined) {
      inMixerSection = true;
      // Always record whatever the name event decoded to — empty
      // string included. The reference parser returns '' for empty
      // UTF-16 payloads (FL 9 emits 1-byte null placeholders on
      // every insert boundary). Callers that want "user-assigned
      // name only" should filter by `name.length > 0` (e.g. Pass 1's
      // `named_inserts`).
      pendingInsert.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (ev.opcode === OP_INSERT_COLOR && ev.kind === "u32" && pendingInsert.color === undefined) {
      inMixerSection = true;
      pendingInsert.color = unpackRGBA(ev.value);
      continue;
    }
    if (ev.opcode === OP_INSERT_ICON && ev.kind === "u16" && pendingInsert.icon === undefined) {
      inMixerSection = true;
      pendingInsert.icon = ev.value;
      continue;
    }
    if (ev.opcode === OP_INSERT_INPUT && ev.kind === "u32" && pendingInsert.input === undefined) {
      inMixerSection = true;
      if (ev.value !== ROUTING_UNSET) pendingInsert.input = ev.value;
      continue;
    }
    if (ev.opcode === OP_INSERT_ROUTES && ev.kind === "blob" && inMixerSection) {
      pendingInsert.routes = [...ev.payload].flatMap((b, k) => (b !== 0 ? [k] : []));
      continue;
    }
    if (ev.opcode === OP_INSERT_FLAGS && ev.kind === "blob" && pendingInsert.flags === undefined) {
      inMixerSection = true;
      const flags = decodeInsertFlags(ev.payload);
      if (flags !== undefined) pendingInsert.flags = flags;
      continue;
    }
    if (
      ev.opcode === OP_NAME &&
      ev.kind === "blob" &&
      inMixerSection &&
      pendingSlot.pluginName === undefined
    ) {
      pendingSlot.pluginName = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (
      ev.opcode === OP_PLUGIN_INTERNAL_NAME &&
      ev.kind === "blob" &&
      inMixerSection &&
      pendingSlot.internalName === undefined
    ) {
      const n = decodeTextEvent(ev.payload, legacy);
      if (n.length > 0) pendingSlot.internalName = n;
      continue;
    }
    if (ev.opcode === OP_PLUGIN_RUNTIME && ev.kind === "blob" && inMixerSection && ev.payload.byteLength >= 8) {
      pendingSlot.d4Slot = new DataView(ev.payload.buffer, ev.payload.byteOffset, ev.payload.byteLength).getUint32(4, true);
      continue;
    }
    if (ev.opcode === OP_PLUGIN_STATE && ev.kind === "blob" && inMixerSection) {
      // Mark the pending slot as plugin-bearing. Plugin presence is
      // keyed off `0xD5` (plugin state) presence in the slot's event
      // subtree. Captures native plugins that emit `0xD5` without a
      // companion `0xCB` name event.
      pendingSlot.hasPlugin = true;
      // If the slot is VST-hosted (`Fruity Wrapper`), extract the
      // real VST name/vendor from the wrapper record stream. Mirrors
      // what buildChannels does for channel-hosted VSTs.
      if (
        pendingSlot.internalName === "Fruity Wrapper" &&
        pendingSlot.pluginVstName === undefined
      ) {
        const info = decodeVSTWrapper(ev.payload);
        if (info.name !== undefined) pendingSlot.pluginVstName = info.name;
        if (info.vendor !== undefined) pendingSlot.pluginVendor = info.vendor;
        if (info.format !== undefined) pendingSlot.pluginFormat = info.format;
        if (info.clapId !== undefined) pendingSlot.pluginClapId = info.clapId;
      }
      continue;
    }
    if (ev.opcode === OP_MIXER_PARAMS && ev.kind === "blob") {
      // Buffer; applied post-walk.
      mixerParamsRecords = decodeMixerParams(ev.payload);
      continue;
    }
  }

  // Apply MixerParams records to the built inserts. Each record has
  // `insertIdx` (0..127) and `slotIdx` (0..63). The insertIdx fields
  // we observe in the wild are sparse — FL stores records only for
  // insert positions that actually exist, with sparse gaps.
  //
  // Insert mapping: our `inserts` array order is 0 = master, then
  // visible inserts in the order their 0x93 events fired. FL's
  // channel_data counts the SAME enumeration from a per-version base
  // (see `mixerRecordLayout`); records whose insert falls outside
  // `[0, inserts.length)` are silently dropped (they target insert
  // slots FL allocated but didn't surface via 0x93 — the sparse
  // tail we don't model).
  const recordLayout = mixerRecordLayout(mixerParamsRecords);
  for (const rec of mixerParamsRecords) {
    const route = routeRecord(rec, recordLayout, inserts.length);
    if (route) {
      // FL (≤ 24.1) keeps level records for destinations it doesn't route to; only routed ones count.
      const src = inserts[route.src];
      if (src && (src.routes ?? []).includes(route.dst)) {
        src.sendLevels = { ...(src.sendLevels ?? {}), [route.dst]: rec.msg };
      }
      continue;
    }
    const ins = inserts[recordInsert(rec, recordLayout, inserts.length)];
    if (!ins) continue;
    const slotIdx = recordSlot(rec);
    if (rec.id === MP_INSERT_VOLUME) ins.volume = rec.msg;
    else if (rec.id === MP_INSERT_PAN) ins.pan = rec.msg;
    else if (rec.id === MP_INSERT_STEREO_SEP) ins.stereoSeparation = rec.msg;
    else if (rec.id === MP_SLOT_ENABLED) {
      const slot = ins.slots.find((x) => x.index === slotIdx);
      if (slot) slot.enabled = rec.msg !== 0;
    } else if (rec.id === MP_SLOT_MIX) {
      const slot = ins.slots.find((x) => x.index === slotIdx);
      if (slot) slot.mix = rec.msg;
    }
  }

  return inserts;
}

/**
 * Walks the event stream and accumulates patterns.
 *
 * Pattern-identity rule: opcode `0x41` carries the FL-assigned
 * pattern id as its uint16 value. FL emits this event **twice per
 * pattern** (once to group note/controller events, once for the
 * rest), so the walker tracks "current pattern id" and upserts a
 * single entity per distinct id.
 *
 * Name attribution: opcode `0xC1` (UTF-16LE null-terminated) applies
 * to the pattern whose id was most recently announced by a `0x41`.
 * Distinct opcode from channel/insert names, so no scope ambiguity.
 *
 * Preserves raw pattern ids (may be sparse — users can delete middle
 * patterns leaving gaps) and iteration order (first-seen).
 */
export function buildPatterns(
  events: readonly FLPEvent[],
  metadata?: ProjectMetadata,
): Pattern[] {
  const legacy = isLegacyText(metadata);
  const byId = new Map<number, Pattern>();
  let currentId: number | undefined;

  for (const ev of events) {
    if (ev.opcode === OP_PATTERN_NEW && ev.kind === "u16") {
      currentId = ev.value;
      if (!byId.has(currentId)) byId.set(currentId, { id: currentId, notes: [], controllers: [] });
      continue;
    }
    if (ev.opcode === OP_PATTERN_NAME && ev.kind === "blob" && currentId !== undefined) {
      const p = byId.get(currentId);
      if (p && p.name === undefined) p.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (ev.opcode === OP_PATTERN_NOTES && ev.kind === "blob" && currentId !== undefined) {
      const p = byId.get(currentId);
      if (p) {
        // Multiple 0xE0 blobs within a pattern are concatenated in
        // stream order — preserves timeline ordering.
        for (const note of decodeNotes(ev.payload)) p.notes.push(note);
      }
      continue;
    }
    if (
      ev.opcode === OP_PATTERN_CONTROLLERS &&
      ev.kind === "blob" &&
      currentId !== undefined
    ) {
      const p = byId.get(currentId);
      if (p) {
        for (const c of decodeControllers(ev.payload)) p.controllers.push(c);
      }
      continue;
    }
    if (ev.opcode === OP_PATTERN_COLOR && ev.kind === "u32" && currentId !== undefined) {
      const p = byId.get(currentId);
      if (p && p.color === undefined) p.color = unpackRGBA(ev.value);
      continue;
    }
    if (ev.opcode === OP_PATTERN_LENGTH && ev.kind === "u32" && currentId !== undefined) {
      const p = byId.get(currentId);
      if (p && p.length === undefined) p.length = ev.value;
      continue;
    }
    if (ev.opcode === OP_PATTERN_LOOPED && ev.kind === "u8" && currentId !== undefined) {
      const p = byId.get(currentId);
      // FL emits 0x1A only for looped patterns (value=1). A missing
      // event means `looped` stays undefined (default false).
      if (p && p.looped === undefined) p.looped = ev.value !== 0;
      continue;
    }
  }

  return [...byId.values()];
}

/**
 * Track-index sentinel: a playlist clip's `track_rvidx` must be
 * `<= max_idx` to be assigned to a track. For FL 12.9.1+ (our scope)
 * max_idx = 499. For older FL it's 198. FL stores uninitialised /
 * garbage clip slots with `track_rvidx` values in the 0x8000..0xFFFF
 * range; those don't belong to any real track and should be dropped.
 */
const PLAYLIST_MAX_TRACK_IDX = 499;
/**
 * Pattern-vs-channel discriminator. If `item_index <= pattern_base
 * (20480)` the record references a channel (item_index = iid);
 * otherwise it references a pattern (id = item_index - pattern_base).
 */
const PLAYLIST_PATTERN_BASE = 20480;

/**
 * Walks the event stream and accumulates arrangements.
 *
 * Arrangement-identity rule: opcode `0x63` (uint16 LE)
 * announces a new arrangement with the carried id. Subsequent
 * arrangement-scoped events (name, track descriptors) belong to the
 * most-recently-announced arrangement. Each arrangement's `trackCount`
 * is the number of `0xEE` (per-track data) events that appear between
 * its `0x63` and the next `0x63`.
 *
 * FL 25 base projects emit exactly one `0x63` with id=0, name
 * "Arrangement", and 500 `0xEE` events.
 *
 * Playlist clips are filtered: records with out-of-range
 * `track_rvidx` (FL stores garbage sentinel values in uninitialised
 * slots) and records that reference non-existent channels or
 * patterns are dropped. This keeps `arrangement.clips` tight to
 * "clips actually visible on tracks" so downstream diffs don't
 * churn on orphans.
 */
/**
 * Absolute byte offset of `events[index]` in the file: the FLhd chunk
 * (4 + 4 + 6 bytes) and the FLdt chunk header (4 + 4) come first.
 */
function eventByteOffset(events: readonly FLPEvent[], index: number): number {
  let offset = 22;
  for (let i = 0; i < index; i++) offset += flpEvent.measure(events[i]!).size;
  return offset;
}

export function buildArrangements(
  events: readonly FLPEvent[],
  channels: readonly { iid: number }[] = [],
  patterns: readonly { id: number }[] = [],
  metadata?: ProjectMetadata,
): Arrangement[] {
  const legacy = isLegacyText(metadata);
  const channelIids = new Set(channels.map((c) => c.iid));
  const patternIds = new Set(patterns.map((p) => p.id));
  const clipRecordSize = clipRecordSizeForVersion(metadata);

  const keepClip = (clip: { item_index: number; track_rvidx: number }): boolean => {
    if (clip.track_rvidx > PLAYLIST_MAX_TRACK_IDX) return false;
    if (clip.item_index <= PLAYLIST_PATTERN_BASE) {
      return channelIids.has(clip.item_index);
    }
    return patternIds.has(clip.item_index - PLAYLIST_PATTERN_BASE);
  };
  const arrangements: Arrangement[] = [];
  let current: Arrangement | undefined;
  /**
   * Time-marker currently being accumulated. Opens on each 0x94
   * time-marker position event; subsequent 0x21/0x22/0xCD events within
   * the same arrangement attach to this marker. Pushed to
   * `current.timemarkers` on the NEXT 0x94 or at arrangement close.
   */
  let pendingMarker: TimeMarker | undefined;

  const flushMarker = () => {
    if (pendingMarker !== undefined && current !== undefined) {
      current.timemarkers.push(pendingMarker);
    }
    pendingMarker = undefined;
  };

  // Pre-FL-20 projects have a single playlist and no 0x63 events; their
  // playlist events go into an implicit arrangement 0, opened lazily.
  const implicitArrangement = !events.some((ev) => ev.opcode === OP_ARRANGEMENT_NEW);
  const isArrangementScoped = (opcode: number): boolean =>
    opcode === OP_PLAYLIST || opcode === OP_TRACK_DATA || opcode === OP_TIMEMARKER_POSITION;

  for (const [index, ev] of events.entries()) {
    if (ev.opcode === OP_ARRANGEMENT_NEW && ev.kind === "u16") {
      flushMarker();
      current = { id: ev.value, tracks: [], clips: [], timemarkers: [] };
      arrangements.push(current);
      continue;
    }
    if (!current && implicitArrangement && isArrangementScoped(ev.opcode)) {
      current = { id: 0, tracks: [], clips: [], timemarkers: [] };
      arrangements.push(current);
    }
    if (!current) continue;
    if (ev.opcode === OP_ARRANGEMENT_NAME && ev.kind === "blob" && current.name === undefined) {
      current.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (ev.opcode === OP_TRACK_DATA && ev.kind === "blob") {
      const track = decodeTrackData(ev.payload, current.tracks.length);
      current.tracks.push(track);
      continue;
    }
    if (ev.opcode === OP_TRACK_NAME && ev.kind === "blob") {
      // 0xEF follows the 0xEE blob it names. Attach to the most-
      // recently-pushed track. FL emits this event only when the
      // user has set a custom name; default tracks get no 0xEF.
      const last = current.tracks[current.tracks.length - 1];
      if (last) last.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (ev.opcode === OP_PLAYLIST && ev.kind === "blob") {
      let clips;
      try {
        clips = decodeClips(ev.payload, clipRecordSize);
      } catch (e) {
        throw new FLPParseError(
          {
            schemaName: "PlaylistClips",
            byteOffsetAbsolute: eventByteOffset(events, index),
            opcode: ev.opcode,
            eventIndex: index,
            nestingPath: [`events[${index}]`, "PlaylistClips"],
          },
          e,
        );
      }
      for (const clip of clips) {
        if (keepClip(clip)) current.clips.push(clip);
      }
      continue;
    }
    if (ev.opcode === OP_TIMEMARKER_POSITION && ev.kind === "u32") {
      flushMarker();
      const { kind, position } = decodeTimeMarkerPosition(ev.value);
      pendingMarker = { kind, position };
      continue;
    }
    if (ev.opcode === OP_TIMEMARKER_NAME && ev.kind === "blob" && pendingMarker) {
      pendingMarker.name = decodeTextEvent(ev.payload, legacy);
      continue;
    }
    if (ev.opcode === OP_TIMEMARKER_NUMERATOR && ev.kind === "u8" && pendingMarker) {
      pendingMarker.numerator = ev.value;
      continue;
    }
    if (ev.opcode === OP_TIMEMARKER_DENOMINATOR && ev.kind === "u8" && pendingMarker) {
      pendingMarker.denominator = ev.value;
      continue;
    }
  }
  flushMarker();

  return arrangements;
}

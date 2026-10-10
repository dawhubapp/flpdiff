/**
 * What an automation clip controls, in terms an agent can act on.
 *
 * The `0xE3` binding stores a parameter word and a destination word (see
 * `docs/fl-format/fl25-event-format.md`). Surveyed across 1,511 automation
 * clips in FL ≥ 20 projects (2026-10-10), against the names FL gives clips:
 *
 * - param bit 15 set → a plugin parameter index (native plugins too), on the
 *   plugin in the destination's mixer slot or on the destination channel's
 *   generator.
 * - mixer destination, bit 15 clear → `0x1F00 + MixerParams id` (192 volume,
 *   193 pan, 194 stereo separation, 0/1 slot on-off / mix, 64+N send level to
 *   insert N, 208–226 EQ).
 * - channel destination, bit 15 clear → a channel parameter (0 volume, 1 pan,
 *   4 pitch, …).
 */

import type { AutomationTarget, Channel } from "./channel.ts";
import type { MixerInsert } from "./mixer-insert.ts";

/** Mixer parameter words are `MIXER_PARAM_BASE + MixerParams id`. */
export const MIXER_PARAM_BASE = 0x1f00;
/** Bit 15 of the parameter word: a plugin parameter. */
export const PLUGIN_PARAM_FLAG = 0x8000;

const INSERT_PARAMS: Record<number, string> = {
  192: "volume",
  193: "pan",
  194: "stereo_separation",
  208: "eq_low_gain",
  209: "eq_mid_gain",
  210: "eq_high_gain",
  216: "eq_low_freq",
  217: "eq_mid_freq",
  218: "eq_high_freq",
  224: "eq_low_q",
  225: "eq_mid_q",
  226: "eq_high_q",
};
const SLOT_PARAMS: Record<number, string> = { 0: "enabled", 1: "mix" };
/** Send-level ids: 64 + destination insert. */
const SEND_BASE = 64;
const SEND_END = 192;

/** Channel parameter ids, named as FL names their automation clips. */
export const CHANNEL_PARAMS: Record<number, string> = {
  0: "volume",
  1: "pan",
  4: "pitch",
  15: "formant_shift",
  16: "pan_offset",
  17: "volume_multiplier",
  19: "mod_x_offset",
  771: "arp_time",
  772: "arp_gate",
};

export type AutomationTargetJson =
  | { kind: "insert"; insert: number; param: string | null; param_id: number; to?: number }
  | { kind: "effect_slot"; insert: number; slot: number; param: string; param_id: number }
  | { kind: "effect"; insert: number; slot: number; param_index: number; plugin: string | null }
  | { kind: "channel"; channel: number; param: string | null; param_id: number }
  | { kind: "generator"; channel: number; param_index: number; plugin: string | null }
  | { kind: "unknown"; raw_destination: number; param_id: number };

/** Classify a decoded `0xE3` binding against the project's channels and inserts. */
export function classifyAutomationTarget(
  target: AutomationTarget,
  project: { channels: readonly Channel[]; inserts: readonly MixerInsert[] },
): AutomationTargetJson {
  if (target.kind === "mixer_slot" && target.targetInsertIndex !== undefined) {
    const insert = target.targetInsertIndex;
    const slot = target.targetSlotIndex ?? 0;
    if (target.isVstParam) {
      const s = project.inserts[insert]?.slots.find((x) => x.index === slot);
      const plugin = s?.hasPlugin ? (s.internalName ?? null) : null;
      return { kind: "effect", insert, slot, param_index: target.paramId, plugin };
    }
    const id = target.paramId - MIXER_PARAM_BASE;
    const slotParam = SLOT_PARAMS[id];
    if (slotParam !== undefined) return { kind: "effect_slot", insert, slot, param: slotParam, param_id: id };
    if (id >= SEND_BASE && id < SEND_END) {
      return { kind: "insert", insert, param: "send", to: id - SEND_BASE, param_id: id };
    }
    return { kind: "insert", insert, param: INSERT_PARAMS[id] ?? null, param_id: id };
  }
  if (target.kind === "channel" && target.targetChannelIid !== undefined) {
    const channel = target.targetChannelIid;
    if (target.isVstParam) {
      const ch = project.channels.find((c) => c.iid === channel);
      return { kind: "generator", channel, param_index: target.paramId, plugin: ch?.plugin?.internalName ?? null };
    }
    return { kind: "channel", channel, param: CHANNEL_PARAMS[target.paramId] ?? null, param_id: target.paramId };
  }
  return { kind: "unknown", raw_destination: target.rawDestination, param_id: target.paramId };
}

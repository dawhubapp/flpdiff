# FL Studio Project File Format (`.flp`) — Spec

**Scope:** clean-room specification of the FLP binary format, sufficient to
build an independent reader.
**Provenance:** derived from (a) direct byte inspection of committed FL 25
fixtures in `tests/corpus/re_base/fl25/`, (b) RE-harness byte-sweeps
documented in `fl25-event-format.md`, and (c) observable behavior of the
shipping FL Studio 25.2.4 application via the scripting API. No code was
copied from any GPL FLP library; where existing libraries were consulted
to confirm a *format fact* (opcode number, payload shape), the cross-check
is noted inline. See the clean-room boundary note at the bottom.

**Status:** living document. Updated as the parser grows. Entries are
tagged with confidence:
- **confirmed** — verified by parsing committed fixtures AND matching an
  external oracle (Python `flp-info`, harness sweeps, or Image-Line's
  own display of the value)
- **observed** — the parser handles it without error, but the payload
  semantics are inferred, not verified
- **unknown** — appears in the event stream, no semantic interpretation yet

---

## 1. File envelope

An FLP file is two concatenated chunks: `FLhd` (fixed-size header) and
`FLdt` (variable-length event stream).

### 1.1 `FLhd` header block (14 bytes, **confirmed**)

```
offset  size  field          notes
------  ----  -------------  -----
   0    4     magic          ASCII "FLhd" (0x46 0x4C 0x68 0x64)
   4    4     header_length  uint32 LE, always 6 in practice
   8    2     format         uint16 LE, always 0 on modern FL saves
  10    2     n_channels     uint16 LE, legacy, ignored by modern parsers
  12    2     ppq            uint16 LE, pulses per quarter note
```

`ppq` is the only project-level field exposed directly in the header;
everything else (tempo, time signature, title, etc.) lives in the event
stream.

### 1.2 `FLdt` data block (**confirmed**)

```
offset  size  field     notes
------  ----  --------  -----
  14    4     magic     ASCII "FLdt" (0x46 0x4C 0x64 0x74)
  18    4     data_len  uint32 LE, bytes of event stream that follow
  22    N     events    sequence of TLV events, N == data_len
```

Event-stream parsing stops when the cursor reaches `22 + data_len`.

---

## 2. Event encoding

Every event begins with a single-byte **opcode**. The opcode's numeric
range determines the payload encoding — with FL-25-specific exceptions
catalogued in §2.2.

### 2.1 Opcode-range size rules (default, **confirmed**)

| Opcode range  | Payload kind | Payload encoding          |
|---------------|--------------|---------------------------|
| `0x00`–`0x3F` | BYTE         | 1-byte payload            |
| `0x40`–`0x7F` | WORD         | 2-byte payload (uint16 LE)|
| `0x80`–`0xBF` | DWORD        | 4-byte payload (uint32 LE)|
| `0xC0`–`0xFF` | DATA         | varint length prefix + N bytes |

The varint used for DATA lengths is **LEB128**: each byte contributes 7
payload bits; high bit set means "more bytes follow". 70 encodes as
`0x46`; 212 encodes as `0xD4 0x01`.

### 2.2 FL 25 opcode overrides (**confirmed**)

FL 25 introduced opcodes that violate the range rule. Each override
specifies an alternative payload encoding.

#### `byte3`

Fixed 3-byte payload, no size prefix. Captured as a blob since
the semantic content is not yet decoded.

| Opcode | Name | Status | Notes |
|--------|------|--------|-------|
| `0xAC` | (TBD project flag) | confirmed | Example payload bytes: `01 01 00`. Falls in the DWORD range under the classic rule but only carries 3 bytes; treating as 4 bytes consumes the next event's opcode. See `fl25-event-format.md` and issue #1. |

#### Pending overrides

`0xC0` (TEXT range, varint length + payload) is the standard rule and
needs no override. In FL 25 minimal saves the first `0xC0` is the
project's UTF-16 version banner; PyFLP additionally documents larger
`0xC0` payloads on FL 25 saves as an opaque project-properties blob.

Additional FL 25 overrides will be added here as discovered.

---

## 3. Opcode catalog

### 3.1 Confirmed opcodes

These have been decoded and oracle-matched against Python's `flp-info`
output on all five FL 25 public fixtures.

| Opcode | Kind | Semantic | Payload layout | Notes |
|--------|------|----------|----------------|-------|
| `0x00` | BYTE (u8) | Channel IsEnabled | bool | Emitted on every channel in FL 25 saves; defaults true. |
| `0x14` | BYTE (u8) | Channel PingPongLoop | bool | Default false; opcode emitted on every channel. |
| `0x15` | BYTE (u8) | Channel type | See kind table below | Applies to the channel opened by the most-recent `0x40`. Values: 0=sampler, 2=instrument (FL labels this "Native"), 3=layer, 4=instrument, 5=automation. |
| `0xC0` | DATA (varint + bytes) | FL version banner | Null-terminated UTF-16LE | Full product-edition-and-version label, e.g. `"FL Studio 25.2.4.4960.4960\0"`. First `0xC0` event in an FL 25 stream; disambiguated from FL 24's per-channel `0xC0` UTF-16 names by string prefix `"FL Studio"`. See §2.2. |
| `0xAC` | FL25 override (`byte3`) | (TBD project flag) | 3 raw bytes | Range-rule violation: classic rule predicts 4-byte DWORD, real payload is 3 bytes. See §2.2. |
| `0x40` | WORD (u16 LE) | New channel | Channel iid (uint16) | Announces a new channel. Subsequent channel-scoped events up to the next `0x40` belong to this iid. iids are contiguous `0..n-1` across the project. |
| `0x41` | WORD (u16 LE) | Pattern identity marker | Pattern id (uint16) | Announces the current pattern id. **Fires twice per pattern** (once for note/controller grouping, once for other props) — walkers must dedup by id rather than treating each occurrence as a new pattern. |
| `0x20` | BYTE (u8) | Channel IsLocked | bool | FL 12.3+. Default false; opcode emitted on every channel. |
| `0x21` | BYTE (u8) | TimeMarker numerator | uint8 | Only meaningful for `signature`-kind markers (part of a time-signature change). |
| `0x22` | BYTE (u8) | TimeMarker denominator | uint8 | Same as 0x21 — only for signature markers. |
| `0x5F` | WORD (u16 LE) | Insert icon id | int16 | FL only emits when the user has explicitly set a custom icon; default inserts omit this entirely. |
| `0x94` | DWORD (u32 LE) | TimeMarker position | uint32 (high bit 0x08000000 = signature kind) | Opens a new time-marker entity. Low 27 bits = tick position; bit 27 set = `signature` kind (carries numerator/denominator), otherwise `marker` kind (plain text marker). |
| `0x93` | DWORD (u32 LE) | Mixer insert output routing + boundary (close) | int32 target index | Dual role: **closes** the currently-being-built insert (walker boundary) AND carries the insert's output-routing target as value. Two default sentinels in the wild: `-1` (0xFFFFFFFF, "no explicit route, defaults to master") and `value === insert.index` (master routing to itself). Both are "default" and should suppress to undefined in downstream summaries; other values are user-set overrides. |
| `0x95` | DWORD (u32 LE) | Insert color | RGBA packed LE | Same byte packing as `0x80`. Absent unless user set a color on this insert. |
| `0x9A` | DWORD (u32 LE) | Insert audio input source | int32 | Same `-1` default-sentinel semantics as `0x93`. |
| `0x80` | DWORD (u32 LE) | Plugin/channel color | RGBA packed LE | Low byte is R, then G, B, A — reading as uint32 LE and extracting bytes via `value & 0xFF`, `(value >> 8) & 0xFF`, etc. FL's default channel color is `0x00484541` → `{r: 65, g: 69, b: 72, a: 0}`. Shared between channels and mixer-slot plugins; scope gating (channel vs slot) keeps attribution clean. |
| `0x96` | DWORD (u32 LE) | Pattern color | RGBA packed LE | Same byte packing as `0x80`. Only emitted when the user has touched the pattern's color — otherwise absent. |
| `0x1A` | BYTE (u8) | Pattern looped flag | bool (0/1) | FL only emits this opcode when the pattern is actually looped; an unlooped pattern gets no event and consumers must default to `false`. |
| `0xA4` | DWORD (u32 LE) | Pattern length | PPQ ticks | Value `0` means "use the project's default bar length" — FL omits an explicit length for unmodified patterns; Python `flp-info` also reports `0` in that case. |
| `0x9C` | DWORD (u32 LE) | Tempo (modern) | `bpm × 1000` | `120000` → 120.0 BPM. Verified via `cycle.py` sweeps at 100/120/130/145/160 BPM (see `fl25-event-format.md`). Pre-FL-3.4.0 files don't emit this — use the `0x42` + `0x5D` fallback pair. |
| `0x42` | WORD (u16 LE) | Tempo coarse (legacy) | integer BPM | Used alone on pre-3.4.0 saves (integer-only BPM), and paired with `0x5D` on 3.4.0-era files. FL 25 no longer writes this but every FL 9.x / 11.x file in the dev corpus emits it as the sole tempo source. |
| `0x5D` | WORD (u16 LE) | Tempo fine (legacy) | milli-BPM remainder | FL 3.4.0+. Carries the decimal remainder when the legacy tempo can't be represented as an integer — e.g. `tempo = coarse + fine/1000`. Rarely needed for FL 20+ files. |
| `0x9F` | DWORD (u32 LE) | FL build number | uint32 | Value `4960` corresponds to FL Studio 25.2.4 build 4960. |
| `0x62` | WORD (u16 LE) | Mixer effect slot boundary (close) | Slot index (uint16) | **Closes** the current slot's accumulation — events for slot K (plugin name, wrapper, state) fire BEFORE the `0x62` that carries value K. Always emitted in groups of 10 per insert (slots 0..9), even for empty slots. For the channel walker, any `0x62` marks the end of channel-scoped events and the start of mixer section. |
| `0x63` | WORD (u16 LE) | Arrangement identity marker | Arrangement id (uint16) | Announces a new playlist arrangement. FL 25 base projects have exactly one with id=0. Subsequent arrangement-scoped events (name, track descriptors) belong to the most-recently-announced arrangement. |
| `0xC1` | DATA (varint + bytes) | Pattern name | Null-terminated UTF-16LE | User-set pattern name (e.g. `"P1"`). Absent for unnamed patterns. Scoped to the pattern id most recently announced by `0x41`. |
| `0xC9` | DATA (varint + bytes) | Plugin internal class name | Null-terminated UTF-16LE | FL's identifier for the plugin's wrapper class. For native plugins (e.g. mixer-slot Fruity EQ 2) this matches the display name. For VST-wrapped channel-hosted plugins the payload is `"Fruity Wrapper"` (generic FL VST host); the real VST name (`"Serum"`, etc.) lives inside the `0xD5` plugin-state blob — see below. Sampler channels emit an empty `0xC9` as a placeholder — walkers should treat zero-length payloads as "no plugin". |
| `0xE9` | DATA (varint + bytes) | Arrangement playlist clips | Dense array of 80-byte records (FL 25.x), 60-byte records (FL 21.0 – 24.x), or 32-byte records (pre-FL-21) | **Simply absent when the arrangement has no clips** — the empty-playlist case produces no event rather than a zero-record blob. Each FL 25 record: `uint32 position`, `uint16 pattern_base` (always 20480), `uint16 item_index`, `uint32 length`, `uint16 track_rvidx` (stored reversed), `uint16 group`, `uint16 _u1` (always 120), `uint16 item_flags` (always 0x0040; high byte 0x80 = selected), 4 bytes `_u2` (always `40 64 80 80`), `float32 start_offset` (NaN/0xFFFFFFFF for pattern clips, -1.0f for audio), `float32 end_offset` (same), `uint32 clip_id` (per-arrangement sequential, unique), 28 reserved zero bytes, `float64 scale` (1.0 at offset 64), 8 trailing zero bytes. FL 21–24.x layout matches bytes 0–35 then ends; FL 24-and-earlier `_u3` region was only 28 bytes (total 60). Three formats coexist; decoder picks size from FL major version (≥25 → 80, ≥21 → 60, else 32) since 80 and 60 are co-divisible at multiples of 240. Wrong size = FL parses misaligned, displays zero-length clips, crashes on playback (fixed in mutations 67c618a; truth fixture: FL 25.2.5 hand-saved). TS parser previously had `0xD9` hard-coded (wrong); the parity harness on `tests/corpus/local/` surfaced it. |
| `0xDB` | DATA (varint + bytes) | Channel Levels struct | 24-byte fixed record | One per channel on FL 25 (pre-FL-25 saves emit Levels at `0xCB`, but `0xCB` is taken by Name; FL 25 relocates Levels to `0xDB`). Fields: `int32 pan`, `uint32 volume`, `int32 pitch_shift`, `uint32 filter_mod_x`, `uint32 filter_mod_y`, `uint32 filter_type`. Default values `{pan: 6400, volume: 10000, pitch_shift: 0, filter_mod_x: 256, filter_mod_y: 0, filter_type: 0}` — Python's `flp-info` exposes these as normalized floats `volume/12800 = 0.78125` and `pan/6400 = 1.0`. |
| `0xD5` | DATA (varint + bytes) | Plugin state blob | Plugin-specific binary | For **externally-hosted** plugins (internalName `"Fruity Wrapper"`) the payload is the FL wrapper record stream: 4-byte `type` header (first byte = FL serialization marker, one of 6/8/9/10/11/12), then repeating `{uint32 id, uint64 len, N bytes data}` records. Relevant record ids: 54=Name (UTF-8), 56=Vendor (UTF-8), 55=PluginPath, 51=FourCC (VST2), 52=GUID (VST3), 53=State (opaque preset data), 58=ClapId (UTF-8, CLAP). The hosting format comes from which identity record is present — see §3.4. For **native** FL plugins (e.g. Fruity Parametric EQ 2) the payload is plugin-specific state — the wrapper record format does not apply; decode per-plugin. |
| `0xE0` | DATA (varint + bytes) | Pattern notes (FL 25) | Dense array of 24-byte records | FL 25 emits pattern notes at `0xE0`; pre-FL-25 saves emit them at `0xD0` (another FL 25 +16 relocation, also seen with track data). Each record: `uint32 position`, `uint16 flags`, `uint16 rack_channel`, `uint32 length`, `uint16 key`, `uint16 group`, `uint8 fine_pitch`, `uint8 _reserved`, `uint8 release`, `uint8 midi_channel`, `uint8 pan`, `uint8 velocity`, `uint8 mod_x`, `uint8 mod_y`. All lengths in PPQ ticks. |
| `0xC4` | DATA (varint + bytes) | Channel sample path | Null-terminated UTF-16LE | Full library path for the current channel's sample, e.g. `"%FLStudioFactoryData%/Data/Patches/Packs/Drums/Kicks/909 Kick.wav\0"`. Absent when the channel has no sample loaded (non-sampler kinds, or samplers before a file is dragged in). Scoped to the channel opened by the most-recent `0x40`. |
| `0xC7` | DATA (varint + bytes) | FL version (ASCII) | Null-terminated ASCII | `"25.2.4.4960\0"`, 12 bytes on FL 25.2.4. Duplicated by the UTF-16 banner at `0xC0` — the two strings serve different consumers. |
| `0xCB` | DATA (varint + bytes) | Channel/slot name (shared) | Null-terminated UTF-16LE | **Scope-sensitive.** In channel scope (after `0x40`, before any `0x62`) it's the channel name, e.g. `"Sampler"` / `"Kick"` / `"SerumTest"`. In slot scope (after `0x62`) it's the hosted plugin's display name, e.g. `"Fruity Parametric EQ 2"`. Walkers must track the current scope to attribute correctly. |
| `0xCD` | DATA (varint + bytes) | TimeMarker name | Null-terminated UTF-16LE | User-set marker label. Scoped to the most-recently-announced time-marker (via `0x94`). |
| `0xCF` | DATA (varint + bytes) | Project Artists | UTF-16LE string | Empty (2-byte null placeholder) on every committed fixture. **Not** the pattern-controllers opcode — an early mis-reading had the TS parser incorrectly pointing here until the parity harness caught it. Pattern controllers live at `0xDF`. |
| `0xDF` | DATA (varint + bytes) | Pattern controllers | Dense array of 12-byte records | Record layout: `uint32 position`, 2 reserved bytes, `uint8 channel`, `uint8 flags`, `float32 value`. Carries per-pattern keyframe automation. TS parser had this on `0xCF` until the parity harness caught the mix-up. |
| `0xCC` | DATA (varint + bytes) | Mixer insert name | Null-terminated UTF-16LE | User-assigned name of the currently-pending insert (the one being accumulated until the next `0x93`). Absent when the user hasn't renamed the insert (master and default inserts are unnamed). Example: `"Drums"` on `base_one_insert.flp`. Distinct opcode from `0xCB`, so no scope ambiguity. |
| `0xE1` | DATA (varint + bytes) | MixerParams project-wide blob | Dense array of 12-byte records | One large blob per project (6924 B = 577 records on `base_empty.flp`). Each record: `4 reserved + uint8 id + uint8 reserved + uint16 channel_data + int32 msg`. `insertIdx = (channel_data >> 6) & 0x7F`, `slotIdx = channel_data & 0x3F`. IDs: `0=SlotEnabled, 1=SlotMix, 64..191=RouteVol, 192=Volume, 193=Pan, 194=StereoSeparation, 208..210=EQ gains, 216..218=EQ freqs, 224..226=EQ Qs`. **Attribution is complete**: `buildMixerInserts` walks every record and writes `MixerInsert.{pan, volume, stereoSeparation}` (ids 192/193/194) and `MixerSlot.{enabled, mix}` (ids 0/1), dropping records whose `insertIdx` falls outside the visible-insert range (FL pre-allocates latent insert positions like 53, 64..80 that never surface via `0x93`). Presentation layer keeps `slot.enabled: true` to match a quirk of the reference Python adapter (it can't read the SlotEnabled bit out of the slot's params record); real bit is preserved internally. |
| `0xEC` | DATA (varint + bytes) | Insert flags bitmask (FL 25 relocation) | 12-byte fixed record | FL 25 relocated this opcode from the pre-FL-25 `0xDC` to `0xEC` — fourth FL 25 relocation (joining 0xEE track data, 0xE0 pattern notes, 0xDB channel Levels). Payload: 4 reserved + `uint32 flags` (at offset 4) + 4 reserved. Bit positions: `0=PolarityReversed, 1=SwapLeftRight, 2=EnableEffects, 3=Enabled, 4=DisableThreadedProcessing, 6=DockMiddle, 7=DockRight, 10=SeparatorShown, 11=Locked, 12=Solo, 15=AudioTrack`. Master + insert 17 default to `0x0C` (EnableEffects+Enabled); inserts 1..16 default to `0x4C` (+DockMiddle). |
| `0x0F` | BYTE (u8) | Channel IsZipped | bool | FL only emits this when the channel is collapsed / minimized in the rack — **absence ≡ `false`**. Surfaced as `Channel.zipped` for future diff use; not in Python's `flp-info` JSON output. |
| `0x0C` | BYTE (u8) | Project main volume (legacy) | uint8 | Legacy master-volume opcode — FL 25 no longer emits it. Corpus scan (85 files) shows zero occurrences. Decoder retained for pre-FL-25 fixtures; surfaced internally as `metadata.mainVolume`. Python's `flp-info` always emits `main_volume: null` regardless of presence. |
| `0x11` | BYTE (u8) | Project time-signature numerator | uint8 | Typical values 3 or 4. Decoded into `metadata.timeSignatureNumerator`. Python's `flp-info` always emits `time_signature: null` (its adapter never populates the field); presentation layer matches the null. |
| `0x12` | BYTE (u8) | Project time-signature denominator | uint8 | Decoded into `metadata.timeSignatureDenominator`. |
| `0x17` | BYTE (u8) | Project pan law | uint8 | `0 = Circular` (default), `2 = Triangular`. Non-default values observed on a handful of corpus files. Decoded into `metadata.panLaw`. Python's `flp-info` hardcodes `pan_law: 0` regardless of the event's value, so presentation layer matches the hardcoded `0` for Pass 2 parity. |
| `0xE7` | DATA (varint + bytes) | Insert routing bit-stream | Dense byte array (bool-per-byte) | FL emits one or more of these per project. **Not a per-insert routing matrix** — the bits are paired with MixerParams `RouteVolStart` records (id ≥ 64) by index. Collected at project level as `FLPProject.insertRouting: boolean[]` in stream order. Python's `flp-info` always emits `routes_to: []` per insert (a known limitation of the reference adapter); TS presentation layer matches the empty output. |
| `0xEE` | DATA (varint + bytes) | Per-track data blob | 70-byte binary blob | Descriptor for one playlist track within the current arrangement. FL 25 emits these in large fixed batches (500 per arrangement on a base project) regardless of whether the tracks carry clips. Count equals the arrangement's track count. Inner structure is TBD — carried as an opaque `Uint8Array` by the skeleton parser. |
| `0xF1` | DATA (varint + bytes) | Arrangement name | Null-terminated UTF-16LE | User-assigned or default name (`"Arrangement"` on fresh FL 25 saves). Scoped to the arrangement most recently announced by `0x63`. |

### 3.2 Observed opcodes (parser handles, semantics unverified)

These appear in the committed fixtures and the parser decodes them
without error, but the semantic interpretation of their payloads is
not yet confirmed by this project's own RE work.

Representative samples from `base_empty.flp` (full histogram in the
parser's debug output):

| Opcode | Kind   | Observed value(s)                         | Notes |
|--------|--------|-------------------------------------------|-------|
| `0x14`–`0x33` | BYTE   | mostly 0 or 1                            | Project-level toggles (loop mode, pan law, etc.). |
| `0x2B` | BYTE   | `0` × 500                                 | Per-track metadata flag; 500 matches FL 25's arrangement track count. |
| `0x45`–`0x68` | WORD   | Various 16-bit values                    | Project-level parameters — to be mapped individually. |
| `0x62` | WORD   | `0` × 180                                 | Per-insert flag. |
| `0x80`–`0xBF` | DWORD  | Various 32-bit values                    | Includes build number (`0x9F`) and others TBD. `0xAC` is overridden to `byte3` (see §2.2). |
| `0xC0` | DATA   | UTF-16 banner; or larger opaque blob      | First `0xC0` in FL 25 minimal saves is the version banner (§3.1). Larger `0xC0` payloads — documented by PyFLP as a compound project-properties blob — remain undecoded; planned in Phase 3.3. |
| `0xC7` | DATA   | 12-byte ASCII                             | FL version (above). |
| `0xD5` | DATA   | Variable (354 B for EQ2, up to ~16 KB for Serum) | Plugin state blob. One event per plugin instance. Inner format is plugin-specific. The first 4 bytes of a VST-hosting `0xD5` payload encode an FL-serialization version marker; catalog lives in `fl25-event-format.md`. |
| `0xE1` | DATA   | 6924-byte blob on `base_empty.flp`        | Mixer parameter packing. Layout is sparse on FL 25 (some insert indices empty); full decoding planned in Phase 3.3. |
| `0xEE` | DATA   | 70-byte blob × 500                        | Per-arrangement-track descriptor. |

### 3.3 Unknown opcodes

The parser treats all remaining opcodes as opaque (byte-range rule +
FL25 overrides), carrying their raw payload bytes through as
`Uint8Array`. This is sufficient for round-trip fidelity. Semantic
interpretation grows event-by-event as needs arise.

### 3.4 Wrapper identity records → hosting format

A `0xD5` blob for a `"Fruity Wrapper"` plugin is an id/length/value
record stream (§3.2). Identity records identify the hosted binary, and
they **can coexist** — real VST2 plugins often carry both `51` and `52`.
Precedence is `58` > `51` > `52`:

| Record id | Meaning | Hosting format |
|-----------|---------|----------------|
| `58` | CLAP plugin id, UTF-8 (e.g. `com.FabFilter.Pro-Q.4`) | `clap` |
| `51` | VST2 four-character id, UTF-8 | `vst2` |
| `52` | VST3 class GUID, 16 raw bytes | `vst3` |

Record `52` is shared by non-VST3 hosts, so its presence alone is not
enough. Two shapes must be handled:

- **All-zero `51`** — Audio Units and other non-VST2 hosts write four
  zero bytes here. Treat it as "no VST2 identity" and fall through to `52`.
- **`52` without a path record (`55`)** — this is the Audio Unit shape.
  AU plugins carry a component triple (e.g. `aufx`/`Fclp`) in `52` and no
  path, whereas every VST3 instance carries a `.vst3` path. Note the bytes
  themselves are not a reliable signal: real VST3 ids are often printable
  ASCII too (`XTSVsfsXerum` for Serum), so byte shape cannot be used.

When no identity is confirmed, `format` stays **undefined** rather than
guessing. AU support (`format: "au"`) is deliberately deferred until it is
confirmed against FL saves.

The 4-byte `type` header is **not** the discriminator: FL 26 writes `12`
for VST2, VST3 and CLAP alike. Verified on 66 CLAP + 67 VST3 + 6 VST2
instances spanning FL 26.1.3 and 26.1.6 saves; an instance carrying both
`52` and `58` is treated as CLAP (the 58 id is authoritative).

CLAP and VST3 builds of the same product share an id-independent state
payload, so a CLAP → VST3 swap keeps parameter data — that is why flpdiff
labels the two formats separately in plugin-swap messages rather than
reporting an unrelated-plugin replacement.

---

## 4. Version identification

Three different opcodes carry version information; together they pin
down the writing FL version with high confidence:

1. **`0x9F` (confirmed)** — FL build number as `uint32 LE`. For FL 25.2.4
   this is `4960`.
2. **`0xC7` (confirmed)** — ASCII version string, null-terminated.
   `"25.2.4.4960"` on FL 25.2.4.
3. **`0xC0` (confirmed, first occurrence)** — UTF-16LE null-terminated
   banner, e.g. `"FL Studio 25.2.4.4960.4960"`.

For tooling that needs a canonical version tag, prefer the ASCII string
at `0xC7` (shortest, stable, parseable). The UTF-16 banner at `0xC0`
is human-readable and suitable for display.

Additionally, the first byte of a `0xD5` VST-hosting payload is an
FL-serialization marker correlated with FL version — see
`fl25-event-format.md` for the catalog (FL 9 = 6, FL 20.5 = 9,
FL 21.1 = 10, FL 24.1 = 11, FL 25.2 = 12).

---

## 5. Parsing algorithm (reference)

```
function parse(bytes):
    read magic "FLhd", assert
    read header_length, assert == 6
    read format, n_channels, ppq
    read magic "FLdt", assert
    read data_len
    data_end = cursor + data_len
    events = []
    while cursor < data_end:
        opcode = read uint8
        if opcode in FL25_OVERRIDES:
            payload = read per override rule (e.g. byte3 = 3 raw bytes)
            events.push(blob event)
        elif opcode < 0x40:
            events.push(u8 event with value = read uint8)
        elif opcode < 0x80:
            events.push(u16 event with value = read uint16 LE)
        elif opcode < 0xC0:
            events.push(u32 event with value = read uint32 LE)
        else:
            len = read varint (LEB128)
            payload = read len bytes
            events.push(blob event)
    return { header, events }
```

---

## 6. What this spec does not cover

- **Payload semantics for most events.** The catalog above is a
  starting set, not complete. Most events' internal structure will be
  documented as they are decoded in Phases 3.3 onward.
- **Compound blobs.** `0xC0` and similar compound events contain nested
  event streams. Inner structure is separate from this spec.
- **Plugin state (`0xD5`).** Each plugin's byte layout is effectively
  its own format. Decoders live in per-plugin modules, not here.
- **Automation envelopes (PAHDSR per-sampler).** Parametric, not
  keyframe-based. Out of scope for the top-level event stream.
- **Write path.** This spec focuses on reading. FLP writing is
  non-goal for flpdiff's v0.1 and for Phase 3 broadly.

---

## Clean-room boundary

This specification was written from (a) direct byte inspection of
committed fixtures, (b) `fl25-event-format.md` (itself sourced from
harness sweeps), and (c) running the shipping FL Studio 25.2.4
application.

No code was copied from any GPL FLP library. Cross-checks against
existing GPL override tables were used to confirm format facts
(opcode → size-rule mappings, e.g. the FL 25 deviations). Those
checks are for **format facts**, not code or structure; the
implementation in this repo is independently written and uses a
different data model, different naming, and a different control flow.

Future additions to this spec should follow the same pattern:
- Observe bytes directly via harness or hex inspection
- Confirm semantics by cross-referencing multiple independent saves
  (value sweeps, same value / different value, different FL versions)
- Cite only format facts, never specific code, class names, or
  data-structure shapes from GPL sources
- If a GPL source is consulted for a format fact, note the cross-check
  inline, as above

---

## Change log

- **2026-04-18** — Initial version. Covers file envelope, 4-bucket
  opcode-range rule, `utf16_zterm` FL 25 override for `0x36`, and
  confirmed opcodes `0x9C` / `0x9F` / `0xC7` / `0x36`. Observed
  opcodes listed for orientation.
- **2026-05-02** — Issue #1 (Holzchopf) corrected the FL 25 banner
  classification. The override is now `byte3` for `0xAC` (3-byte
  payload) instead of `utf16_zterm` for `0x36`; the version banner
  is a standard `0xC0` TEXT event (varint-prefixed UTF-16LE).
- **2026-04-18** (later) — Added `0x40` (new-channel marker) and
  `0x15` (channel type) to the confirmed catalog. Channel-kind
  value table (0/2/3/4/5) documented. Boundary rule captured:
  events between two `0x40`s belong to the first channel.
- **2026-04-18** (later still) — Added `0xC4` (channel sample path,
  UTF-16LE null-terminated in a DATA blob) after oracle parity
  with Python's `flp-info` on the two sample-bearing fixtures.
- **2026-04-18** (evening) — Added `0x62` (slot boundary, slot
  index u16) and `0xCB` (shared channel/slot name, UTF-16LE in
  a DATA blob). First **scope-sensitive** opcode: attribution of
  `0xCB` depends on whether the walker is currently inside a
  channel or a mixer slot. Critical on `base_one_insert.flp`,
  where naïve "first 0xCB per channel" would steal the plugin
  name.
- **2026-04-18** (night) — Added `0x93` (insert close boundary +
  output routing) and `0xCC` (insert name). Insert walker counts
  `0x93` to derive the active-insert count (18 on every FL 25
  base fixture, matching Python's `flp-info`). `0xCC` attribution
  is unambiguous — separate opcode from `0xCB` — so insert names
  don't need the scope machinery that channel/slot names do.
- **2026-04-18** (late night) — Added `0x41` (pattern identity
  marker, fires twice per pattern) and `0xC1` (pattern name).
  Pattern walker dedups `0x41` by id rather than treating each
  occurrence as a new entity — critical, since a single pattern
  always produces two `0x41` events in the stream.
- **2026-04-18** (even later) — Added `0x63` (arrangement identity
  marker, uint16 id), `0xF1` (arrangement name), and `0xEE`
  (per-track data blob). Arrangement walker counts `0xEE` events
  within each arrangement's scope to derive the track count (500
  on every FL 25 base fixture, matching Python's `flp-info`).
  Note: `0xEE` is where FL 25 carries per-track data; older FL
  versions used `0xDE`, which does not appear in FL 25 saves.
- **2026-04-19** — Phase 3.3.5 mixer-slot plugin metadata. Revised
  the `0x62` semantics: it's a slot CLOSER, not an opener. Plugin
  events (0xCB display name, 0xD5 state, etc.) fire BEFORE the
  `0x62` that carries that slot's index. FL emits 10 × `0x62` per
  insert (slots 0..9), even for empty slots. Mixer walker now
  accumulates a `pendingSlot` and pushes it to the insert's
  slots[] on each `0x62`, using the `0x62` value as the slot index.
- **2026-04-20** — Added insert-level opcodes beyond Name:
  `0x95` (color, RGBA uint32), `0x5F` (icon id, int16), `0x9A`
  (audio input, int32 with `-1` sentinel), and routing via the
  existing `0x93` event's value (also int32 with `-1` or
  "self-index" sentinels). None fire with non-default values on
  the 5 current fixtures — all handlers are in place and
  regression-tested, activating automatically on future fixtures
  that exercise mixer routing.
- **2026-04-19** (end of day) — Added `0xDB` channel Levels
  decoder. One 24-byte blob per channel with `int32 pan`,
  `uint32 volume`, `int32 pitch_shift`, `uint32 filter_mod_x/y`,
  `uint32 filter_type`. Raw integer storage (no float
  normalization) — callers divide by 12800 for volume or 6400 for
  pan to match Python flp-info's normalization. All 5 current
  fixtures have identical default Levels (pan 6400, volume 10000,
  etc.) on every channel.
- **2026-04-19** (even later still) — Added `0xE9` arrangement
  playlist clip decoder. Dense array of 60-byte records on FL 21+
  (with a 32-byte fallback for older saves). All 5 current
  fixtures have 0 clips and don't emit `0xE9` at all — the walker
  handles this natively (absence = empty playlist). Decoder is
  unit-tested via crafted payload; awaits a clip-bearing fixture
  for end-to-end oracle. **Correction (same day, via parity
  harness):** initial commit used `0xD9` by mistake. The 5 public
  fixtures have no clips so the oracle didn't catch it; the first
  real-corpus run found every local FL 21+ file reporting
  `clips_total=0`. Fix: single-byte constant change in
  `project-builder.ts`.
- **2026-05-15** — `0xE9` record size is **80 bytes on FL 25.x**,
  not 60. The previous 60-byte assumption (derived from FL 24
  saves in `tests/corpus/local/`) held for read-only parity but
  caused playlist-clip generation via `addClip` to render
  zero-length clips and crash FL on playback. Truth fixture
  `/tmp/fl_truth_8clips.flp` (FL 25.2.5 hand-saved with 8 pattern
  clips on 2 tracks) gives 640 bytes / 8 = 80 bytes per record.
  The extra 20 bytes vs FL 24: trailing zero-padded region grows
  from 28 to 48, and the `1.0` scale field is a `float64` at
  offset 64 (FL 24 had it as `float32` somewhere in the smaller
  tail). Decoder + encoder now version-aware:
  `clipRecordSizeFor(meta.version.major)` returns 80/60/32 and
  `decodeClips(payload, preferredRecordSize)` threads it through.
  Auto-detect tries 80 → 60 → 32 when version is missing.
  Disambiguation matters at sizes divisible by both 60 and 80
  (multiples of 240). Fix: `flpdiff 67c618a`.
- **2026-04-19** (later still) — Added `0xE0` pattern notes
  decoder. First musical-content primitive the parser decodes.
  24-byte fixed-record stream; each record is a full Note
  (position, key, length, velocity, channel-iid, fine-pitch,
  pan, release, mod-x/y). **Second FL 25 opcode relocation
  observed**: pre-FL-25 saves emit notes at `0xD0`, FL 25 at
  `0xE0`. Validated against Python `flp-info` on
  `base_one_pattern.flp` — the single 909-Kick note decodes
  exactly.
- **2026-04-19** (later) — Added `0x80` (channel/plugin color,
  uint32 LE). RGBA bytes in LE order `[R, G, B, A]`. FL defaults
  freshly-created sampler channels to `0x00484541` (gray).
  `base_one_channel`'s second channel gets `0x006a655c` (a lighter
  shade). Channel walker attributes 0x80 only in channel scope so
  the same opcode in mixer-slot scope doesn't bleed across.
- **2026-04-19** (late) — Added `0xD5` VST-wrapper decoding. When
  the hosting entity's `internalName === "Fruity Wrapper"`, the
  0xD5 payload is parsed as a record stream to extract the VST
  display name (id=54), vendor (id=56), path (id=55), and FourCC
  (id=51). `base_one_serum.flp` now surfaces
  `channels[1].plugin.name === "Serum"` and `vendor === "Xfer Records"`
  instead of just the generic wrapper label. Native-plugin `0xD5`
  payloads (e.g. Fruity EQ 2) are left opaque — the record-stream
  shape does not apply to them.
- **2026-12-05** — Added wrapper record **58 = CLAP plugin id**, and
  derive the hosting format from which identity record is present
  (58 → CLAP, 52 → VST3, 51 → VST2). Corrects a wrong earlier
  assumption that the `type` header discriminates formats: on FL 26 it
  is `12` for all three, so only the record ids are reliable. Verified
  on 66 CLAP + 67 VST3 + 6 VST2 instances across FL 26.1.3 / 26.1.6
  saves; committed fixture `tests/corpus/re_base/fl26/clap_one_proq4.flp`
  covers a single CLAP slot. Diff output now names CLAP explicitly so a
  CLAP ↔ VST3 migration of the same product does not read as swapping to
  an unrelated plugin.

### Parity-harness corrections — 2026-04-19 (end of day)

Ran `tools/parity/run_parity.py` against `tests/corpus/local/` (85
files, FL 9 through FL 25). The 5 public FL 25 fixtures had hidden
the following errors because they don't exercise the code paths.
All fixed in-place; see `README.md` parity section for the full
table.

1. **`0xD9 → 0xE9` Playlist opcode.** Hex/decimal confusion — the
   canonical offset is `DATA + 25 = 0xE9` (208 + 25), not `0xD9`.
2. **`0xCF → 0xDF` Controllers opcode.** Same class of error —
   pattern controllers live at `DATA + 15 = 0xDF`. `0xCF` is the
   TEXT-range project-artists event, completely unrelated.
3. **Playlist clip filter.** Clips with `track_rvidx > 499` or
   referring to non-existent channels/patterns are FL's
   uninitialised-slot garbage; the reference parser drops them at
   the track-assignment level. TS now does the same in
   `buildArrangements`.
4. **Sampler reclassification.** `channel-type enum = Instrument (4)` is
   FL's placeholder for sample-loaded audio clips as well as for real
   VST instrument channels. Flip to Sampler when the channel has
   BOTH a sample path AND an emitted (even empty) plugin
   internal-name event AND the internal-name value is falsy.
5. **`hasPlugin` on mixer slots.** Plugin presence keys off `0xD5`
   (plugin-state) presence, not `0xCB` (display name). Slots with
   native plugins often have `0xD5` without a user-set display
   name; TS now tracks both signals separately on `MixerSlot`.
6. **Legacy tempo fallback.** Pre-FL-3.4.0 files emit `0x42`
   (coarse, uint16 integer BPM) and optional `0x5D` (fine, uint16
   milli-BPM remainder) instead of the unified `0x9C`. `getTempo`
   walks modern → coarse → fine.
7. **UTF-16LE 1-byte payloads → "".** FL 9's legacy mixer layout
   emits 1-byte `0x00` placeholders on `0xCC` insert-name events on
   every insert (105 of them, as a layout artifact).
   `decodeUtf16LeBytes` now short-circuits `bytes.length < 2` to
   return "" rather than a U+FFFD replacement character;
   downstream `length > 0` guards drop the placeholder.
8. **FL 9 1-slot-per-insert layout.** FL 9 doesn't emit `0x62`
   slot-index events at all; plugin events (0xC9/0xCB/0xD5) fire
   directly between `0xCC` and `0x93` with no per-slot divider.
   The reference parser's slot-divide step still yields a single
   catch-all slot when no divider fires; TS now pushes
   `pendingSlot` at insert-close (`0x93`) when it carries any
   plugin signal.
9. **Channel scope exits on mixer-section opcodes.** Without this,
   a stray `0xC9` fired inside the mixer section (between last `0x40`
   and first `0x62`) was wrongly attributed to the last channel as
   a phantom `plugin.internalName`. The channel walker now exits
   channel scope on any of `0x93` / `0xCC` / `0xEC`.
10. **Reclassification requires `0xC9` event present** (not just
    "plugin undefined"). The rule is explicit: sample-path AND
    internal-name events both PRESENT — even empty.
    `sawPluginEvent: Set<number>` tracks `0xC9` emissions; the
    reclassifier gates on membership.
11. **First-separator swallow in `0x62` slot divide.** The last 44
    mismatches (all `filled_slots` overcount on FL 20-25) turned
    out to be a single attribution bug. The slot-divide step
    treats the FIRST separator specially: it flips an
    "already-seen" flag but does NOT yield a group. Events
    accumulated before AND after the first `0x62` all belong to
    slot 0 (the first yielded group ends at the SECOND separator).
    TS used to push on every `0x62`, so `0xD5` events that
    straddled the first `0x62` got split across two slots — a
    phantom unnamed extra slot whenever slot 0 had >1
    plugin-state event. Fix: per-insert `firstSlotSeen` flag;
    first `0x62` marks seen without pushing; subsequent `0x62`
    close the current slot and open the next; final slot flushes
    at `0x93`.

Parity sweep after all eleven: **85/85 MATCH**. Every FL version
(9, 11, 12, 20, 21, 24, 25) at 100% across all 85 local corpus
files. Pass 1 (counts-and-kinds) closed.

### Phase 3.3 depth — 2026-04-19 (late session)

Six additional opcodes decoded as **TS-internal enrichment** (not
surfaced in Python's `flp-info` JSON, so Pass 2 parity is
unaffected — the data is preserved for future Phase 3.4 diff use):

- `0x0F` Channel **is-zipped** (u8 bool) — absence ≡ false. Closed
  the "muted-state" investigation in the process: there is no
  channel-muted opcode at all; Python's `Channel.muted`
  defaults to False; TS matches by construction (the `0x00`
  is-enabled flag is the sole audibility signal).
- Note `flags & 0x08` → **slide** derived bit. The sole
  catalogued flag bit. Raw `flags` kept alongside for round-trip
  fidelity and future bit additions.
- `0x0C` **legacy main volume** (u8, FL 25 no longer emits) —
  decoder retained for pre-FL-25 fixtures; `metadata.mainVolume`.
- `0x11` / `0x12` **time-signature numerator / denominator**
  (u8, u8) — decoded into `metadata.timeSignature{Numerator,
  Denominator}`. Corrected an earlier "0xC0 compound blob"
  misdiagnosis — these are direct u8 events in the project
  header, not nested in a compound payload.
- `0x17` **pan law** (u8, 0=Circular, 2=Triangular). Non-default
  values observed on several corpus files.
- `0xE7` **insert routing** (`DATA + 27`) — collected as a
  project-level `boolean[]` stream on `FLPProject.insertRouting`.
  Not a per-insert routing matrix; the bits are paired with
  MixerParams `RouteVolStart` records (id ≥ 64) by index. Current
  consumer keeps this as an unprojected stream (per-insert
  pairing is deferred pending a use case, and Python's
  `routes_to: []` output doesn't force the projection).

Also documented: **MixerParams attribution is complete** — the
`channel_data = (insertIdx << 6) | slotIdx` formula writes
`MixerInsert.{pan, volume, stereoSeparation}` and
`MixerSlot.{enabled, mix}` on every insert that falls inside the
visible range. The earlier "attribution pending sparse→visible
mapping" note was stale; verified on 4 real corpus files.

Parity after this batch: Pass 1 **85/85**, Pass 2 **83/85** —
both unchanged. bun test 182/182 (+16 tests from new oracles).

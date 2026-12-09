# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] — 2026-12-09

### Added

- CLAP plugin support. Thanks to @AkiroMusic ([#3](https://github.com/dawhubapp/flpdiff/pull/3)). Wrapper record `58` carries a CLAP plugin id; it is now
  decoded and exposed as `format: "clap"` on channel/slot plugins and in
  `info --format json`. The hosting format is inferred from which identity
  record the wrapper carries (`58` → CLAP, `51` → VST2, `52` → VST3); the
  `type` header is not a discriminator because FL 26 writes `12` for all
  three. Records `51` and `52` can coexist on real VST2 plugins, so the
  precedence is `58` > `51` > `52`.
- Diff output reports a format change on the same-name branch, so migrating a
  plugin from CLAP to VST3 is no longer reported as "No changes". Diff labels
  also name CLAP explicitly.

### Fixed

- All-zero FourCC values (written by Audio Units and other non-VST2 hosts) are
  treated as absent, and a record `52` without a plugin-path record is not
  treated as VST3 — that combination is the Audio Unit shape. When no identity
  is confirmed, `format` stays undefined rather than guessing.

### Changed

- `@dawhub/flp-parser` (0.1.1) and `@dawhub/flpdiff` (0.3.0) depend on
  `flpdiff >=0.2.0 <1.0.0` instead of `^0.2.0`, which in 0.x stopped at 0.2.x.
  They only re-export flpdiff, so they now pick up new 0.x releases without a
  bump of their own.

## [0.2.1] — 2026-12-09

### Added

- `@dawhub/flpdiff`, flpdiff under the `@dawhub` scope (`packages/flpdiff/`): it
  depends on `flpdiff`, re-exports it and has the same `flpdiff` command, so
  `npx @dawhub/flpdiff a.flp b.flp` works. The release workflow publishes it, like
  `@dawhub/flp-parser`, whenever its version is new.

### Changed

- `typescript` is a dev dependency now, not a peer dependency. npm 7+ installs
  peer dependencies, so `npm install flpdiff` no longer pulls in TypeScript (about
  20 MB); nothing in flpdiff loads it at runtime.

## [0.2.0] — 2026-12-04

### Added

- Node support: flpdiff now ships a JavaScript build (`dist/`, JS + `.d.ts`) next to
  its TypeScript source, so Node ≥ 22 can import it (`engines.node >=22`). Bun keeps
  resolving `src/*.ts` through a `bun` export condition.
- FL Studio 26 projects: playlists with 88-byte clip records are read and written.
- Mixer routing is read from the per-insert route array, with send levels and
  sidechain-only routes.
- Automation clips: `info` names what each one automates, and points carry exact ticks.

### Changed

- The npm `flpdiff` command is now `dist/bin.js` with `#!/usr/bin/env node`
  (it was `src/cli.ts` with a Bun shebang), so it runs anywhere Node 22+ is
  installed, Windows shims included. `bunx flpdiff` still works on machines
  with only Bun; a global `bun install -g flpdiff` without Node needs
  `bunx flpdiff` or Node 22+. `flpdiff git-setup` on a Bun-only machine writes
  the driver as `<bun> <…/dist/bin.js>`, and `git-verify` checks that form.
- `info --format json`: effect slots report their real on/off state (it was
  always `true`) and gain a `mix` field (dry/wet, 1.0 = fully wet).

### Added (library)

- Subpath exports for library consumers (the flstudio-mcp server):
  `flpdiff/mutations`, `flpdiff/mutations/automation`, `flpdiff/presentation/flp-info`,
  `flpdiff/reorganize`, `flpdiff/summary`, `flpdiff/fl-paths`, `flpdiff/model/*`,
  `flpdiff/parser/*`. Each also has a `default` entry, so `require("flpdiff")`
  works in Node 22.12+ (Node can `require()` ES modules).
- `@dawhub/flp-parser` (not yet on npm) now ships `index.js` + `index.d.ts`
  instead of `index.ts`, so it imports under Node 22+ as well as Bun. Before
  publishing it, its `flpdiff` dependency moves from `file:../..` to
  `^0.2.0` (0.1.3 was never published; its changes ship in 0.2.0).
- Mutations (`flpdiff/mutations`, `flpdiff/mutations/automation`): insert volume
  (in dB, on FL's measured fader curve), pan and routing; send levels and
  sidechain-only routes; effect slot mix and on/off; automation clip writers; a
  donor effect slot copied by its internal name, optionally at FL's defaults.

### Fixed

- FL 26 playlists were read as 32-byte clip records, inventing hundreds of
  zero-length clips ([#2](https://github.com/dawhubapp/flpdiff/issues/2)). Clip
  records are now read at 88 bytes, and a playlist whose records fit no known
  layout fails the parse with an `FLPParseError` pointing at the event, instead of
  being decoded at whatever size happens to divide it.
- Playlists of pre-FL 20 projects are read, and clips map to the right tracks on
  199-track FL 12.5 playlists. Playlist track numbering follows the FL version, and
  the clip record size is taken from the records themselves.
- Mixer: records map to inserts the way FL does (master last), parameters land on
  the right insert on FL 25, destinations are right on FL 24.2+, and the record
  layout and channel routing match what FL 26 reads.
- Effect slots are numbered the way FL does.
- Legacy ASCII text from old `.fst` presets is re-encoded as UTF-16 for modern
  projects.
- FL factory data is looked up in the newest installed FL Studio.

## [0.1.3] — 2026-07-04

Never published to npm; these changes first ship in 0.2.0.

### Added

- `@dawhub/flp-parser` façade package under `packages/flp-parser/` —
  re-exports the `flpdiff/parser` surface for standalone npm
  discoverability. **Publisher note:** its `flpdiff` dependency is
  `file:../..` for local dev (bun cannot resolve the workspace root
  by name via `workspace:*`) and MUST be switched to a real semver
  range (e.g. `^0.1.3`, once that version is on npm) before running
  `bun publish` in `packages/flp-parser/`. (Still pending as of this
  release — see the publish checklist in
  `docs/launch/2026-w1-parser.md`.)

### Fixed

- `0xE9` playlist clip-record size on FL 25.x is **80 bytes**, not
  60. The previous 60-byte assumption (correct for FL 21–24.x) made
  `addClip` emit malformed records that FL parsed with the wrong
  stride — playlist clips rendered with zero length and FL crashed
  on playback. Decoder (`decodeClips`) and parser
  (`buildArrangements`) are now version-aware via
  `clipRecordSizeFor(meta.version.major)`; encoder
  (`encodeClipRecord`) writes 80-byte records unconditionally
  (v1 targets FL 25 only). `removeClip` / `moveClip` accept
  80 / 60 / 32 record sizes so older corpora keep round-tripping
  for read-only diffs.
- Pattern notes (`0xE0`) inside `setPatternNotes` are now sorted
  by position then channel before encoding. FL's renderer plays
  only the last note per channel when the position stream goes
  backwards — multi-channel drum patterns (kick on iid=0, snare
  on iid=1, hat on iid=2) were silently losing every note but the
  last when notes were appended per-channel.

## [0.1.2] — 2026-04-27

### Fixed

- `flpdiff --version` now reports the actual package version. Prior
  releases returned a hardcoded `0.1.0` regardless of the installed
  version because the CLI's `VERSION` constant was inlined. The CLI
  now reads it from `package.json` at startup, so future bumps stay
  in sync automatically.

## [0.1.1] — 2026-04-27

### Changed

- npm package description tightened. No code changes from 0.1.0;
  this version refreshes the registry metadata.

## [0.1.0] — 2026-04-20

Initial public release.

### Added

- **Clean-room FLP parser** for FL Studio `.flp` project files.
  Written in TypeScript from direct byte inspection + published format
  knowledge. Covers FL Studio 9 through 25 (latest).
- **`flpdiff A.flp B.flp`** — semantic diff CLI with text output
  (default), verbose mode, and structured `DiffResult` under the hood.
  Exit codes 0 (identical) / 1 (differences) / 2 (error).
- **`flpdiff info FILE [--format text|json|canonical]`** — single-file
  inspection. `json` format is the full project structure; `canonical`
  is a deterministic line-oriented dump (used by git textconv).
- **Git integration**:
  - `flpdiff git-setup [--global] [--textconv] [--lfs]` — configures
    `.gitattributes` + git config so `git diff *.flp` produces semantic
    output. Works with Git LFS. Verifies the config landed before
    exiting; `FAILED` status + stderr exit-2 on silent-failure modes.
  - `flpdiff git-verify` — diagnose the current repo's setup (inside
    a git repo? attributes rule present? driver configured? binary
    resolves and runs?). Useful after moving the binary, changing
    PATH, or when `git diff` gives unexpected empty output.
  - `flpdiff git-driver` — external-diff protocol entry (invoked by
    git, not directly by users).
- **Clip-collapse grouping**: when a user nudges / duplicates /
  reshapes a run of 3+ same-ref clips on one playlist track, the diff
  renders one summary line per group instead of N near-identical lines.
  Three collapse types: move (uniform shift), bulk (add/remove run),
  modify (length/muted at fixed position). Each group keeps the
  per-clip changes around for JSON consumers + `--verbose`.
- **Per-note diff** inside patterns with musical-unit shift labels
  ("C5 on channel 1 moved 1/2 beat later") and automatic bucket
  summarisation at > 10 notes per pattern.
- **Automation-curve diff** on automation-clip channels + pattern
  controllers: per-keyframe add / remove / modify changes in
  timeline order.
- **Plugin identity**: VST vs native distinction, vendor extraction,
  swap labels (`Plugin swapped in slot 2: 'Serum' (Xfer Records, VST)
  → Fruity DX10`).
- **Standalone binaries** for darwin-arm64, darwin-x64, linux-x64,
  linux-arm64, windows-x64 — no runtime required on the target machine.

### Parity with reference Python `flpdiff`

This TypeScript implementation was developed alongside a Python
reference to validate its output. Validation results on an 85-file
personal corpus spanning FL 9 through 25:

- **Counts-and-kinds shape**: 85 / 85 identical across every FL version.
- **Full `flp-info --format=json` byte-for-byte**: 83 / 85 (one VST
  wrapper edge case where TS is intentionally more faithful; one file
  the reference Python tool cannot parse).
- **Rendered diff text vs reference**: MD5-identical output on 5 of 6
  real-world diff pairs; the 6th is the same VST-vendor edge case.

[Unreleased]: https://github.com/dawhubapp/flpdiff/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/dawhubapp/flpdiff/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/dawhubapp/flpdiff/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/dawhubapp/flpdiff/compare/v0.1.2...v0.2.0
[0.1.3]: https://github.com/dawhubapp/flpdiff/compare/v0.1.2...c225d4f
[0.1.2]: https://github.com/dawhubapp/flpdiff/releases/tag/v0.1.2
[0.1.1]: https://github.com/dawhubapp/flpdiff/releases/tag/v0.1.1
[0.1.0]: https://github.com/dawhubapp/flpdiff/releases/tag/v0.1.0

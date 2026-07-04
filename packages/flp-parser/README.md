# @dawhub/flp-parser

FLP parser & serializer for TypeScript

Read and write FL Studio `.flp` project files without FL Studio, without
Python, and without reverse-engineering the format yourself.

- Full event model — every FLP event, decoded into typed structures
  (channels, mixer inserts, patterns, arrangements, plugin data).
- Write-side serializer with a bit-exact `parse → serialize → parse`
  round-trip, verified on 104/104 corpus FLPs (19 public fixtures + 85
  real producer projects) — not just synthetic fixtures.
- Covers the FL Studio 12–25 event format, the same range `flpdiff`
  itself tracks in the wild.
- Zero runtime dependencies beyond the flpdiff engine itself.

## Install

```
bun add @dawhub/flp-parser
```

## Quickstart

```ts
import { parseFLPFile, getTempo, serializeFLPProject } from "@dawhub/flp-parser";

const buf = await Bun.file("song.flp").arrayBuffer();
const project = parseFLPFile(buf);

console.log(getTempo(project));                     // 140 (number | undefined if tempo event absent)
console.log(project.channels.map((c) => c.name));   // ["Kick", "Bass", ...]
console.log(project.channels.length);               // channel count

// no mutation — bit-exact round trip back to the original bytes
const out = serializeFLPProject(project);           // Uint8Array
```

## What's in the model

`parseFLPFile` returns a fully typed `FLPProject`: channels (samplers,
instruments, layers, automation), mixer inserts and routing, patterns,
and arrangements with tracks and clips — everything the flpdiff diff
engine itself walks to compute a semantic diff. Types are exported
alongside the functions, so `Channel`, `Pattern`, `Arrangement`, etc.
are all available for your own tooling.

## What this is

This package is the parser surface of the [`flpdiff`](https://github.com/dawhubapp/flpdiff)
engine, split out for discoverability — same code, stable subset. If
you want the full diff engine and CLI (semantic diffs between two
`.flp` saves, git integration, human-readable change summaries), see
[`flpdiff`](https://github.com/dawhubapp/flpdiff) itself, or the
landing page at https://dawhub.app.

## License

MIT

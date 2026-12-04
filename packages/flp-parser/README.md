# @dawhub/flp-parser

FLP parser & serializer for TypeScript

Read and write FL Studio `.flp` project files without FL Studio, without
Python, and without reverse-engineering the format yourself. Runs on
Node 22+ and Bun.

- Full event model — every FLP event, decoded into typed structures
  (channels, mixer inserts, patterns, arrangements, plugin data).
- Write-side serializer with a bit-exact `parse → serialize → parse`
  round-trip, verified on 117/117 corpus FLPs (20 public fixtures + 97
  private projects) — not just synthetic fixtures.
- Reads projects saved by FL Studio 9 through 26, the same range `flpdiff`
  itself tracks in the wild.
- Zero runtime dependencies beyond the flpdiff engine itself.

## Install

```
npm install @dawhub/flp-parser
```

(or `bun add @dawhub/flp-parser`)

## Quickstart

```ts
import { readFile } from "node:fs/promises";
import { parseFLPFile, getTempo, serializeFLPProject } from "@dawhub/flp-parser";

const buf = await readFile("song.flp");
const project = parseFLPFile(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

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

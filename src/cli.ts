#!/usr/bin/env bun
/**
 * flpdiff — single canonical CLI. Subcommands:
 *
 *   flpdiff A.flp B.flp [--verbose]       # diff (default)
 *   flpdiff info A.flp [--format ...]     # single-file report
 *   flpdiff git-setup ...                 # git integration (Phase L2)
 *   flpdiff git-driver ...                # internal driver (Phase L2)
 *
 * If the first positional arg isn't a recognised subcommand, it's
 * treated as the first FLP path of a diff invocation.
 */
import { parseFLPFile } from "./parser/flp-project.ts";
import { FLPParseError } from "./parser/errors.ts";
import { compareProjects } from "./diff/comparator.ts";
import { renderSummary } from "./diff/summary.ts";
import { colorizeSummary } from "./diff/colorize.ts";
import { diffSummaryHasChanges } from "./diff/diff-model.ts";
import { toFlpInfoJson } from "./presentation/flp-info.ts";
import { renderInfo } from "./info.ts";
import { renderCanonical } from "./canonical.ts";
import {
  gitDriverMain,
  setupGit,
  renderSetupRecap,
  verifyGit,
  renderVerifyReport,
  type Scope,
  type DriverMode,
} from "./git.ts";
import { bridgeMain } from "./bridge.ts";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import packageJson from "../package.json" with { type: "json" };

const EXIT_IDENTICAL = 0;
const EXIT_DIFFERENCES = 1;
const EXIT_ERROR = 2;

export const ISSUE_URL = "https://github.com/dawhubapp/flpdiff/issues";
const VERSION: string = packageJson.version;

/** Read a file into an ArrayBuffer of exactly its bytes (Bun and Node). */
async function readArrayBuffer(path: string): Promise<ArrayBuffer> {
  const b = await readFile(path);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

const USAGE = `Usage:
  flpdiff [--verbose] [--color|--no-color] <A.flp> <B.flp>
                                              Semantic diff between two FLPs
  flpdiff info <file.flp> [--format F]        Inspect a single FLP
    F ∈ text (default) | json | canonical
  flpdiff git-setup [--global] [--textconv] [--lfs]
                                              Configure git to use flpdiff as the FLP diff driver
  flpdiff git-verify                          Diagnose the current repo's flpdiff git setup
  flpdiff git-driver <...7 or 9 args...>      Internal: invoked by git's external-diff protocol
  flpdiff --help | --version

Exit codes (diff):
  0  files are semantically identical
  1  one or more differences found
  2  parse or I/O error
`;

const SUBCOMMANDS = new Set([
  "info",
  "git-setup",
  "git-driver",
  "git-verify",
  "bridge",
]);

export async function run(argv: readonly string[]): Promise<number> {
  if (argv.length === 0) {
    process.stderr.write(USAGE);
    return EXIT_ERROR;
  }

  // --help / --version short-circuit.
  if (argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-V") {
    console.log(`flpdiff ${VERSION}`);
    return 0;
  }

  const first = argv[0]!;
  if (SUBCOMMANDS.has(first)) {
    const rest = argv.slice(1);
    switch (first) {
      case "info":
        return runInfo(rest);
      case "git-setup":
        return runGitSetup(rest);
      case "git-verify":
        return runGitVerify(rest);
      case "git-driver":
        return gitDriverMain(rest);
      case "bridge":
        return bridgeMain();
    }
  }

  // Default: diff between two files.
  return runDiff(argv);
}

async function runDiff(argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let verbose = false;
  let colorOverride: boolean | null = null;
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === "--verbose" || args[i] === "-v") {
      args.splice(i, 1);
      verbose = true;
    } else if (args[i] === "--color") {
      args.splice(i, 1);
      colorOverride = true;
    } else if (args[i] === "--no-color") {
      args.splice(i, 1);
      colorOverride = false;
    }
  }
  if (args.length !== 2) {
    process.stderr.write(USAGE);
    return EXIT_ERROR;
  }
  const [pathA, pathB] = args as [string, string];

  try {
    const [bufA, bufB] = await Promise.all([
      readArrayBuffer(pathA),
      readArrayBuffer(pathB),
    ]);
    const projA = parseFLPFile(bufA);
    const projB = parseFLPFile(bufB);
    const result = compareProjects(projA, projB);
    const title = `${basename(pathA)} vs ${basename(pathB)}`;
    const body = renderSummary(result, { title, verbose });
    const useColor = colorOverride ?? shouldColorizeStdout();
    console.log(useColor ? colorizeSummary(body) : body);
    return diffSummaryHasChanges(result.summary) ? EXIT_DIFFERENCES : EXIT_IDENTICAL;
  } catch (e) {
    return handleError(e);
  }
}

/**
 * Auto-detect whether to colorize diff output. Honours the NO_COLOR
 * convention (https://no-color.org) and only enables colour when stdout
 * is a TTY. Explicit `--color` / `--no-color` bypass this.
 */
function shouldColorizeStdout(): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") {
    return false;
  }
  if (process.env.TERM === "dumb") return false;
  return Boolean(process.stdout.isTTY);
}

async function runInfo(argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let format: "text" | "json" | "canonical" = "text";
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === "--format" || args[i] === "-f") {
      const v = args[i + 1];
      if (v === "text" || v === "json" || v === "canonical") {
        format = v;
        args.splice(i, 2);
      } else {
        console.error(`flpdiff info: --format expects 'text' | 'json' | 'canonical'`);
        return EXIT_ERROR;
      }
    }
  }
  if (args.length !== 1) {
    console.error("Usage: flpdiff info <file.flp> [--format text|json|canonical]");
    return EXIT_ERROR;
  }
  const [path] = args as [string];

  try {
    const buf = await readArrayBuffer(path);
    const project = parseFLPFile(buf);
    if (format === "json") {
      // sort_keys=True for byte-stable output, matching Python's
      // flp_diff.serialization.to_json.
      console.log(JSON.stringify(toFlpInfoJson(project), sortedReplacer, 2));
    } else if (format === "canonical") {
      // Use stdout.write to avoid double-newline — renderCanonical
      // already terminates with a trailing newline, and git's textconv
      // driver captures stdout verbatim.
      process.stdout.write(renderCanonical(project));
    } else {
      console.log(renderInfo(project, path));
    }
    return EXIT_IDENTICAL;
  } catch (e) {
    return handleError(e);
  }
}

/**
 * JSON replacer that emits objects with sorted keys (matches Python's
 * `json.dumps(..., sort_keys=True)`). Used for `--format=json` so output
 * is byte-stable across runs.
 */
function sortedReplacer(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
    return sorted;
  }
  return value;
}

function runGitSetup(argv: readonly string[]): number {
  const args = [...argv];
  let scope: Scope = "local";
  let mode: DriverMode = "command";
  let lfs = false;
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i];
    if (a === "--global") {
      args.splice(i, 1);
      scope = "global";
    } else if (a === "--textconv") {
      args.splice(i, 1);
      mode = "textconv";
    } else if (a === "--lfs") {
      args.splice(i, 1);
      lfs = true;
    }
  }
  if (args.length > 0) {
    console.error(`flpdiff git-setup: unexpected argument: ${args[0]}`);
    return EXIT_ERROR;
  }
  try {
    const result = setupGit({ scope, mode, lfs });
    const recap = renderSetupRecap(result);
    if (result.verified) {
      console.log(recap);
      return 0;
    }
    // Setup didn't verify — recap goes to stderr so exit-code-sensitive
    // callers don't mistake the text on stdout for success.
    process.stderr.write(recap + "\n");
    return EXIT_ERROR;
  } catch (e) {
    return handleError(e);
  }
}

function runGitVerify(argv: readonly string[]): number {
  if (argv.length > 0) {
    console.error(`flpdiff git-verify: unexpected argument: ${argv[0]}`);
    return EXIT_ERROR;
  }
  const result = verifyGit();
  const report = renderVerifyReport(result);
  if (result.status === "error") {
    process.stderr.write(report + "\n");
    return EXIT_ERROR;
  }
  console.log(report);
  return 0;
}

export function handleError(e: unknown): number {
  if (e instanceof FLPParseError) {
    console.error(`flpdiff: parse error\n${e.message}`);
    console.error("");
    console.error("This usually means flpdiff hasn't seen this exact FLP variant yet.");
    console.error(`Please report it at ${ISSUE_URL}`);
    console.error("Include the FL Studio version (run `flpdiff info <file.flp>` to find it)");
    console.error("and attach the .flp if you can share it.");
  } else if (e instanceof Error) {
    console.error(`flpdiff: ${e.message}`);
    if (e.stack && process.env.FLPDIFF_DEBUG) {
      console.error(e.stack);
    }
    console.error("");
    console.error(`If this looks like a bug, please report it at ${ISSUE_URL}`);
  } else {
    console.error(`flpdiff: ${String(e)}`);
    console.error("");
    console.error(`This looks like a bug. Please report it at ${ISSUE_URL}`);
  }
  return EXIT_ERROR;
}

/**
 * Run the CLI as a process: parse `argv`, set the exit code, report anything
 * that escapes. Sets `process.exitCode` instead of calling `process.exit()`
 * so piped stdout drains first (Node writes to pipes asynchronously on macOS).
 */
export async function main(argv: readonly string[]): Promise<void> {
  // Last-resort safety net: if anything escapes run()'s per-subcommand
  // try/catch (e.g. a sync throw before await, or an unhandled async
  // rejection from a code path that forgot to handle), we still want
  // the user to see a friendly bug-report nudge instead of a raw
  // stack-trace dump.
  process.on("uncaughtException", (e) => {
    process.exit(handleError(e));
  });
  process.on("unhandledRejection", (e) => {
    process.exit(handleError(e));
  });
  try {
    process.exitCode = await run([...argv]);
  } catch (e) {
    process.exitCode = handleError(e);
  }
}

// `bun src/cli.ts …` during development. Installed packages run src/bin.ts
// (dist/bin.js under Node), which calls main() itself.
if (import.meta.main) {
  await main(process.argv.slice(2));
}

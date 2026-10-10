#!/usr/bin/env node
// Package entry point (`bin.flpdiff` → dist/bin.js): runs the CLI under Node
// or Bun. `bun src/cli.ts` keeps working for development.
import { main } from "./cli.ts";

await main(process.argv.slice(2));

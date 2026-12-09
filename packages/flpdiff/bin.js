#!/usr/bin/env node
// `npx @dawhub/flpdiff` runs flpdiff's own CLI. Its bin isn't in flpdiff's
// export map, so find it through flpdiff's package.json.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const pkgPath = require.resolve("flpdiff/package.json");
const { bin } = require(pkgPath);
const entry = typeof bin === "string" ? bin : bin.flpdiff;
await import(pathToFileURL(join(dirname(pkgPath), entry)).href);

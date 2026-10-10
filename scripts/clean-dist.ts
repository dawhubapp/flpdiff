// Remove the previous JS build from dist/ before `tsc -p tsconfig.build.json`,
// so modules that were renamed or deleted don't linger in the npm tarball
// (`files` ships dist/**/*.{js,d.ts,json}). Release binaries that the
// release workflow and `build:binary` write to dist/ are left alone.
import { existsSync, readdirSync, rmSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";

const BUILD_OUTPUT = /\.(js|d\.ts|json|js\.map|d\.ts\.map)$/;

function clean(dir: string): boolean {
  let empty = true;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (clean(path)) rmdirSync(path);
      else empty = false;
    } else if (BUILD_OUTPUT.test(name)) {
      rmSync(path);
    } else {
      empty = false;
    }
  }
  return empty;
}

const dist = join(import.meta.dir, "..", "dist");
if (existsSync(dist)) clean(dist);

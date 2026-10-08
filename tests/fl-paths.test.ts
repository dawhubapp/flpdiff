import { test, expect, describe } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { factoryDataRoot, resolveFlToken } from "../src/fl-paths.ts";

function appsDir(...bundles: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "flapps-"));
  for (const b of bundles) mkdirSync(join(dir, b));
  return dir;
}

describe("factoryDataRoot", () => {
  test("picks the newest installed FL Studio N.app", () => {
    const apps = appsDir("FL Studio 21.app", "FL Studio 2025.app", "FL Studio 2026.app", "FL Cloud Plugins.app");
    expect(factoryDataRoot({}, apps)).toBe(join(apps, "FL Studio 2026.app/Contents/Resources/FL"));
  });

  test("FLSTUDIO_FACTORY_DATA overrides detection", () => {
    const apps = appsDir("FL Studio 2026.app");
    expect(factoryDataRoot({ FLSTUDIO_FACTORY_DATA: "/Volumes/X/FL" }, apps)).toBe("/Volumes/X/FL");
  });

  test("no install falls back to a path that does not exist", () => {
    const apps = appsDir();
    expect(factoryDataRoot({}, apps)).toBe(join(apps, "FL Studio.app/Contents/Resources/FL"));
  });
});

describe("resolveFlToken", () => {
  test("expands the factory token under the given root", () => {
    const p = "%FLStudioFactoryData%/Data/Patches/Plugin presets/Generators/Fruity DX10/Sine Bass.fst";
    expect(resolveFlToken(p, "/R/FL")).toBe("/R/FL/Data/Patches/Plugin presets/Generators/Fruity DX10/Sine Bass.fst");
  });

  test("leaves ordinary paths alone (resolved)", () => {
    expect(resolveFlToken("/tmp/x.fst", "/R/FL")).toBe(resolve("/tmp/x.fst"));
  });
});

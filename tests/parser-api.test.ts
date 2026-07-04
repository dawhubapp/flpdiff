import { expect, test } from "bun:test";
import {
  parseFLPFile,
  serializeFLPProject,
  FLPParseError,
  toFlpInfoJson,
} from "../src/parser-api.ts";

test("parser-api round-trips a corpus FLP bit-exact", async () => {
  const arrayBuffer = await Bun.file(
    "tests/corpus/re_base/fl25/base_empty.flp",
  ).arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  const project = parseFLPFile(arrayBuffer);
  expect(serializeFLPProject(project)).toEqual(bytes);
  expect(typeof toFlpInfoJson).toBe("function");
  expect(FLPParseError).toBeDefined();
});

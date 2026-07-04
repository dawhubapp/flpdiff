import { expect, test } from "bun:test";
import { parseFLPFile, serializeFLPProject } from "@dawhub/flp-parser";

test("published façade exposes the parser surface", async () => {
  const bytes = new Uint8Array(
    await Bun.file("tests/corpus/re_base/fl25/base_empty.flp").arrayBuffer(),
  );
  expect(serializeFLPProject(parseFLPFile(bytes.buffer))).toEqual(bytes);
});

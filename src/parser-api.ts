// Parser-facing public surface, published separately as @dawhub/flp-parser.
// Everything here is re-exported from the same modules src/index.ts uses;
// diff/git/canonical rendering deliberately excluded.
export { parseFLPFile, getFLVersionBanner, getTempo } from "./parser/flp-project.ts";
export type { FLPProject, FLPHeader } from "./parser/flp-project.ts";
export type { FLPEvent } from "./parser/event.ts";
export { FLPParseError } from "./parser/errors.ts";
export { serializeFLPProject } from "./parser/flp-write.ts";
export * from "./model/channel.ts";
export * from "./model/mixer-insert.ts";
export * from "./model/pattern.ts";
export * from "./model/arrangement.ts";
export { buildProjectSummary } from "./summary.ts";
export type {
  ProjectSummary,
  ChannelSummary,
  SlotSummary,
  InsertSummary,
  PatternSummary,
  ArrangementSummary,
} from "./summary.ts";
export { toFlpInfoJson } from "./presentation/flp-info.ts";
export type { FlpInfoJson } from "./presentation/flp-info.ts";

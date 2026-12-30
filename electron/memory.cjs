const v8 = require("node:v8");
const MB = 1024 * 1024;
// Central memory budget. Every large read goes through these helpers so a
// single operation can never pin an unbounded amount of data in a process.
const limits = {
  workerHeapMb: 192,
  rendererHeapMb: 640,
  maxOutputBytes: 96 * MB,
  maxOutputBytesUnderPressure: 48 * MB,
  maxStatusEntries: 200000,
  maxDiffBytes: 5 * MB,
  maxDiffLargeBytes: 32 * MB,
  maxDiffBytesUnderPressure: 2 * MB,
  maxLogEntries: 100,
  maxLogPathsPerCommit: 2000,
  statusWorkspacesKept: 3,
  maxAiContextBytes: 60 * 1024,
};
function usage() {
  const memory = process.memoryUsage();
  const heapLimit = v8.getHeapStatistics().heap_size_limit || 1;
  const ratio = memory.heapUsed / heapLimit;
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapLimit,
    ratio,
    level: ratio > 0.85 ? "critical" : ratio > 0.7 ? "high" : "normal",
  };
}
// Both processes run with --expose-gc, so a full collection can be requested
// after heavy work instead of waiting for V8 to decide on its own.
function maybeCollect(threshold = 0.45) {
  if (typeof global.gc !== "function") return false;
  if (usage().ratio < threshold) return false;
  global.gc();
  return true;
}
function outputBudget() {
  return usage().level === "normal"
    ? limits.maxOutputBytes
    : limits.maxOutputBytesUnderPressure;
}
function diffBudget(loadLarge) {
  const { level } = usage();
  if (level !== "normal") return limits.maxDiffBytesUnderPressure;
  return loadLarge ? limits.maxDiffLargeBytes : limits.maxDiffBytes;
}
function statusEntryBudget() {
  const { level } = usage();
  if (level === "critical") return Math.floor(limits.maxStatusEntries / 4);
  if (level === "high") return Math.floor(limits.maxStatusEntries / 2);
  return limits.maxStatusEntries;
}
module.exports = {
  limits,
  usage,
  maybeCollect,
  outputBudget,
  diffBudget,
  statusEntryBudget,
};

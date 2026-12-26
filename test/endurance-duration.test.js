import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parseDurationMs, getDurationArg, checkDurationCompliance } from "../scripts/endurance-app.js";

test("endurance duration parsing accepts valid positive durations", () => {
  assert.equal(parseDurationMs("5s"), 5_000);
  assert.equal(parseDurationMs("30s"), 30_000);
  assert.equal(parseDurationMs("5m"), 300_000);
  assert.equal(parseDurationMs("30m"), 1_800_000);
  assert.equal(parseDurationMs("2h"), 7_200_000);
  assert.equal(parseDurationMs(" 30M "), 1_800_000);
});

test("endurance duration parsing strictly rejects missing, empty, zero, negative & invalid values", () => {
  assert.throws(() => parseDurationMs(undefined), /Missing required/);
  assert.throws(() => parseDurationMs(null), /Missing required/);
  assert.throws(() => parseDurationMs(""), /Empty --duration/);
  assert.throws(() => parseDurationMs("   "), /Empty --duration/);
  assert.throws(() => parseDurationMs("0s"), /greater than zero/);
  assert.throws(() => parseDurationMs("-5m"), /Invalid --duration/);
  assert.throws(() => parseDurationMs("1s"), /Minimum supported/);
  assert.throws(() => parseDurationMs("30"), /Invalid --duration/);
  assert.throws(() => parseDurationMs("abc"), /Invalid --duration/);
});

test("getDurationArg rejects missing and empty flags without silently defaulting", () => {
  assert.throws(() => getDurationArg([]), /Missing required/);
  assert.throws(() => getDurationArg(["--duration"]), /Missing value/);
  assert.equal(getDurationArg(["--duration="]), "");
  assert.equal(getDurationArg(["--duration=30m"]), "30m");
  assert.equal(getDurationArg(["--duration", "30m"]), "30m");
});

test("endurance CLI exits non-zero when --duration is empty, missing, or invalid", () => {
  for (const args of [[], ["--duration="], ["--duration=   "], ["--duration=invalid"]]) {
    const r = spawnSync(process.execPath, ["scripts/endurance-app.js", ...args], { encoding: "utf8" });
    assert.equal(r.status, 1, `expected exit 1 for args ${JSON.stringify(args)}, got ${r.status}`);
    assert.match(r.stderr, /\[endurance\] fatal:/);
  }
});

test("checkDurationCompliance rejects runs that finish early (e.g. 300s when 30m requested)", () => {
  const early = checkDurationCompliance(300_400, 1_800_000);
  assert.equal(early.ok, false);
  assert.match(early.reason, /fell short/);

  const ok = checkDurationCompliance(1_800_120, 1_800_000);
  assert.equal(ok.ok, true);
});

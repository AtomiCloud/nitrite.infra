// scripts/move-dragonfly-az: only a SHUTDOWN save may pass (review finding: a
// periodic cron save prints the same "Saving ... finished" line).
//   bun test scripts/move-dragonfly-az.test.ts
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "move-dragonfly-az");
const dir = mkdtempSync(join(tmpdir(), "mdaz-"));
let n = 0;
function parse(lines: string[]) {
  const f = join(dir, `log-${n++}`);
  writeFileSync(f, lines.join("\n") + "\n");
  const r = Bun.spawnSync(["bash", script, "--parse-log", f]);
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}
const periodic = 'I20261218 20:00:00.004374    12 save_stages_controller.cc:460] Saving "/dragonfly/snapshots/dump-2026-12-18T19:59:59-summary.dfs" finished after 0 us';
const signal = "I20261218 20:00:55.385202    12 accept_server.cc:60] Exiting on signal Terminated";
const stop9999 = "I20261218 20:00:55.386101    12 listener_interface.cc:230] Listener stopped for port 9999";
const stop6379 = "I20261218 20:00:55.386153    12 listener_interface.cc:230] Listener stopped for port 6379";
const shutdownSave = 'I20261218 20:00:55.392901    12 save_stages_controller.cc:460] Saving "/dragonfly/snapshots/dump-2026-12-18T20:00:55-summary.dfs" finished after 0 us';
const shardDone = "I20261218 20:00:55.394508     7 main_service.cc:1186] Shard set shutdown took 641us";

test("real staging shutdown log (2026-12-18): the shutdown save is picked", () => {
  const r = parse([periodic, signal, stop9999, stop6379, shutdownSave, shardDone]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("dump-2026-12-18T20:00:55-summary.dfs");
});

test("periodic save only, shutdown save missing: refused", () => {
  const r = parse([periodic, signal, stop9999, stop6379, shardDone]);
  expect(r.code).not.toBe(0);
  expect(r.out).toBe("");
});

test("periodic save + failed shutdown save: refused", () => {
  const r = parse([periodic, signal, stop9999, stop6379,
    "W20261218 20:00:55.392901    12 server_family.cc:1980] Failed to perform snapshot No space left on device", shardDone]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("failure");
});

test("no shutdown in the log (only periodic saves): refused", () => {
  const r = parse([periodic, periodic]);
  expect(r.code).not.toBe(0);
});

test("an in-flight cron save that finishes after the signal: refused by its start time", () => {
  const r = parse([signal, stop9999, stop6379,
    'I20261218 20:00:55.392901    12 save_stages_controller.cc:460] Saving "/dragonfly/snapshots/dump-2026-12-18T20:00:54-summary.dfs" finished after 0 us', shardDone]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("before the signal");
});

test("two saves after the signal: refused", () => {
  const r = parse([signal, stop9999, stop6379, shutdownSave, shutdownSave, shardDone]);
  expect(r.code).not.toBe(0);
});

test("listener for 6379 never stopped: refused", () => {
  const r = parse([signal, stop9999, shutdownSave, shardDone]);
  expect(r.code).not.toBe(0);
});

test("a failure between the signal and the listener stop: refused", () => {
  const r = parse([signal, "W20261218 20:00:55.385900    12 server_family.cc:1980] Failed to perform snapshot x", stop9999, stop6379, shutdownSave, shardDone]);
  expect(r.code).not.toBe(0);
});

test("no final 'Shard set shutdown' after the save: refused", () => {
  const r = parse([signal, stop9999, stop6379, shutdownSave]);
  expect(r.code).not.toBe(0);
});

test("signal right at the :00 cron boundary: refused", () => {
  const r = parse([
    "I20261218 20:01:00.385202    12 accept_server.cc:60] Exiting on signal Terminated",
    "I20261218 20:01:00.386153    12 listener_interface.cc:230] Listener stopped for port 6379",
    'I20261218 20:01:00.392901    12 save_stages_controller.cc:460] Saving "/dragonfly/snapshots/dump-2026-12-18T20:01:00-summary.dfs" finished after 0 us',
    shardDone]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("too close");
});

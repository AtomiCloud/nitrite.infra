import { describe, expect, test } from "bun:test";
import { cpuReport, logReport, readLog } from "./race-report.ts";

const line = (ms: number, entry: object) => `2026-12-24T01:00:0${(ms / 1000).toFixed(6)}000Z ${JSON.stringify(entry)}`;
const diff = (delta: number, time = "08:30") => ({
  message: "Diff received",
  diff: { Direction: "JToW", Date: "01-01-2027", Time: time, Delta: { Count: delta, Prev: 0, Delta: delta } },
});
const booked = (time = "08:30:00") => ({ message: "Successfully booked", time, date: "01-01-2027", dir: "JToW" });

describe("race-report", () => {
  const log = [
    line(1000, diff(1)),
    line(1000.5, { message: "before reserve process" }),
    line(1002.25, { message: "Starting reserve" }),
    line(1003, { message: "Starting reserve" }),
    line(1090, { message: "HTTP request failed", status: 429 }),
    line(1091, { message: "Failed to reserve" }),
    line(1120, booked()),
    line(1130, booked()),
    line(3000, diff(-1)), // a seat that went away
    line(4000, diff(1, "09:30")), // nobody wants this train
    line(5000, diff(2)),
    line(5001, { message: "before reserve process" }),
    line(5004, { message: "Starting reserve" }),
    "not a log line",
    "2026-12-24T01:00:06.000000000Z {broken",
  ].join("\n");

  test("only seats we tried for count, and the first try and hold of each", () => {
    const { seats, status, refused, starts } = readLog(log);
    expect(seats.map((s) => [s.slot, +(s.first! - s.at).toFixed(3), s.held && +(s.held - s.at).toFixed(3)])).toEqual([
      ["JToW 01-01-2027 08:30", 2.25, 120],
      ["JToW 01-01-2027 08:30", 4, undefined],
    ]);
    expect([status, refused, starts]).toEqual([{ 429: 1 }, 1, 3]);
  });

  test("the report names no train", () => {
    expect(logReport(log)).toContain("freed seats we tried for: 2, held: 1");
    expect(logReport(log)).not.toContain("2027");
    expect(logReport("")).toContain("median -");
  });

  test("frozen time per container, other namespaces left out", () => {
    const m = (name: string, ns: string, value: number, container = "reserver") =>
      `container_cpu_${name}{container="${container}",cpu="total",namespace="${ns}",pod="tin-reserver-0"} ${value} 1798071360069`;
    const text = [
      m("usage_seconds_total", "nitrite", 1.849),
      m("usage_seconds_total", "nitrite", 9, ""),
      m("cfs_throttled_seconds_total", "nitrite", 0.031),
      m("cfs_throttled_periods_total", "nitrite", 2),
      m("cfs_periods_total", "nitrite", 217),
      m("usage_seconds_total", "nitrite-staging", 5),
    ].join("\n");
    expect(cpuReport(text, "nitrite")).toBe("tin-reserver-0/reserver: CPU 1.8 s, frozen 31 ms in 2 of 217 periods");
  });
});

#!/usr/bin/env bun
// How fast did the reserver react to freed seats? Reads its log, prints only numbers (RUNBOOK "Faster seat finding").
//
//   scripts/ss kubectl -n nitrite logs tin-reserver-0 --timestamps --since=1h | bun scripts/race-report.ts
//   scripts/ss kubectl get --raw /api/v1/nodes/<node>/proxy/metrics/cadvisor  | bun scripts/race-report.ts --cpu nitrite
//
// "--timestamps" is needed: the times inside tin's own log lines only have full seconds.

type Seat = { at: number; slot: string; first?: number; held?: number };

const quantile = (values: number[], p: number) => {
  if (values.length === 0) return "-";
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(1);
};

/** The seats that started a burst, with the time (ms) of the first try and of the first hold. */
export function readLog(text: string) {
  const seats: Seat[] = [];
  const status: Record<string, number> = {};
  let received: Seat | undefined;
  let open: Seat | undefined;
  let refused = 0;
  let calls = 0;
  for (const line of text.split("\n")) {
    const cut = line.indexOf(" ");
    const [, second, fraction] = line.slice(0, cut).match(/^(.*:\d\d)(?:\.(\d+))?Z$/) ?? [];
    if (!second) continue;
    const at = Date.parse(`${second}Z`) + Number(`0.${fraction ?? 0}`) * 1000;
    let entry;
    try {
      entry = JSON.parse(line.slice(cut + 1));
    } catch {
      continue;
    }
    const message: string = entry.message ?? "";
    if (message === "Diff received") {
      const { Direction, Date: date, Time, Delta } = entry.diff ?? {};
      received = Delta?.Delta > 0 ? { at, slot: `${Direction} ${date} ${Time}` } : undefined;
    } else if (message === "before reserve process" && received) {
      seats.push((open = received)); // demand was there, the burst starts
      received = undefined;
    } else if (message === "Starting reserve" && open) {
      open.first ??= at;
    } else if (message === "Successfully booked") {
      const slot = `${entry.dir} ${entry.date} ${String(entry.time).replace(/:00$/, "")}`;
      const seat = seats.findLast((s) => s.slot === slot && at - s.at < 10_000);
      if (seat) seat.held ??= at;
    } else if (message === "Failed to reserve") {
      refused++;
    } else if (message === "HTTP request failed") {
      status[entry.status] = (status[entry.status] ?? 0) + 1;
    }
    if (message === "Starting reserve") calls++;
  }
  return { seats, status, refused, starts: calls };
}

export function logReport(text: string): string {
  const { seats, status, refused, starts } = readLog(text);
  const first = seats.filter((s) => s.first).map((s) => s.first! - s.at);
  const held = seats.filter((s) => s.held).map((s) => s.held! - s.at);
  return [
    `freed seats we tried for: ${seats.length}, held: ${held.length}`,
    `seat message -> first try, ms: median ${quantile(first, 0.5)}, slowest 5% ${quantile(first, 0.95)}`,
    `seat message -> held, ms:      median ${quantile(held, 0.5)}, slowest 5% ${quantile(held, 0.95)}`,
    `tries started ${starts}, "Failed to reserve" ${refused}`,
    `KTMB answers that were errors: ${JSON.stringify(status)} (429 = too many requests)`,
  ].join("\n");
}

/** CPU used and time frozen by the CPU limit, per container of tin and the pollers, since the container started. */
export function cpuReport(text: string, namespace: string): string {
  const rows: Record<string, Record<string, number>> = {};
  for (const line of text.split("\n")) {
    const [, metric, labels, value] = line.match(/^container_cpu_(\w+)\{(.*)\} (\S+)/) ?? [];
    if (!labels) continue;
    const label = (name: string) => labels.match(new RegExp(`(?:^|,)${name}="([^"]*)"`))?.[1] ?? "";
    if (label("namespace") !== namespace || !label("container") || !/^(tin-|helium-pollee)/.test(label("pod"))) continue;
    (rows[`${label("pod")}/${label("container")}`] ??= {})[metric!] = Number(value);
  }
  return Object.entries(rows)
    .map(([pod, m]) => {
      const seconds = m.cfs_throttled_seconds_total ?? 0;
      return `${pod}: CPU ${(m.usage_seconds_total ?? 0).toFixed(1)} s, frozen ${(seconds * 1000).toFixed(0)} ms in ${m.cfs_throttled_periods_total ?? 0} of ${m.cfs_periods_total ?? 0} periods`;
    })
    .join("\n");
}

if (import.meta.main) {
  const text = await Bun.stdin.text();
  const cpu = process.argv.indexOf("--cpu");
  console.log(cpu > 0 ? cpuReport(text, process.argv[cpu + 1] ?? "nitrite") : logReport(text));
}

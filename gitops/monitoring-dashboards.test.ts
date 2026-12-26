// The 8 dashboards: the files are fresh, every panel says its unit and what it means, and EVERY question gets an answer
// from a real VictoriaMetrics / VictoriaLogs that is filled with made-up numbers (monitoring-sample.ts), in both
// namespaces. A name or a label that nobody collects gets no answer, and the test is red.
//   RENDER_DIR=.render bun test gitops/monitoring-dashboards.test.ts     (the second half needs docker)
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { files, OUT } from '../scripts/monitoring-dashboards';
import { lines, numbers, samples } from './monitoring-sample';

const chart = join(import.meta.dir, 'charts/monitoring');
const dashboards = Object.entries(files()).map(([file, text]) => ({ file, ...JSON.parse(text) }));
const panels = dashboards.flatMap((d) => d.panels.map((p: any) => ({ where: `${d.uid} / ${p.title}`, ...p })));
const values = Bun.YAML.parse(readFileSync(join(chart, 'values.yaml'), 'utf8')) as any;

test('the files are fresh: bun scripts/monitoring-dashboards.ts', () => {
  expect(readdirSync(OUT).filter((f) => f.endsWith('.json')).sort()).toEqual(Object.keys(files()).sort());
  for (const [f, text] of Object.entries(files())) expect([f, readFileSync(join(OUT, f), 'utf8') === text]).toEqual([f, true]);
});

test('eight, each with the same dropdown: namespace = nitrite or nitrite-staging', () => {
  expect(dashboards.length).toBe(8);
  for (const d of dashboards) {
    expect([d.uid, d.templating.list.map((v: any) => [v.name, v.query, v.multi, v.includeAll])]).toEqual([d.uid, [['namespace', 'nitrite,nitrite-staging', false, false]]]);
    expect(Object.keys(values.collect).sort()).toEqual(['nitrite', 'nitrite-staging']);
  }
});

test('every number has a unit, a title and a sentence that explains it; no panel lies on another', () => {
  for (const p of panels) {
    if (p.type === 'text') continue;
    expect([p.where, Boolean(p.title), (p.description ?? '').length > 5]).toEqual([p.where, true, true]);
    if (!['logs', 'alertlist'].includes(p.type)) expect([p.where, /\S/.test(p.fieldConfig.defaults.unit ?? ''), /^(no number yet|not collected here|none waiting)$/.test(p.fieldConfig.defaults.noValue)]).toEqual([p.where, true, true]);
  }
  // a number of the database that is missing is not 0: this namespace does not have it
  for (const p of panels.filter((x) => /needs_person|card_holds|card_held/.test(JSON.stringify(x.targets ?? [])) && x.fieldConfig)) {
    expect([p.where, p.fieldConfig.defaults.noValue]).toEqual([p.where, 'not collected here']);
  }
  for (const d of dashboards) {
    const cells = d.panels.flatMap(({ gridPos: g }: any) => Array.from({ length: g.w * g.h }, (_, i) => `${g.x + (i % g.w)},${g.y + Math.floor(i / g.w)}`));
    expect([d.uid, new Set(cells).size]).toEqual([d.uid, cells.length]);
    for (const { gridPos: g } of d.panels) expect(g.x + g.w).toBeLessThanOrEqual(24);
  }
});

test('every question is about the chosen namespace (only the disks and the CPU of the monitoring itself are not)', () => {
  for (const p of panels) for (const t of p.targets ?? []) {
    const asked = [...t.expr.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
    expect([p.where, asked.length > 0]).toEqual([p.where, true]);
    for (const a of asked) expect([p.where, a, /namespace="\$namespace"|label_value=~"\$namespace\/|^namespace="monitoring"(, job="alloy")?$/.test(a)]).toEqual([p.where, a, true]);
  }
});

test('totals that are read from the database can fall: delta_prometheus(), never increase(), rate() or delta()', () => {
  const asked = [...panels.flatMap((p) => (p.targets ?? []).map((x: any) => x.expr as string)), readFileSync('gitops/charts/monitoring/alarms/alarms.yaml', 'utf8')].join('\n');
  expect(asked.match(/\w+(?=\(snatcherseal_(tickets_bought|money_in_sgd|money_out_sgd)_total)/g)!.filter((f) => f !== 'delta_prometheus')).toEqual([]);
  expect(asked).not.toContain('or vector(0)');
});

test('everybody reads Pacific time: every dashboard, and what Grafana takes by itself (log view, pages of the alarms)', () => {
  expect(dashboards.map((d) => [d.uid, d.timezone])).toEqual(dashboards.map((d) => [d.uid, 'America/Los_Angeles']));
  expect(readFileSync(join(chart, 'templates/grafana.yaml'), 'utf8')).toMatch(/\n    date_formats:\n      default_timezone: America\/Los_Angeles /);
});

test('the names beside a bar have room: no panel of Grafana\'s own bars, it cuts the longest names', () => {
  expect(panels.filter((p) => p.type === 'bargauge').map((p) => p.where)).toEqual([]);
  const named = panels.filter((p) => p.type === 'table').flatMap((p) => p.fieldConfig.overrides.map((o: any) => ({ where: p.where, width: o.properties.find((x: any) => x.id === 'custom.width')?.value, names: o.properties.find((x: any) => x.id === 'mappings')?.value[0]?.options }))).filter((x) => x.width && x.names);
  expect(named.length).toBeGreaterThanOrEqual(8);
  for (const { where, width, names } of named) for (const { text } of Object.values(names) as { text: string }[]) expect([where, text, text.length * 8 <= width]).toEqual([where, text, true]); // about 7 pixels a letter
});

test('KTMB wallets: an account is a name, not money, and each of the five has its own colour', () => {
  const [accounts, logins] = panels.filter((p) => p.type === 'table' && p.where.startsWith('ktmb-wallets / '));
  expect(logins.targets.map((x: any) => [x.legendFormat, x.expr.match(/result="(\w+)"/)[1]])).toEqual([['worked', 'ok'], ['refused', 'refused'], ['no answer', 'failed'], ['SESSION LOST', 'lost']]);
  expect(accounts.fieldConfig.defaults.unit).toBe('string'); // the column of the names has no unit of its own and takes this one
  expect(accounts.fieldConfig.overrides.map((o: any) => o.properties.find((x: any) => x.id === 'unit').value)).toEqual(['prefix:RM ', 'dateTimeFromNow', 'prefix:RM ', 'dateTimeFromNow']);
  const colours = panels.find((p) => p.title === 'Wallets').fieldConfig.overrides.map((o: any) => [o.matcher.options, o.properties[0].value.fixedColor]);
  expect(colours.map(([name]: string[]) => name)).toEqual([1, 2, 3, 4, 5].map((n) => `account ${n}`));
  expect(new Set(colours.map(([, c]: string[]) => c)).size).toBe(5);
});

test('the board texts: "none waiting" where nothing waits, a colour of its own for each kind, and what two counts mean', () => {
  const panel = (uid: string, title: string) => panels.find((p: any) => p.where === `${uid} / ${title}`);
  const by = dashboards.find((d) => d.panels.some((p: any) => p.title === 'Waiting, next 14 days'))!.uid;
  const waiting = panel(by, 'Waiting, next 14 days');
  expect(waiting.fieldConfig.defaults.noValue).toBe('none waiting');
  // the other bars keep their word: a number of the database that is missing is not 0
  expect(panels.filter((p: any) => p.fieldConfig?.defaults?.noValue === 'none waiting').map((p: any) => p.title)).toEqual(['Waiting, next 14 days']);
  const over = panels.find((p: any) => p.title === 'Over time' && p.type === 'timeseries' && /needs_person/.test(JSON.stringify(p.targets)));
  const colours = over.fieldConfig.overrides.filter((o: any) => o.properties.some((x: any) => x.id === 'color')).map((o: any) => o.properties.find((x: any) => x.id === 'color').value.fixedColor);
  expect(colours.length).toBe(15);
  expect(new Set(colours).size).toBe(15);
  // Grafana applies the overrides IN ORDER and a byName matcher sees the name as it is at that moment: a rename that stands
  // before a colour rule hides the old name from it (the live board gave two kinds the same yellow). Walk each kind through them.
  const kinds = over.fieldConfig.overrides.filter((o: any) => o.properties.some((x: any) => x.id === 'color')).map((o: any) => o.matcher.options as string);
  const finalColours = kinds.map((raw) => {
    let name = raw;
    let colour: string | undefined;
    for (const o of over.fieldConfig.overrides) {
      if (o.matcher.options !== name) continue;
      for (const p of o.properties) {
        if (p.id === 'displayName') name = p.value;
        if (p.id === 'color') colour = p.value.fixedColor;
      }
    }
    return colour;
  });
  expect(finalColours.every((c: unknown) => typeof c === 'string')).toBe(true); // every kind gets a colour, also after its rename
  expect(new Set(finalColours).size).toBe(15);
  // the list of audit lines that could not be written says "none" when no line came (Grafana's own words are "No data")
  const audit = panels.find((p: any) => p.title === 'Audit lines that could not be written');
  expect([audit.type, audit.fieldConfig?.defaults?.noValue]).toEqual(['logs', 'none']);
  expect(audit.description).toContain('change_refused = a staff change could not be saved with its audit line, so it was not saved; the staff member saw the error');
  const bought = panels.find((p: any) => p.title === 'Got a ticket');
  const status = panels.find((p: any) => p.title === 'Bookings by status');
  expect(bought.description).toContain('last 7 full days');
  expect(bought.description).toContain('bought (Completed)');
  expect(status.description).toContain('every booking that has a ticket');
  expect(status.description).toContain('Got a ticket');
});

test('plain words: the names of our parts, never "robot" or "program"', () => {
  expect(JSON.stringify(dashboards).match(/\b(robot|program)\w*/gi) ?? []).toEqual([]);
});

test('every counter that Alloy makes is in the made-up numbers, and none is made up that nobody collects', () => {
  const alloy = readdirSync(join(chart, 'files/alloy')).map((f) => readFileSync(join(chart, 'files/alloy', f), 'utf8')).join('\n');
  const made = [...alloy.matchAll(/^\s*name\s+= "(\w+)"\n\s*prefix\s+= "snatcherseal_"/gm)].map((m) => `snatcherseal_${m[1]}`);
  const known = new Set(samples('nitrite').map((s) => s.name.replace(/_bucket$/, '')));
  expect(made.length).toBeGreaterThan(15);
  expect(made.filter((m) => !known.has(m))).toEqual([]);
});

const docker = (...a: string[]) => Bun.spawnSync(['docker', ...a], { stdout: 'pipe', stderr: 'pipe' });
const run = Boolean(process.env.RENDER_DIR) && docker('version').exitCode === 0;
if (!run && process.env.CI && process.env.RENDER_DIR) throw new Error('monitoring-dashboards: CI must run this test (needs docker)');

describe.skipIf(!run)('asked in the real stores', () => {
  const names = { metrics: `monitoring-dashboards-vm-${process.pid}`, logs: `monitoring-dashboards-vl-${process.pid}` };
  const url = { metrics: '', logs: '' };
  beforeAll(async () => {
    const start = async (kind: 'metrics' | 'logs', image: string, port: number, ...args: string[]) => {
      const p = docker('run', '-d', '--name', names[kind], '-p', `127.0.0.1::${port}`, image, ...args);
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
      url[kind] = `http://127.0.0.1:${docker('port', names[kind], `${port}/tcp`).stdout.toString().trim().split('\n')[0]!.split(':').pop()}`;
      for (let i = 0; i < 60 && !(await fetch(`${url[kind]}/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(250);
    };
    await start('metrics', values.victoriaMetrics.image, 8428, '-search.latencyOffset=0s');
    await start('logs', values.victoriaLogs.image, 9428);
    await fetch(`${url.metrics}/api/v1/import/prometheus`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: numbers(3, 1) });
    await fetch(`${url.metrics}/internal/force_flush`);
    await fetch(`${url.logs}/insert/jsonline?_stream_fields=namespace,service,module`, { method: 'POST', headers: { 'content-type': 'application/stream+json' }, body: lines() });
    await Bun.sleep(2000);
  }, 60_000);
  afterAll(() => {
    docker('rm', '-f', '-v', ...Object.values(names));
  });

  // two panels that show the same thing must never disagree: [panel, only these names of it] = [panel, only these names]
  const SAME: [string, string[], string, string[]][] = [
    ['needs-a-person / Stuck in buying', [], 'needs-a-person / What waits, by kind', ['booking_buying_stuck']],
    ['needs-a-person / Waiting for a person', [], 'needs-a-person / What waits, by kind', []],
    ['bookings / Waiting', [], 'bookings / Bookings by status', ['pending']],
    ['bookings / Bookings by status', ['manual_intervention'], 'needs-a-person / What waits, by kind', ['booking_manual']],
    ['bookings / Guaranteed groups', ['parked'], 'needs-a-person / What waits, by kind', ['group_blocked']],
    ['money / Withdrawals', ['manual'], 'needs-a-person / What waits, by kind', ['withdrawal_manual']],
    ['money / Holds not finished', [], 'money / Card holds by state', ['placing', 'held', 'unclear', 'ending']],
    ['reserving / Tries that failed', [], 'reserving / Why a try failed', []],
    ['reserving / Purchases that worked', [], 'reserving / How purchases ended', ['bought']],
    ['needs-a-person / Payments that became unclear', [], 'reserving / How purchases ended', ['payment_unclear']],
  ];
  test.each(SAME)('%s %p = %s %p', async (a, onlyA, b, onlyB) => {
    const time = String(Math.floor(Date.now() / 1000));
    const sum = async (where: string, only: string[]) => {
      const [target] = panels.find((p) => p.where === where)!.targets;
      const r: any = await (await fetch(`${url.metrics}/api/v1/query`, { method: 'POST', body: new URLSearchParams({ time, query: target.expr.replaceAll('$namespace', 'nitrite-staging') }) })).json();
      const rows = r.data.result.filter((x: any) => !only.length || only.some((o) => Object.values(x.metric).includes(o)));
      expect([where, rows.length > 0]).toEqual([where, true]);
      return rows.reduce((n: number, x: any) => n + Number(x.value[1]), 0);
    };
    expect(await sum(a, onlyA)).toBeCloseTo(await sum(b, onlyB), 6);
  });

  test('polling: the 10 SOONEST dates, in their order', async () => {
    const { expr } = panels.find((p) => p.where === 'polling / Polls of the 10 soonest dates')!.targets[0];
    const end = Math.floor(Date.now() / 1000);
    const r: any = await (await fetch(`${url.metrics}/api/v1/query_range`, { method: 'POST', body: new URLSearchParams({ query: expr.replaceAll('$namespace', 'nitrite-staging'), start: String(end - 7200), end: String(end), step: '60' }) })).json();
    const all = samples('nitrite-staging').filter((x) => x.name === 'snatcherseal_polls_total').map((x) => x.labels.date!.split('-').reverse().join('-')).sort();
    expect(all.length).toBeGreaterThan(10);
    expect(r.data.result.map((x: any) => x.metric.day)).toEqual(all.slice(0, 10));
  });

  for (const namespace of ['nitrite', 'nitrite-staging']) {
    test(`${namespace}: every panel gets an answer`, async () => {
      const silent: string[] = [];
      for (const p of panels) for (const t of p.targets ?? []) {
        const query = t.expr.replaceAll('$namespace', namespace);
        if (t.datasource.uid === 'logs') {
          const r = await fetch(`${url.logs}/select/logsql/query`, { method: 'POST', body: new URLSearchParams({ query, limit: '5' }) });
          const text = await r.text();
          if (!r.ok || !text.trim()) silent.push(`${p.where}: ${r.status} ${text.slice(0, 200)}`);
        } else {
          const r: any = await (await fetch(`${url.metrics}/api/v1/query`, { method: 'POST', body: new URLSearchParams({ query }) })).json();
          const rows = r.data?.result ?? [];
          if (!rows.length) silent.push(`${p.where}: ${r.error ?? 'no answer'} ${query}`);
          // the name of a line is filled in completely
          for (const label of [...(t.legendFormat ?? '').matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])) if (rows.some((x: any) => !x.metric[label])) silent.push(`${p.where}: no label ${label}`);
        }
      }
      // "over time" shows only kinds that wait: in production's made-up numbers nothing waits
      expect(silent.filter((s) => !(namespace === 'nitrite' && s.startsWith('needs-a-person / Over time')))).toEqual([]);
    }, 60_000);
  }
});

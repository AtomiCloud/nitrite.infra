// A chart that Argo CD reads from a git path must not carry committed archives of its own file:// dependencies. Argo CD (v3.6, reposerver)
// runs `helm template` and builds the dependencies ONLY when one is MISSING: a stale `charts/<dep>-<version>.tgz` committed in the
// repo is used as it is. (tin did this: its committed golang-chart was 26 lines of settings behind its consumer_chart, at v1.66.0 and v1.76.0.)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The entries of `<chart>/charts/` that belong to a file:// dependency of `<chart>/Chart.yaml` (committed archives or directories). */
export function fileDependencyArchives(chartDir: string): string[] {
  const chartYaml = join(chartDir, 'Chart.yaml');
  const charts = join(chartDir, 'charts');
  if (!existsSync(chartYaml) || !existsSync(charts)) return [];
  const c = Bun.YAML.parse(readFileSync(chartYaml, 'utf8')) as { dependencies?: { name: string; repository?: string }[] };
  const names = new Set((c.dependencies ?? []).filter((d) => String(d.repository ?? '').startsWith('file://')).map((d) => d.name));
  return readdirSync(charts).filter((f) => [...names].some((n) => f === n || f.startsWith(`${n}-`)));
}

// Spot nodes (gitops/platform/nodes/spot.yaml): cheap, and AWS may take them back.
// Prod must never land there by accident; only staging and the watchers may.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const file = (p: string) => docsOf(readFileSync(join(root, p), 'utf8'));
const spot = file('gitops/platform/nodes/spot.yaml');
const get = (kind: string, name: string) => spot.find((d) => d.kind === kind && d.metadata.name === name)!;
const pool = get('NodePool', 'nitrite-spot');
const onDemand = file('gitops/platform/nodes/nodepool.yaml')[0];
const values = (p: any, key: string) => p.spec.template.spec.requirements.find((r: any) => r.key === key)?.values;

/** Every toleration list and pod label set anywhere in a manifest (Deployments, Jobs, CNPG, Dragonfly...). */
function walk(o: any, visit: (key: string, v: any) => void) {
  if (Array.isArray(o)) return o.forEach((x) => walk(x, visit));
  if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { visit(k, v); walk(v, visit); }
}

describe('spot pool', () => {
  test('is tainted, spot only, capped, in the volumes\' zone', () => {
    expect(pool.spec.template.spec.taints).toEqual([{ key: 'durian.cloud/spot', value: 'true', effect: 'NoSchedule' }]);
    expect(values(pool, 'karpenter.sh/capacity-type')).toEqual(['spot']);
    expect(values(pool, 'topology.kubernetes.io/zone')).toEqual(values(onDemand, 'topology.kubernetes.io/zone'));
    expect(values(pool, 'kubernetes.io/arch')).toEqual(['amd64']);
    expect(pool.spec.limits).toEqual({ cpu: '12', memory: '48Gi' });
  });

  test('the main pool stays on-demand only and untainted; both pools share one NodeClass', () => {
    expect(values(onDemand, 'karpenter.sh/capacity-type')).toEqual(['on-demand']);
    expect(onDemand.spec.template.spec.taints).toBeUndefined();
    expect(onDemand.spec.template.spec.nodeClassRef.name).toBe('nitrite'); // another class replaces every prod node
    expect(pool.spec.template.spec.nodeClassRef.name).toBe('nitrite');
  });

  test('the hold stays: on-demand nodes are not merged by themselves, but updates and repair still run', () => {
    expect(onDemand.spec.disruption.budgets).toEqual([{ nodes: '1' }, { nodes: '0', reasons: ['Underutilized'] }]);
  });

  test('staging and dev are forced to spot, prod\'s watcher Jobs only prefer it, nobody else', () => {
    const bindings = spot.filter((d) => d.kind === 'MutatingAdmissionPolicyBinding');
    expect(bindings.map((b) => [b.metadata.name, b.spec.policyName, b.spec.matchResources])).toEqual([
      ['staging-on-spot', 'force-spot', { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'nitrite-staging' } } }],
      ['dev-on-spot', 'force-spot', { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'nitrite-dev' } } }],
      ['prefer-spot-prod-watchers', 'prefer-spot', {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'nitrite' } },
        objectSelector: { matchLabels: { 'atomi.cloud/service': 'helium', 'atomi.cloud/module': 'pollee' } },
      }],
    ]);
  });

  test('a broken policy never blocks pods, and watchers never push others out', () => {
    for (const p of ['force-spot', 'prefer-spot']) expect(get('MutatingAdmissionPolicy', p).spec.failurePolicy).toBe('Ignore');
    const pc = get('PriorityClass', 'interruptible');
    expect([pc.value < 0, pc.preemptionPolicy, pc.globalDefault]).toEqual([true, 'Never', false]);
    const patch = get('MutatingAdmissionPolicy', 'prefer-spot').spec.mutations[0].jsonPatch.expression;
    expect(patch).toContain(`path: "/spec/priority", value: ${pc.value}`); // the API refuses a pod where the two differ
  });
});

test('the guard refuses prod pods that tolerate spot', () => {
  const p = get('ValidatingAdmissionPolicy', 'no-spot-in-prod');
  const b = get('ValidatingAdmissionPolicyBinding', 'no-spot-in-prod');
  expect(p.spec.matchConstraints.resourceRules[0].operations).toEqual(['CREATE', 'UPDATE']);
  expect(p.spec.failurePolicy).toBe('Ignore');
  expect([b.spec.policyName, b.spec.validationActions]).toEqual(['no-spot-in-prod', ['Deny']]);
  expect(b.spec.matchResources).toEqual({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'nitrite' } } }); // all of prod
  // the only exemption: the full watcher identity, not one label
  expect(p.spec.matchConditions.map((c: any) => c.name)).toEqual(['not-a-watcher']);
  for (const part of ["atomi.cloud/service'].orValue('') == 'helium'", "atomi.cloud/module'].orValue('') == 'pollee'", "o.kind == 'Job'"]) expect(p.spec.matchConditions[0].expression).toContain(part);
});

const rendered = process.env.RENDER_DIR && join(process.env.RENDER_DIR, 'prod');
describe.if(Boolean(rendered && existsSync(rendered)))('rendered prod', () => {
  const docs = () => readdirSync(rendered!).flatMap((f) => docsOf(readFileSync(join(rendered!, f), 'utf8')));
  test('nothing in prod tolerates the spot taint by itself', () => {
    let seen = 0;
    for (const d of docs()) {
      seen++;
      walk(d, (k, v) => {
        if (k !== 'tolerations' || !Array.isArray(v)) return;
        for (const t of v) expect({ doc: d.metadata?.name, spot: !t.key || t.key === 'durian.cloud/spot' }).toEqual({ doc: d.metadata?.name, spot: false });
      });
    }
    expect(seen).toBeGreaterThan(50);
  });
  test('nothing in prod that makes pods wears the watcher label (only tin\'s poller makes those Jobs)', () => {
    for (const d of docs().filter((x) => x.kind !== 'ConfigMap')) // helium-pollee-config has it, harmless
      walk(d, (k, v) => {
        if (k === 'labels') expect({ doc: d.metadata?.name, watcher: v?.['atomi.cloud/module'] === 'pollee' }).toEqual({ doc: d.metadata?.name, watcher: false });
      });
  });
});

// The policies' logic, word for word. It was tried on a real API server (PR #221); a change here must be tried
// there again, not only edited.
test('the policy logic is the one that was tried on a real API server', () => {
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
  const pods = (operations: string[]) => ({ resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations, resources: ['pods'] }] });
  const force = get('MutatingAdmissionPolicy', 'force-spot').spec;
  expect(Object.keys(force).sort()).toEqual(['failurePolicy', 'matchConstraints', 'mutations', 'reinvocationPolicy', 'variables']); // no matchConditions
  expect(force.matchConstraints).toEqual(pods(['CREATE']));
  expect(force.variables.map((v: any) => [v.name, flat(v.expression)])).toEqual([
    ['toleration', '{"key": "durian.cloud/spot", "operator": "Equal", "value": "true", "effect": "NoSchedule"}'],
  ]);
  expect(force.mutations.map((m: any) => [m.patchType, flat(m.jsonPatch.expression)])).toEqual([
    ['JSONPatch', flat(`[
      has(object.spec.tolerations)
        ? JSONPatch{op: "add", path: "/spec/tolerations/-", value: variables.toleration}
        : JSONPatch{op: "add", path: "/spec/tolerations", value: [variables.toleration]},
      has(object.spec.nodeSelector)
        ? JSONPatch{op: "add", path: "/spec/nodeSelector/karpenter.sh~1capacity-type", value: "spot"}
        : JSONPatch{op: "add", path: "/spec/nodeSelector", value: {"karpenter.sh/capacity-type": "spot"}}
    ]`)],
  ]);
  const guard = get('ValidatingAdmissionPolicy', 'no-spot-in-prod').spec;
  expect(guard.matchConditions.map((c: any) => [c.name, flat(c.expression)])).toEqual([
    ['not-a-watcher', `!(has(object.metadata.labels) && object.metadata.labels[?'atomi.cloud/service'].orValue('') == 'helium' && object.metadata.labels[?'atomi.cloud/module'].orValue('') == 'pollee' && has(object.metadata.ownerReferences) && object.metadata.ownerReferences.exists(o, o.kind == 'Job' && o.apiVersion == 'batch/v1'))`],
  ]);
  const prefer = get('MutatingAdmissionPolicy', 'prefer-spot').spec;
  expect(prefer.matchConstraints).toEqual(pods(['CREATE']));
  expect(prefer.matchConditions.map((c: any) => [c.name, flat(c.expression)])).toEqual([
    ['no-priority-class', `!has(object.spec.priorityClassName) || object.spec.priorityClassName == ''`],
  ]);
  expect(prefer.variables.map((v: any) => [v.name, flat(v.expression)])).toEqual([
    ['toleration', `{"key": "durian.cloud/spot", "operator": "Equal", "value": "true", "effect": "NoSchedule"}`],
    ['term', `{"weight": dyn(100), "preference": dyn({"matchExpressions": [{"key": dyn("karpenter.sh/capacity-type"), "operator": dyn("In"), "values": dyn(["spot"])}]})}`],
  ]);
  expect(prefer.mutations.map((m: any) => flat(m.jsonPatch.expression))).toEqual([
    `[ has(object.spec.tolerations) ? JSONPatch{op: "add", path: "/spec/tolerations/-", value: variables.toleration} : JSONPatch{op: "add", path: "/spec/tolerations", value: [variables.toleration]}, !has(object.spec.affinity) ? JSONPatch{op: "add", path: "/spec/affinity", value: {"nodeAffinity": {"preferredDuringSchedulingIgnoredDuringExecution": [variables.term]}}} : !has(object.spec.affinity.nodeAffinity) ? JSONPatch{op: "add", path: "/spec/affinity/nodeAffinity", value: {"preferredDuringSchedulingIgnoredDuringExecution": [variables.term]}} : !has(object.spec.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution) ? JSONPatch{op: "add", path: "/spec/affinity/nodeAffinity/preferredDuringSchedulingIgnoredDuringExecution", value: [variables.term]} : JSONPatch{op: "add", path: "/spec/affinity/nodeAffinity/preferredDuringSchedulingIgnoredDuringExecution/-", value: variables.term}, JSONPatch{op: "add", path: "/spec/priorityClassName", value: "interruptible"}, JSONPatch{op: "add", path: "/spec/priority", value: -100}, JSONPatch{op: "add", path: "/spec/preemptionPolicy", value: "Never"} ]`,
  ]);
  expect(guard.matchConstraints).toEqual(pods(['CREATE', 'UPDATE']));
  expect(guard.validations.map((v: any) => flat(v.expression))).toEqual([
    "!has(object.spec.tolerations) || !object.spec.tolerations.exists(t, !has(t.key) || t.key == '' || t.key == 'durian.cloud/spot')",
  ]);
});

const envDir = (env: string) => process.env.RENDER_DIR && join(process.env.RENDER_DIR, env);
test.if(['staging', 'prod'].every((e) => envDir(e) && existsSync(envDir(e)!)))('only staging\'s zinc and sign-in databases ask Karpenter to stay put (one instance: every move cuts it)', () => {
  const holders = (env: string) =>
    readdirSync(envDir(env)!)
      .flatMap((f) => docsOf(readFileSync(join(envDir(env)!, f), 'utf8')))
      .filter((d) => d.kind === 'Cluster' && d.spec.inheritedMetadata?.annotations?.['karpenter.sh/do-not-disrupt'] === 'true')
      .map((d) => d.metadata.name)
      .sort();
  expect(holders('staging')).toEqual(['lithium-maindb', 'zinc-maindb']);
  expect(holders('prod')).toEqual([]); // prod has a standby and switches over instead
});

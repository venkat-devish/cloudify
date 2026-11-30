import type { Topology, TopologyNode } from "../types";
import { metaForType } from "../aws-resources";
import { profileFor, slug, tfResourceKey, type MetricKey } from "./profiles";

export interface MonitorDef {
  kind: "metric";
  /** Stable monitor id. */
  id: string;
  nodeId: string;
  nodeName: string;
  nodeType: TopologyNode["type"];
  metric: MetricKey;
  unit: string;
  title: string;
  /** Monitor name as it appears in Datadog. */
  name: string;
  warning: number;
  critical: number;
  /** Datadog-style monitor query, shown in the UI. */
  query: string;
  upstream: string[];
  downstream: string[];
}

export interface CompositeDef {
  kind: "composite";
  id: string;
  name: string;
  /** Ids of the monitors combined: first AND (any of the rest). */
  parts: [string, string[]];
  queueId: string;
  consumerId: string;
  description: string;
}

export type AnyMonitor = MonitorDef | CompositeDef;

function tagValue(n: TopologyNode): string {
  return n.name.toLowerCase();
}

function neighbours(topology: Topology, id: string) {
  const byId = new Map(topology.nodes.map((n) => [n.id, n]));
  const upstream = topology.edges.filter((e) => e.target === id).map((e) => byId.get(e.source)?.name).filter(Boolean) as string[];
  const downstream = topology.edges.filter((e) => e.source === id).map((e) => byId.get(e.target)?.name).filter(Boolean) as string[];
  return { upstream, downstream };
}

export function buildMonitors(topology: Topology): MonitorDef[] {
  const out: MonitorDef[] = [];
  for (const n of topology.nodes) {
    const profile = profileFor(n.type);
    if (!profile) continue;
    const { upstream, downstream } = neighbours(topology, n.id);
    for (const m of profile.monitors) {
      const spec = profile.metrics.find((s) => s.key === m.metric);
      if (!spec) continue;
      const scope = `${profile.tagKey}:${tagValue(n)}`;
      const q = (scope: string) => `${m.aggregation}(${m.window}):${spec.ddQuery(scope)} > ${m.critical}`;
      const metaLabel = metaForType(n.type)?.shortLabel ?? n.type;
      out.push({
        kind: "metric",
        id: `${slug(tfResourceKey(n))}_${m.metric.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())}`,
        nodeId: n.id,
        nodeName: n.name,
        nodeType: n.type,
        metric: m.metric,
        unit: spec.unit.trim(),
        title: m.title,
        name: `[${metaLabel}] ${n.name} ${m.title} above ${m.critical}${spec.unit.trim()}`,
        warning: m.warning,
        critical: m.critical,
        query: q(scope),
        upstream,
        downstream,
      });
    }
  }
  return out;
}

/**
 * Topology-aware composites: a queue backing up is only page-worthy when its consumer is
 * also unhealthy. One page instead of two, and it names the culprit.
 */
export function buildComposites(topology: Topology, monitors: MonitorDef[]): CompositeDef[] {
  const out: CompositeDef[] = [];
  const byId = new Map(topology.nodes.map((n) => [n.id, n]));
  for (const e of topology.edges) {
    const q = byId.get(e.source);
    const c = byId.get(e.target);
    if (!q || !c || q.type !== "aws_sqs_queue" || c.type !== "aws_lambda_function") continue;
    const backlog = monitors.find((m) => m.nodeId === q.id && m.metric === "depth");
    const consumer = monitors.filter((m) => m.nodeId === c.id && (m.metric === "throttles" || m.metric === "errorPct"));
    if (!backlog || consumer.length === 0) continue;
    out.push({
      kind: "composite",
      id: `${slug(q.name)}_consumer_${slug(c.name)}_degraded`,
      name: `[Composite] ${q.name} backing up because consumer ${c.name} is unhealthy`,
      parts: [backlog.id, consumer.map((m) => m.id)],
      queueId: q.id,
      consumerId: c.id,
      description: `Pages only when ${q.name} backlog AND ${c.name} errors/throttles fire together, generated from the ${q.name} → ${c.name} edge.`,
    });
  }
  return out;
}

/** Entry points are the resources users hit first: SLOs are defined on them. */
export function entryPoints(topology: Topology): TopologyNode[] {
  const clientIds = new Set(topology.nodes.filter((n) => n.type === "external_client").map((n) => n.id));
  const hasIncoming = new Set(topology.edges.filter((e) => !clientIds.has(e.source)).map((e) => e.target));
  return topology.nodes.filter((n) => n.type !== "external_client" && !hasIncoming.has(n.id));
}

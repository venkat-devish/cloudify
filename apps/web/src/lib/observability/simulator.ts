import type { AwsResourceType, Topology, TopologyNode } from "../types";
import { buildComposites, buildMonitors, entryPoints, type AnyMonitor, type CompositeDef, type MonitorDef } from "./monitors";
import { formatMetric, profileFor, tfResourceKey, type MetricKey } from "./profiles";

/**
 * In-browser telemetry simulator. It is not random noise per node: traffic flows along the
 * diagram's edges, queues accumulate backlog when consumers slow down, synchronous callers
 * inherit downstream failures, and async boundaries (SNS/SQS) absorb them. That is what lets
 * root-cause analysis work from the same graph the user drew.
 */

export const TICK_SECONDS = 5;
const HISTORY = 60;

export type Health = "ok" | "warn" | "alert";
export type MonitorStatus = "OK" | "WARN" | "ALERT";

export interface NodeState {
  id: string;
  inRps: number;
  processedRps: number;
  errorPct: number;
  latencyMs: number;
  backlog: number;
  ageSec: number;
  rejectedRps: number;
  throughputDrop: number;
  values: Partial<Record<MetricKey, number>>;
  history: Partial<Record<MetricKey, number[]>>;
  health: Health;
}

export interface MonitorState {
  def: AnyMonitor;
  status: MonitorStatus;
  value: number;
  since: number | null;
}

export interface TimelineEvent {
  t: number;
  kind: "inject" | "alert" | "warn" | "ok" | "detect" | "rca" | "fix" | "recover";
  text: string;
}

export interface DiffLine {
  sign: " " | "+" | "-";
  text: string;
}

export interface Fix {
  nodeId: string;
  title: string;
  rationale: string;
  patch: Record<string, string | number | boolean>;
  diff: DiffLine[];
  file: string;
}

export interface Scenario {
  id: string;
  title: string;
  blurb: string;
  targetId: string;
  effect: { capacityLoss?: number; errorPct?: number; latencyAddMs?: number };
  fix?: Fix;
  rootCauseDetail: string;
}

export interface Rca {
  rootId: string;
  confidence: number;
  summary: string;
  evidence: string[];
  blastNodeIds: string[];
  blastEdgeIds: string[];
  customerFacing: string[];
}

export interface Incident {
  scenario: Scenario;
  phase: "active" | "mitigating" | "resolved";
  intensity: number;
  injectedAt: number;
  detectedAt?: number;
  fixedAt?: number;
  resolvedAt?: number;
  rca?: Rca;
}

export interface Kpis {
  requestsPerMin: number;
  errorPct: number;
  p99Ms: number;
  budgetRemainingPct: number;
  burnRate: number;
  alerting: number;
  warning: number;
}

export interface Snapshot {
  t: number;
  nodes: Record<string, NodeState>;
  edgeFlow: Record<string, number>;
  monitors: MonitorState[];
  events: TimelineEvent[];
  incident: Incident | null;
  kpis: Kpis;
  kpiHistory: { requests: number[]; errorPct: number[]; p99: number[] };
}

/* ------------------------------------------------------------------ helpers */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ASYNC_SOURCES = new Set<AwsResourceType>(["aws_sqs_queue", "aws_sns_topic"]);

const BASE_LATENCY: Partial<Record<AwsResourceType, number>> = {
  aws_lambda_function: 140,
  aws_s3_bucket: 32,
  aws_dynamodb_table: 7,
  aws_apigatewayv2_api: 24,
  aws_lb: 9,
  aws_db_instance: 3,
  aws_cloudfront_distribution: 14,
  aws_cognito_user_pool: 60,
};

const ROOT_RPS: Partial<Record<AwsResourceType, number>> = {
  external_client: 40,
  aws_apigatewayv2_api: 40,
  aws_lb: 55,
  aws_cloudfront_distribution: 90,
  aws_sns_topic: 14,
  aws_s3_bucket: 6,
};

export function clock(t: number): string {
  const d = new Date(t);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function push(arr: number[] | undefined, v: number): number[] {
  const next = arr ? arr.slice(-(HISTORY - 1)) : [];
  next.push(v);
  return next;
}

/* --------------------------------------------------------------- scenarios */

function hclBlock(type: string, key: string, lines: [string, string][]): DiffLine[] {
  return [
    { sign: " ", text: `resource "${type}" "${key}" {` },
    ...lines.map(([sign, text]) => ({ sign: sign as DiffLine["sign"], text: `  ${text}` })),
    { sign: " ", text: "}" },
  ];
}

export function buildScenarios(topology: Topology): Scenario[] {
  const byId = new Map(topology.nodes.map((n) => [n.id, n]));
  const incoming = (id: string) => topology.edges.filter((e) => e.target === id).map((e) => byId.get(e.source)!).filter(Boolean);
  const lambdas = topology.nodes.filter((n) => n.type === "aws_lambda_function");
  const sqsFed = lambdas.find((l) => incoming(l.id).some((u) => u.type === "aws_sqs_queue"));
  const syncFed = lambdas.find((l) => incoming(l.id).some((u) => u.type === "aws_apigatewayv2_api" || u.type === "aws_lb"));
  const ddb = topology.nodes.find((n) => n.type === "aws_dynamodb_table");
  const out: Scenario[] = [];

  const throttleTarget = sqsFed ?? syncFed ?? lambdas[0];
  if (throttleTarget) {
    const key = tfResourceKey(throttleTarget);
    const current = throttleTarget.config?.reservedConcurrency;
    out.push({
      id: "lambda-throttle",
      title: "Lambda concurrency throttling",
      blurb: `Traffic spike pushes ${throttleTarget.name} past its concurrency limit.`,
      targetId: throttleTarget.id,
      effect: { capacityLoss: 0.72, latencyAddMs: 70 },
      rootCauseDetail: current
        ? `${throttleTarget.name} is capped at ${current} reserved concurrent executions, below current peak demand.`
        : `${throttleTarget.name} has no reserved concurrency and is losing the shared account pool to other functions.`,
      fix: {
        nodeId: throttleTarget.id,
        title: `Raise reserved concurrency on ${throttleTarget.name} to 100`,
        rationale: "Throttles started before any other signal and every alerting resource is upstream of it. More concurrency drains the backlog without code changes.",
        patch: { reservedConcurrency: 100 },
        file: "infra/lambda.tf",
        diff: hclBlock("aws_lambda_function", key, [
          [" ", `function_name = "${throttleTarget.name}"`],
          [" ", "# ..."],
          ...(current !== undefined ? ([["-", `reserved_concurrent_executions = ${current}`]] as [string, string][]) : []),
          ["+", "reserved_concurrent_executions = 100"],
        ]),
      },
    });
  }

  if (sqsFed) {
    const queue = incoming(sqsFed.id).find((u) => u.type === "aws_sqs_queue")!;
    const key = tfResourceKey(queue);
    out.push({
      id: "poison-message",
      title: "Poison message retry storm",
      blurb: `Malformed payloads make ${sqsFed.name} fail and retry forever.`,
      targetId: sqsFed.id,
      effect: { errorPct: 38, latencyAddMs: 30 },
      rootCauseDetail: `${sqsFed.name} fails on a subset of messages, and ${queue.name} has no redrive policy, so the same messages are retried forever.`,
      fix: {
        nodeId: queue.id,
        title: `Add a dead-letter queue to ${queue.name} (maxReceiveCount 5)`,
        rationale: "Failing messages are isolated after 5 attempts, so healthy traffic drains and the bad payloads stay available for replay.",
        patch: { dlqMaxReceiveCount: 5 },
        file: "infra/sqs.tf",
        diff: [
          { sign: "+", text: `resource "aws_sqs_queue" "${key}_dlq" {` },
          { sign: "+", text: `  name = "${queue.name}-dlq"` },
          { sign: "+", text: "}" },
          { sign: " ", text: "" },
          ...hclBlock("aws_sqs_queue", key, [
            [" ", `name = "${queue.name}"`],
            ["+", "redrive_policy = jsonencode({"],
            ["+", `  deadLetterTargetArn = aws_sqs_queue.${key}_dlq.arn`],
            ["+", "  maxReceiveCount     = 5"],
            ["+", "})"],
          ]),
        ],
      },
    });
  }

  if (syncFed) {
    const key = tfResourceKey(syncFed);
    out.push({
      id: "cold-start",
      title: "Cold-start latency after deploy",
      blurb: `A new ${syncFed.name} version serves user requests from cold containers.`,
      targetId: syncFed.id,
      effect: { latencyAddMs: 1750, errorPct: 1.5 },
      rootCauseDetail: `${syncFed.name} is called synchronously by an entry point and has no provisioned concurrency, so cold starts land on users.`,
      fix: {
        nodeId: syncFed.id,
        title: `Add provisioned concurrency (25) to ${syncFed.name}`,
        rationale: "Latency is added inside the function, not in the gateway, and only the user-facing path is affected.",
        patch: { provisionedConcurrency: 25 },
        file: "infra/lambda.tf",
        diff: [
          ...hclBlock("aws_lambda_function", key, [
            [" ", `function_name = "${syncFed.name}"`],
            ["+", "publish       = true"],
          ]),
          { sign: " ", text: "" },
          { sign: "+", text: `resource "aws_lambda_provisioned_concurrency_config" "${key}" {` },
          { sign: "+", text: `  function_name                     = aws_lambda_function.${key}.function_name` },
          { sign: "+", text: `  qualifier                         = aws_lambda_function.${key}.version` },
          { sign: "+", text: "  provisioned_concurrent_executions = 25" },
          { sign: "+", text: "}" },
        ],
      },
    });
  }

  if (ddb) {
    const key = tfResourceKey(ddb);
    const mode = String(ddb.config?.billingMode ?? "PROVISIONED");
    out.push({
      id: "ddb-throttle",
      title: "DynamoDB write throttling",
      blurb: `${ddb.name} runs out of provisioned write capacity.`,
      targetId: ddb.id,
      effect: { capacityLoss: 0.55, latencyAddMs: 45 },
      rootCauseDetail: `${ddb.name} is in ${mode} mode and writes exceed its capacity, so callers see throttling errors.`,
      fix: {
        nodeId: ddb.id,
        title: `Switch ${ddb.name} to on-demand capacity`,
        rationale: "Throttled requests on the table come first; the Lambda and API errors are the same failures surfacing upstream.",
        patch: { billingMode: "PAY_PER_REQUEST" },
        file: "infra/dynamodb.tf",
        diff: hclBlock("aws_dynamodb_table", key, [
          [" ", `name         = "${ddb.name}"`],
          ["-", `billing_mode = "${mode === "PAY_PER_REQUEST" ? "PROVISIONED" : mode}"`],
          ["-", "write_capacity = 5"],
          ["+", 'billing_mode = "PAY_PER_REQUEST"'],
        ]),
      },
    });
  }

  if (out.length === 0) {
    const target = topology.nodes.find((n) => (profileFor(n.type)?.monitors.length ?? 0) > 0);
    if (target) {
      out.push({
        id: "error-spike",
        title: "Error spike",
        blurb: `${target.name} starts failing requests.`,
        targetId: target.id,
        effect: { errorPct: 28 },
        rootCauseDetail: `${target.name} is returning errors on its own; nothing it depends on is unhealthy.`,
      });
    }
  }
  return out;
}

/* --------------------------------------------------------------- simulator */

export class TelemetrySimulator {
  private topology: Topology;
  private rand = mulberry32(42);
  private order: TopologyNode[] = [];
  private baselineIn: Record<string, number> = {};
  private t: number;
  private nodes: Record<string, NodeState> = {};
  private edgeFlow: Record<string, number> = {};
  private monitorDefs: AnyMonitor[] = [];
  private monitorStates: MonitorState[] = [];
  private events: TimelineEvent[] = [];
  private incident: Incident | null = null;
  private budget = 86.4;
  private kpiHistory = { requests: [] as number[], errorPct: [] as number[], p99: [] as number[] };
  private lastKpis: Kpis = { requestsPerMin: 0, errorPct: 0, p99Ms: 0, budgetRemainingPct: 86.4, burnRate: 0, alerting: 0, warning: 0 };
  readonly scenarios: Scenario[];

  constructor(topology: Topology) {
    this.topology = topology;
    this.t = Date.now() - HISTORY * TICK_SECONDS * 1000;
    this.order = topoSort(topology);
    const monitors = buildMonitors(topology);
    this.monitorDefs = [...monitors, ...buildComposites(topology, monitors)];
    this.monitorStates = this.monitorDefs.map((def) => ({ def, status: "OK", value: 0, since: null }));
    this.scenarios = buildScenarios(topology);
    for (const n of topology.nodes) {
      this.nodes[n.id] = {
        id: n.id,
        inRps: 0,
        processedRps: 0,
        errorPct: 0,
        latencyMs: 0,
        backlog: 0,
        ageSec: 0,
        rejectedRps: 0,
        throughputDrop: 0,
        values: {},
        history: {},
        health: "ok",
      };
    }
    this.computeBaseline();
    for (let i = 0; i < HISTORY; i++) this.step(true);
  }

  get topologyNodes() {
    return this.topology.nodes;
  }

  /** Apply a config patch (from a fix) to the simulator's copy of the topology. */
  patchNode(nodeId: string, patch: Record<string, string | number | boolean>) {
    this.topology = {
      ...this.topology,
      nodes: this.topology.nodes.map((n) => (n.id === nodeId ? { ...n, config: { ...(n.config ?? {}), ...patch } } : n)),
    };
    this.order = topoSort(this.topology);
  }

  currentTopology(): Topology {
    return this.topology;
  }

  inject(scenarioId: string) {
    const scenario = this.scenarios.find((s) => s.id === scenarioId);
    if (!scenario || (this.incident && this.incident.phase !== "resolved")) return;
    this.incident = { scenario, phase: "active", intensity: 0, injectedAt: this.t };
    const target = this.topology.nodes.find((n) => n.id === scenario.targetId);
    this.events.push({ t: this.t, kind: "inject", text: `Chaos: ${scenario.title} injected on ${target?.name ?? "resource"}` });
  }

  applyFix() {
    const inc = this.incident;
    if (!inc || inc.phase !== "active" || !inc.scenario.fix) return;
    const fix = inc.scenario.fix;
    this.patchNode(fix.nodeId, fix.patch);
    inc.phase = "mitigating";
    inc.fixedAt = this.t;
    this.events.push({ t: this.t, kind: "fix", text: `Fix applied: ${fix.title}` });
  }

  /** Resolve without a fix (scenarios that have none). */
  acknowledge() {
    const inc = this.incident;
    if (!inc || inc.phase !== "active") return;
    inc.phase = "mitigating";
    inc.fixedAt = this.t;
    this.events.push({ t: this.t, kind: "fix", text: "Mitigated manually" });
  }

  reset() {
    this.incident = null;
  }

  tick(): Snapshot {
    this.step(false);
    return this.snapshot();
  }

  snapshot(): Snapshot {
    return {
      t: this.t,
      nodes: this.nodes,
      edgeFlow: this.edgeFlow,
      monitors: this.monitorStates,
      events: this.events.slice(-40),
      incident: this.incident ? { ...this.incident } : null,
      kpis: this.lastKpis,
      kpiHistory: this.kpiHistory,
    };
  }

  /* ---- internals ---- */

  private computeBaseline() {
    const flow: Record<string, number> = {};
    for (const n of this.order) {
      const inc = this.topology.edges.filter((e) => e.target === n.id);
      const inRps = inc.length === 0 ? (ROOT_RPS[n.type] ?? 10) : inc.reduce((s, e) => s + (flow[e.id] ?? 0), 0);
      this.baselineIn[n.id] = inRps;
      const outs = this.topology.edges.filter((e) => e.source === n.id);
      const each = n.type === "aws_sqs_queue" ? inRps / Math.max(outs.length, 1) : inRps;
      for (const e of outs) flow[e.id] = each;
    }
  }

  private effectFor(id: string) {
    const inc = this.incident;
    if (!inc || inc.scenario.targetId !== id || inc.intensity <= 0) return { capacityLoss: 0, errorPct: 0, latencyAddMs: 0 };
    const k = inc.intensity;
    return {
      capacityLoss: (inc.scenario.effect.capacityLoss ?? 0) * k,
      errorPct: (inc.scenario.effect.errorPct ?? 0) * k,
      latencyAddMs: (inc.scenario.effect.latencyAddMs ?? 0) * k,
    };
  }

  private capacity(id: string): number {
    const loss = this.effectFor(id).capacityLoss;
    return loss > 0 ? this.baselineIn[id] * (1 - loss) : Number.POSITIVE_INFINITY;
  }

  private step(warmup: boolean) {
    this.t += TICK_SECONDS * 1000;
    const r = this.rand;
    const tickIdx = Math.round(this.t / (TICK_SECONDS * 1000));
    const wave = 1 + 0.14 * Math.sin(tickIdx / 9) + 0.06 * Math.sin(tickIdx / 3.3);

    const inc = this.incident;
    if (inc) {
      if (inc.phase === "active") inc.intensity = Math.min(1, inc.intensity + 0.18);
      else if (inc.phase === "mitigating") inc.intensity = Math.max(0, inc.intensity - 0.22);
    }

    const byId = new Map(this.topology.nodes.map((n) => [n.id, n]));
    const outEdges = (id: string) => this.topology.edges.filter((e) => e.source === id);
    const inEdges = (id: string) => this.topology.edges.filter((e) => e.target === id);
    const ownErr: Record<string, number> = {};
    for (const n of this.topology.nodes) {
      ownErr[n.id] = (n.type === "external_client" ? 0 : 0.01 + r() * 0.05) + this.effectFor(n.id).errorPct;
    }
    const extraRejected: Record<string, number> = {};

    // Forward pass: traffic along edges.
    for (const n of this.order) {
      const s = this.nodes[n.id];
      const ins = inEdges(n.id);
      const inRps =
        ins.length === 0
          ? (ROOT_RPS[n.type] ?? 10) * wave * (0.94 + r() * 0.12)
          : ins.reduce((sum, e) => sum + (this.edgeFlow[e.id] ?? 0), 0);
      s.inRps = inRps;
      const outs = outEdges(n.id);

      if (n.type === "aws_sqs_queue") {
        const consumers = outs.map((e) => byId.get(e.target)).filter(Boolean) as TopologyNode[];
        const cap = consumers.reduce((c, x) => Math.min(c, this.capacity(x.id)), Number.POSITIVE_INFINITY);
        const consumerErr = consumers.reduce((m, x) => Math.max(m, ownErr[x.id] / 100), 0);
        const demand = inRps + s.backlog / 20;
        const drain = consumers.length ? Math.min(demand, cap) : 0;
        const ok = drain * (1 - consumerErr);
        s.backlog = consumers.length ? Math.max(0, s.backlog + (inRps - ok) * TICK_SECONDS) : s.backlog;
        if (s.backlog < 3) s.backlog = r() * 6;
        s.ageSec = s.backlog > 20 ? Math.min(s.backlog / Math.max(ok, 0.5), 3600) : 1 + r() * 3;
        s.processedRps = drain;
        s.rejectedRps = 0;
        for (const c of consumers) extraRejected[c.id] = Math.max(0, demand - cap);
        for (const e of outs) this.edgeFlow[e.id] = drain / Math.max(outs.length, 1);
      } else {
        const cap = this.capacity(n.id);
        const processed = Math.min(inRps, cap);
        s.processedRps = processed;
        s.rejectedRps = Math.max(0, inRps - cap) + (extraRejected[n.id] ?? 0);
        const pass = processed * (1 - ownErr[n.id] / 100);
        for (const e of outs) this.edgeFlow[e.id] = pass;
      }
      const base = this.baselineIn[n.id] * wave;
      s.throughputDrop = base > 0 ? Math.max(0, 1 - s.processedRps / base) : 0;
    }

    // Reverse pass: errors and latency travel back up synchronous edges only.
    for (const n of [...this.order].reverse()) {
      const s = this.nodes[n.id];
      const eff = this.effectFor(n.id);
      const sync = ASYNC_SOURCES.has(n.type) ? [] : outEdges(n.id).map((e) => this.nodes[e.target]).filter(Boolean);
      const inherited = sync.reduce((m, d) => {
        const rejectedFrac = d.inRps > 0 ? d.rejectedRps / d.inRps : 0;
        return Math.max(m, d.errorPct + rejectedFrac * 100);
      }, 0);
      s.errorPct = Math.min(100, ownErr[n.id] + inherited * 0.95);
      const own = (BASE_LATENCY[n.type] ?? 0) * (0.9 + r() * 0.25) + eff.latencyAddMs;
      s.latencyMs = own + sync.reduce((sum, d) => sum + d.latencyMs, 0);
      this.deriveValues(n, s);
    }

    this.evaluateMonitors(warmup);
    this.updateIncident();
    this.updateKpis();
  }

  private deriveValues(n: TopologyNode, s: NodeState) {
    const v: Partial<Record<MetricKey, number>> = {};
    const p = profileFor(n.type);
    for (const m of p?.metrics ?? []) {
      switch (m.key) {
        case "requests":
          v.requests = n.type === "aws_dynamodb_table" ? s.processedRps : s.inRps * 60;
          break;
        case "errorPct":
          v.errorPct = s.errorPct;
          break;
        case "latencyMs":
          v.latencyMs = s.latencyMs;
          break;
        case "throttles":
          v.throttles = s.rejectedRps * 60;
          break;
        case "depth":
          v.depth = s.backlog;
          break;
        case "ageSec":
          v.ageSec = s.ageSec;
          break;
        case "failed":
          v.failed = (s.errorPct / 100) * s.inRps * 60;
          break;
        case "cpuPct":
          v.cpuPct = Math.min(100, 18 + (s.inRps / Math.max(this.baselineIn[n.id], 1)) * 14 + s.errorPct);
          break;
        case "connections":
          v.connections = 24 + s.inRps * 0.6;
          break;
      }
    }
    s.values = v;
    for (const [k, val] of Object.entries(v)) {
      s.history[k as MetricKey] = push(s.history[k as MetricKey], val as number);
    }
  }

  private evaluateMonitors(warmup: boolean) {
    const byTf = new Map<string, MonitorState>();
    for (const ms of this.monitorStates) {
      if (ms.def.kind !== "metric") continue;
      const def = ms.def as MonitorDef;
      const hist = this.nodes[def.nodeId]?.history[def.metric] ?? [];
      const last = hist.slice(-3);
      const value = last.length ? last.reduce((a, b) => a + b, 0) / last.length : 0;
      const status: MonitorStatus = value > def.critical ? "ALERT" : value > def.warning ? "WARN" : "OK";
      this.transition(ms, status, value, warmup);
      byTf.set(def.id, ms);
    }
    for (const ms of this.monitorStates) {
      if (ms.def.kind !== "composite") continue;
      const def = ms.def as CompositeDef;
      const a = byTf.get(def.parts[0]);
      const bs = def.parts[1].map((p) => byTf.get(p)).filter(Boolean) as MonitorState[];
      const bWorst: MonitorStatus = bs.some((b) => b.status === "ALERT") ? "ALERT" : bs.some((b) => b.status === "WARN") ? "WARN" : "OK";
      const status: MonitorStatus =
        a?.status === "ALERT" && bWorst === "ALERT" ? "ALERT" : a && a.status !== "OK" && bWorst !== "OK" ? "WARN" : "OK";
      this.transition(ms, status, a?.value ?? 0, warmup);
    }
    for (const n of this.topology.nodes) {
      const mine = this.monitorStates.filter((m) => m.def.kind === "metric" && (m.def as MonitorDef).nodeId === n.id);
      this.nodes[n.id].health = mine.some((m) => m.status === "ALERT") ? "alert" : mine.some((m) => m.status === "WARN") ? "warn" : "ok";
    }
  }

  private transition(ms: MonitorState, status: MonitorStatus, value: number, warmup: boolean) {
    ms.value = value;
    if (ms.status === status) return;
    const prev = ms.status;
    ms.status = status;
    ms.since = status === "OK" ? null : (ms.since ?? this.t);
    if (warmup) return;
    if (status === "ALERT" || (status === "WARN" && prev === "OK")) {
      this.events.push({ t: this.t, kind: status === "ALERT" ? "alert" : "warn", text: `${status === "ALERT" ? "Alert" : "Warn"}: ${ms.def.name}` });
    } else if (status === "OK") {
      this.events.push({ t: this.t, kind: "ok", text: `Recovered: ${ms.def.name}` });
    }
  }

  private updateIncident() {
    const inc = this.incident;
    if (!inc || inc.phase === "resolved") return;
    const anyAlert = this.monitorStates.some((m) => m.status === "ALERT");
    if (!inc.detectedAt && anyAlert) {
      inc.detectedAt = this.t;
      this.events.push({ t: this.t, kind: "detect", text: `Incident opened, detected ${duration(this.t - inc.injectedAt)} after onset` });
    }
    if (inc.detectedAt && inc.phase === "active") {
      const hadRca = !!inc.rca;
      inc.rca = this.rootCause(inc.scenario);
      if (!hadRca && inc.rca) {
        const root = this.topology.nodes.find((n) => n.id === inc.rca!.rootId);
        this.events.push({ t: this.t, kind: "rca", text: `Probable root cause: ${root?.name} (${inc.rca.confidence}% confidence)` });
      }
    }
    if (inc.phase === "mitigating" && inc.intensity === 0 && this.monitorStates.every((m) => m.status === "OK")) {
      inc.phase = "resolved";
      inc.resolvedAt = this.t;
      this.events.push({ t: this.t, kind: "recover", text: `Incident resolved. Time to recover: ${duration(this.t - inc.injectedAt)}` });
    }
  }

  private rootCause(scenario: Scenario): Rca | undefined {
    const anomalous = this.topology.nodes.filter((n) => this.nodes[n.id].health !== "ok");
    if (anomalous.length === 0) return undefined;
    const onset = (id: string) =>
      Math.min(
        ...this.monitorStates
          .filter((m) => m.def.kind === "metric" && (m.def as MonitorDef).nodeId === id && m.since !== null)
          .map((m) => m.since as number),
      );
    const desc = (id: string) => descendants(this.topology, id);
    let best: { node: TopologyNode; explained: number; onset: number; depth: number } | null = null;
    for (const c of anomalous) {
      const explained = anomalous.filter((u) => u.id === c.id || desc(u.id).has(c.id)).length;
      const cand = { node: c, explained, onset: onset(c.id), depth: this.order.findIndex((o) => o.id === c.id) };
      if (
        !best ||
        cand.explained > best.explained ||
        (cand.explained === best.explained && cand.onset < best.onset) ||
        (cand.explained === best.explained && cand.onset === best.onset && cand.depth > best.depth)
      ) {
        best = cand;
      }
    }
    if (!best) return undefined;
    const root = best.node;
    const earliest = Math.min(...anomalous.map((a) => onset(a.id)));
    const confidence = Math.min(97, Math.round(58 + 34 * (best.explained / anomalous.length) + (best.onset <= earliest ? 5 : 0)));
    const evidence: string[] = [];

    const rootMonitors = this.monitorStates.filter(
      (m) => m.def.kind === "metric" && (m.def as MonitorDef).nodeId === root.id && m.status !== "OK",
    );
    for (const m of rootMonitors) {
      const d = m.def as MonitorDef;
      evidence.push(`${root.name} ${d.title} at ${formatMetric(m.value, d.unit)} against a ${formatMetric(d.critical, d.unit)} threshold, anomalous since ${clock(m.since!)}.`);
    }
    if (best.onset <= earliest && anomalous.length > 1) {
      evidence.push(`${root.name} was the first resource to go unhealthy; every other alert started after it.`);
    }
    for (const u of anomalous) {
      if (u.id === root.id) continue;
      const path = pathBetween(this.topology, u.id, root.id);
      const viaAsync = path.some((id) => ASYNC_SOURCES.has(this.topology.nodes.find((n) => n.id === id)!.type));
      const um = this.monitorStates.find((m) => m.def.kind === "metric" && (m.def as MonitorDef).nodeId === u.id && m.status !== "OK");
      const what = um ? `${(um.def as MonitorDef).title} (${formatMetric(um.value, (um.def as MonitorDef).unit)})` : "health";
      evidence.push(
        path.length === 0
          ? `${u.name} ${what} is also unhealthy but is not connected to ${root.name} on the diagram.`
          : viaAsync
            ? `${u.name} ${what} is a symptom: it is upstream of ${root.name} behind an async boundary, so work is queuing instead of failing.`
            : `${u.name} ${what} is a symptom: it depends on ${root.name} synchronously${
                path.length > 1 ? ` (via ${path.slice(1).map((id) => this.topology.nodes.find((n) => n.id === id)!.name).join(", ")})` : ""
              } and inherits its failures.`,
      );
    }
    const starved = [...desc(root.id)].map((id) => this.topology.nodes.find((n) => n.id === id)!).filter((n) => this.nodes[n.id].throughputDrop > 0.2);
    for (const d of starved) {
      evidence.push(`${d.name} throughput is down ${Math.round(this.nodes[d.id].throughputDrop * 100)}% because ${root.name} is sending it less work.`);
    }

    const blast = new Set<string>([...anomalous.map((a) => a.id), ...starved.map((s) => s.id)]);
    const entries = new Set(entryPoints(this.topology).map((e) => e.id));
    const clients = new Set(this.topology.nodes.filter((n) => n.type === "external_client").map((n) => n.id));
    const customerFacing = this.topology.nodes
      .filter((n) => blast.has(n.id) && (entries.has(n.id) || this.topology.edges.some((e) => e.target === n.id && clients.has(e.source))))
      .map((n) => n.name);
    const isRealRoot = root.id === scenario.targetId;
    return {
      rootId: root.id,
      confidence: isRealRoot ? confidence : Math.min(confidence, 70),
      summary: isRealRoot ? scenario.rootCauseDetail : `${root.name} is the earliest and most-downstream unhealthy resource.`,
      evidence,
      blastNodeIds: [...blast],
      blastEdgeIds: this.topology.edges.filter((e) => blast.has(e.source) && blast.has(e.target)).map((e) => e.id),
      customerFacing,
    };
  }

  private updateKpis() {
    const entries = entryPoints(this.topology);
    const states = (entries.length ? entries : this.topology.nodes).map((n) => this.nodes[n.id]);
    const totalRps = states.reduce((s, x) => s + x.inRps, 0);
    const errPct = totalRps > 0 ? states.reduce((s, x) => s + x.errorPct * x.inRps, 0) / totalRps : 0;
    const p99 = states.reduce((m, x) => Math.max(m, x.latencyMs), 0);
    const burn = errPct / 0.1;
    // Demo clock is compressed so a short incident visibly burns budget.
    this.budget = Math.max(0, this.budget - Math.max(0, burn - 1) * 0.004);
    this.lastKpis = {
      requestsPerMin: totalRps * 60,
      errorPct: errPct,
      p99Ms: p99,
      budgetRemainingPct: this.budget,
      burnRate: burn,
      alerting: this.monitorStates.filter((m) => m.status === "ALERT").length,
      warning: this.monitorStates.filter((m) => m.status === "WARN").length,
    };
    this.kpiHistory = {
      requests: push(this.kpiHistory.requests, totalRps * 60),
      errorPct: push(this.kpiHistory.errorPct, errPct),
      p99: push(this.kpiHistory.p99, p99),
    };
  }
}

/* -------------------------------------------------------------- graph utils */

export function topoSort(topology: Topology): TopologyNode[] {
  const indeg = new Map(topology.nodes.map((n) => [n.id, 0]));
  for (const e of topology.edges) indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
  const queue = topology.nodes.filter((n) => indeg.get(n.id) === 0);
  const out: TopologyNode[] = [];
  const seen = new Set<string>();
  while (queue.length) {
    const n = queue.shift()!;
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
    for (const e of topology.edges.filter((x) => x.source === n.id)) {
      indeg.set(e.target, (indeg.get(e.target) ?? 1) - 1);
      if (indeg.get(e.target) === 0) {
        const t = topology.nodes.find((x) => x.id === e.target);
        if (t) queue.push(t);
      }
    }
  }
  for (const n of topology.nodes) if (!seen.has(n.id)) out.push(n);
  return out;
}

export function descendants(topology: Topology, id: string): Set<string> {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const e of topology.edges) {
      if (e.source === cur && !seen.has(e.target)) {
        seen.add(e.target);
        stack.push(e.target);
      }
    }
  }
  return seen;
}

/** Node ids on a directed path from `from` to `to` (excluding `to`), or [] if none. */
function pathBetween(topology: Topology, from: string, to: string): string[] {
  const prev = new Map<string, string>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur === to) break;
    for (const e of topology.edges) {
      if (e.source === cur && !seen.has(e.target)) {
        seen.add(e.target);
        prev.set(e.target, cur);
        queue.push(e.target);
      }
    }
  }
  if (!seen.has(to)) return [];
  const path: string[] = [];
  let cur = prev.get(to);
  while (cur) {
    path.unshift(cur);
    cur = prev.get(cur);
  }
  return path;
}

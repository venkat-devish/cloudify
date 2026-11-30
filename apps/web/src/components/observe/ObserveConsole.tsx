"use client";

import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { getSession } from "@/lib/api";
import { OBSERVE_STORAGE_KEY } from "@/lib/observability/constants";
import type { MonitorDef } from "@/lib/observability/monitors";
import { formatMetric, profileFor } from "@/lib/observability/profiles";
import {
  TICK_SECONDS,
  TelemetrySimulator,
  clock,
  topoSort,
  type MonitorState,
  type Snapshot,
} from "@/lib/observability/simulator";
import { OBSERVE_SAMPLE_TOPOLOGY } from "@/lib/sample-topology";
import type { Topology } from "@/lib/types";
import { ObservedNode, type ObservedNodeData } from "./ObservedNode";
import Sparkline from "./Sparkline";

const nodeTypes = { observed: ObservedNode };

type Tab = "incident" | "monitors" | "events";

/** Lay out nodes without saved positions in columns by graph depth. */
function withPositions(topology: Topology): Topology {
  if (topology.nodes.every((n) => n.positionX !== undefined && n.positionY !== undefined)) return topology;
  const depth: Record<string, number> = {};
  for (const n of topoSort(topology)) {
    const parents = topology.edges.filter((e) => e.target === n.id).map((e) => depth[e.source] ?? 0);
    depth[n.id] = parents.length ? Math.max(...parents) + 1 : 0;
  }
  const rows: Record<number, number> = {};
  return {
    ...topology,
    nodes: topology.nodes.map((n) => {
      const col = depth[n.id] ?? 0;
      const row = (rows[col] = (rows[col] ?? -1) + 1);
      return { ...n, positionX: col * 262, positionY: row * 240 };
    }),
  };
}

function primaryThreshold(nodeId: string, metric: string | undefined, monitors: MonitorState[]) {
  const m = monitors.find((x) => x.def.kind === "metric" && (x.def as MonitorDef).nodeId === nodeId && (x.def as MonitorDef).metric === metric);
  return m ? (m.def as MonitorDef).critical : undefined;
}

type Source = "sample" | "editor" | "session";

/** Resolve which diagram to watch: a workflow session, the editor hand-off, or the sample stack. */
async function loadTopology(sessionId: string | null, fromEditor: boolean): Promise<{ topology: Topology; source: Source }> {
  if (sessionId) {
    try {
      const s = await getSession(sessionId);
      return { topology: withPositions(s.topology), source: "session" };
    } catch {
      return { topology: OBSERVE_SAMPLE_TOPOLOGY, source: "sample" };
    }
  }
  if (fromEditor) {
    try {
      const raw = sessionStorage.getItem(OBSERVE_STORAGE_KEY);
      const t = raw ? (JSON.parse(raw) as Topology) : null;
      if (t?.nodes?.length) return { topology: withPositions(t), source: "editor" };
    } catch {
      /* fall through to sample */
    }
  }
  return { topology: OBSERVE_SAMPLE_TOPOLOGY, source: "sample" };
}

function ConsoleInner() {
  const search = useSearchParams();
  const [loaded, setLoaded] = useState<{ topology: Topology; source: Source } | null>(null);
  const sessionId = search.get("sessionId");
  const fromEditor = search.get("source") === "editor";

  useEffect(() => {
    void loadTopology(sessionId, fromEditor).then(setLoaded);
  }, [sessionId, fromEditor]);

  const topology = loaded?.topology;
  const source = loaded?.source ?? "sample";

  if (!topology) return <p className="p-8 text-sm text-slate-600">Connecting to telemetry…</p>;
  return <Console key={topology.projectName + topology.nodes.length} topology={topology} source={source} />;
}

function Console({
  topology,
  source,
}: {
  topology: Topology;
  source: Source;
}) {
  // The simulator is a long-lived mutable engine; useState's initializer creates it once.
  const [sim] = useState(() => new TelemetrySimulator(topology));
  const [snap, setSnap] = useState<Snapshot>(() => sim.snapshot());
  const [paused, setPaused] = useState(false);
  const [tab, setTab] = useState<Tab>("incident");
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => setSnap(sim.tick()), 1000);
    return () => window.clearInterval(id);
  }, [paused, sim]);

  const incident = snap.incident;
  const rca = incident?.phase !== "resolved" ? incident?.rca : undefined;
  const blast = useMemo(() => new Set(rca?.blastNodeIds ?? []), [rca]);
  const blastEdges = useMemo(() => new Set(rca?.blastEdgeIds ?? []), [rca]);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<ObservedNodeData>>(
    topology.nodes.map((n) => ({
      id: n.id,
      type: "observed",
      position: { x: n.positionX ?? 0, y: n.positionY ?? 0 },
      data: { label: n.name, resourceType: n.type },
    })),
  );
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  useEffect(() => {
    setNodes((nds) =>
      nds.map((n) => {
        const st = snap.nodes[n.id];
        const p = profileFor(n.data.resourceType);
        const role: ObservedNodeData["role"] = rca ? (rca.rootId === n.id ? "root" : blast.has(n.id) ? "blast" : "dim") : null;
        return {
          ...n,
          data: { ...n.data, state: st, primaryThreshold: primaryThreshold(n.id, p?.primary, snap.monitors), role },
        };
      }),
    );
    setEdges(
      topology.edges.map((e) => {
        const flow = snap.edgeFlow[e.id] ?? 0;
        const tgt = snap.nodes[e.target];
        const hot = rca ? blastEdges.has(e.id) : tgt?.health !== "ok";
        const color = hot ? (tgt?.health === "alert" ? "#e11d48" : "#d97706") : "#64748b";
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: "out",
          targetHandle: "in",
          type: "smoothstep",
          animated: flow > 0.2,
          label: `${formatMetric(flow * 60, "")}/min`,
          labelStyle: { fill: hot ? color : "#334155", fontSize: 11, fontWeight: 600 },
          labelBgStyle: { fill: "#ffffff", fillOpacity: 0.95 },
          labelBgPadding: [6, 3] as [number, number],
          labelBgBorderRadius: 6,
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
          style: {
            stroke: color,
            strokeWidth: 1.4 + Math.min(2.6, Math.log10(flow * 60 + 1) * 0.7),
            opacity: rca && !hot ? 0.35 : 1,
          },
        } satisfies Edge;
      }),
    );
  }, [snap, rca, blast, blastEdges, topology.edges, setNodes, setEdges]);

  const inject = (id: string) => {
    sim.inject(id);
    setMenuOpen(false);
    setTab("incident");
    setSnap(sim.snapshot());
  };

  const applyFix = () => {
    sim.applyFix();
    setSnap(sim.snapshot());
  };

  const k = snap.kpis;
  const active = incident && incident.phase !== "resolved";
  const metricMonitors = snap.monitors.filter((m) => m.def.kind === "metric").length;
  const compositeMonitors = snap.monitors.length - metricMonitors;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-slate-50">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-5 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-lg font-semibold text-slate-900">{topology.projectName}</h1>
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">env:prod</span>
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">us-east-1</span>
            <span className={`flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-bold ${paused ? "bg-slate-100 text-slate-500" : "bg-emerald-50 text-emerald-700"}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${paused ? "bg-slate-400" : "animate-pulse bg-emerald-500"}`} />
              {paused ? "PAUSED" : "LIVE"} · {clock(snap.t)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            {source === "sample" ? "Sample stack" : "Your diagram"} · {metricMonitors} monitors + {compositeMonitors} composite derived from the graph · simulated
            telemetry, {TICK_SECONDS}s resolution
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <div className="relative">
            <button
              type="button"
              disabled={!!active || sim.scenarios.length === 0}
              onClick={() => setMenuOpen((o) => !o)}
              className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
            >
              Inject failure ▾
            </button>
            {menuOpen && (
              <div className="absolute right-0 z-20 mt-2 w-80 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
                {sim.scenarios.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => inject(s.id)}
                    className="block w-full px-4 py-3 text-left hover:bg-slate-50"
                  >
                    <p className="text-sm font-semibold text-slate-900">{s.title}</p>
                    <p className="text-xs text-slate-500">{s.blurb}</p>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* KPI strip */}
      <div className="grid grid-cols-2 gap-px border-b border-slate-200 bg-slate-200 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi label="Requests" value={`${formatMetric(k.requestsPerMin, "")}/min`} series={snap.kpiHistory.requests} color="#4f46e5" />
        <Kpi
          label="Error rate"
          value={formatMetric(k.errorPct, "%")}
          series={snap.kpiHistory.errorPct}
          color={k.errorPct > 5 ? "#e11d48" : k.errorPct > 1 ? "#d97706" : "#059669"}
        />
        <Kpi label="p99 latency" value={formatMetric(k.p99Ms, "ms")} series={snap.kpiHistory.p99} color={k.p99Ms > 1500 ? "#e11d48" : "#0891b2"} />
        <div className="bg-white px-4 py-3">
          <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">SLO 99.9% · error budget</p>
          <div className="mt-1 flex items-baseline gap-2">
            <p className="text-xl font-semibold tabular-nums text-slate-900">{k.budgetRemainingPct.toFixed(1)}%</p>
            <p className={`text-xs font-semibold ${k.burnRate > 14.4 ? "text-rose-600" : k.burnRate > 2 ? "text-amber-600" : "text-slate-500"}`}>
              burn {k.burnRate.toFixed(1)}x
            </p>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100">
            <div
              className={`h-full rounded-full transition-all ${k.budgetRemainingPct < 50 ? "bg-rose-500" : "bg-emerald-500"}`}
              style={{ width: `${k.budgetRemainingPct}%` }}
            />
          </div>
        </div>
        <div className="bg-white px-4 py-3">
          <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">Monitors</p>
          <div className="mt-1 flex items-baseline gap-3">
            <p className={`text-xl font-semibold tabular-nums ${k.alerting ? "text-rose-600" : "text-slate-900"}`}>{k.alerting}</p>
            <p className="text-xs text-slate-500">alert</p>
            <p className={`text-xl font-semibold tabular-nums ${k.warning ? "text-amber-600" : "text-slate-900"}`}>{k.warning}</p>
            <p className="text-xs text-slate-500">warn</p>
          </div>
          <p className="mt-1 text-xs text-slate-500">{snap.monitors.length - k.alerting - k.warning} OK</p>
        </div>
      </div>

      {/* Canvas + side panel */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="relative min-h-[420px] flex-1">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            nodesConnectable={false}
            fitView
            fitViewOptions={{ padding: 0.08 }}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={22} color="#cbd5e1" />
            <Controls showInteractive={false} />
          </ReactFlow>
          {!active && !incident && (
            <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-white/90 px-4 py-2 text-xs font-medium text-slate-600 shadow ring-1 ring-slate-200">
              Every node is watched by monitors derived from the diagram. Try “Inject failure”.
            </div>
          )}
        </div>
        <aside className="flex max-h-[60vh] w-full flex-col border-t border-slate-200 bg-white lg:max-h-none lg:w-[400px] lg:border-l lg:border-t-0">
          <div className="flex border-b border-slate-200 text-xs font-semibold">
            {(["incident", "monitors", "events"] as Tab[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                className={`flex-1 px-3 py-2.5 capitalize ${tab === t ? "border-b-2 border-rose-600 text-slate-900" : "text-slate-500 hover:text-slate-800"}`}
              >
                {t}
                {t === "incident" && active && <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-rose-600 align-middle" />}
                {t === "monitors" && <span className="ml-1 text-slate-400">{snap.monitors.length}</span>}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {tab === "incident" && (
              <IncidentPanel snap={snap} sim={sim} onInject={inject} onFix={applyFix} />
            )}
            {tab === "monitors" && <MonitorList monitors={snap.monitors} />}
            {tab === "events" && <EventList snap={snap} />}
          </div>
        </aside>
      </div>

    </div>
  );
}

function Kpi({ label, value, series, color }: { label: string; value: string; series: number[]; color: string }) {
  return (
    <div className="flex items-end justify-between gap-3 bg-white px-4 py-3">
      <div>
        <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
        <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{value}</p>
      </div>
      <Sparkline values={series} width={96} height={32} color={color} />
    </div>
  );
}

function durationLabel(ms: number) {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function IncidentPanel({
  snap,
  sim,
  onInject,
  onFix,
}: {
  snap: Snapshot;
  sim: TelemetrySimulator;
  onInject: (id: string) => void;
  onFix: () => void;
}) {
  const inc = snap.incident;
  const nodeName = (id: string) => sim.topologyNodes.find((n) => n.id === id)?.name ?? id;

  if (!inc || inc.phase === "resolved") {
    return (
      <div className="space-y-4">
        {inc?.phase === "resolved" ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
            <p className="text-sm font-semibold text-emerald-900">Incident resolved</p>
            <div className="mt-3 grid grid-cols-3 gap-2 text-center">
              <Stat label="Detect" value={inc.detectedAt ? durationLabel(inc.detectedAt - inc.injectedAt) : "—"} />
              <Stat label="Mitigate" value={inc.fixedAt ? durationLabel(inc.fixedAt - inc.injectedAt) : "—"} />
              <Stat label="Recover" value={inc.resolvedAt ? durationLabel(inc.resolvedAt - inc.injectedAt) : "—"} />
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
            <p className="text-sm font-semibold text-emerald-900">All systems operational</p>
            <p className="mt-1 text-xs text-emerald-800">
              {snap.monitors.length} monitors are watching this diagram. Inject a failure to see detection, root cause and the fix loop.
            </p>
          </div>
        )}
        <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Chaos scenarios</p>
        <div className="space-y-2">
          {sim.scenarios.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => onInject(s.id)}
              className="block w-full rounded-xl border border-slate-200 p-3 text-left transition hover:border-rose-300 hover:bg-rose-50/40"
            >
              <p className="text-sm font-semibold text-slate-900">{s.title}</p>
              <p className="mt-0.5 text-xs text-slate-500">{s.blurb}</p>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const rca = inc.rca;
  const fix = inc.scenario.fix;
  const elapsed = snap.t - inc.injectedAt;

  return (
    <div className="space-y-4">
      <div className={`rounded-xl border p-4 ${inc.detectedAt ? "border-rose-200 bg-rose-50" : "border-amber-200 bg-amber-50"}`}>
        <div className="flex items-center justify-between">
          <p className={`text-[11px] font-bold uppercase tracking-wider ${inc.detectedAt ? "text-rose-700" : "text-amber-700"}`}>
            {inc.phase === "mitigating" ? "Mitigating" : inc.detectedAt ? "SEV-2 · Incident open" : "Anomaly building"}
          </p>
          <p className="text-xs tabular-nums text-slate-600">{durationLabel(elapsed)}</p>
        </div>
        <p className="mt-1 text-sm font-semibold text-slate-900">{inc.scenario.title}</p>
        {inc.detectedAt && <p className="mt-1 text-xs text-slate-600">Detected {durationLabel(inc.detectedAt - inc.injectedAt)} after onset by generated monitors.</p>}
      </div>

      {!inc.detectedAt && <p className="text-xs text-slate-500">Waiting for monitors to cross their thresholds…</p>}

      {rca && (
        <div className="rounded-xl border border-slate-200 p-4">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Root cause analysis</p>
            <span className="rounded-full bg-slate-900 px-2 py-0.5 text-[11px] font-semibold text-white">{rca.confidence}% confidence</span>
          </div>
          <p className="mt-2 text-sm font-semibold text-slate-900">{nodeName(rca.rootId)}</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-700">{rca.summary}</p>
          <ul className="mt-3 space-y-1.5">
            {rca.evidence.map((e, i) => (
              <li key={i} className="flex gap-2 text-xs leading-relaxed text-slate-600">
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-slate-400" />
                {e}
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3">
            <span className="text-[11px] font-semibold text-slate-500">Blast radius:</span>
            {rca.blastNodeIds.map((id) => (
              <span key={id} className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${id === rca.rootId ? "bg-rose-100 text-rose-800" : "bg-amber-50 text-amber-800"}`}>
                {nodeName(id)}
              </span>
            ))}
          </div>
          {rca.customerFacing.length > 0 && (
            <p className="mt-2 text-[11px] font-medium text-rose-700">Customer-facing: {rca.customerFacing.join(", ")}</p>
          )}
        </div>
      )}

      {rca && fix && inc.phase === "active" && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4">
          <p className="text-[11px] font-bold uppercase tracking-wider text-indigo-700">Suggested fix</p>
          <p className="mt-1 text-sm font-semibold text-slate-900">{fix.title}</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-600">{fix.rationale}</p>
          <p className="mt-3 font-mono text-[11px] text-slate-500">{fix.file}</p>
          <pre className="mt-1 overflow-x-auto rounded-lg bg-slate-900 p-3 text-[11px] leading-relaxed">
            {fix.diff.map((l, i) => (
              <div key={i} className={l.sign === "+" ? "bg-emerald-500/15 text-emerald-300" : l.sign === "-" ? "bg-rose-500/15 text-rose-300" : "text-slate-300"}>
                {l.sign} {l.text}
              </div>
            ))}
          </pre>
          <button type="button" onClick={onFix} className="mt-3 w-full rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700">
            Apply fix to the diagram
          </button>
        </div>
      )}
      {rca && !fix && inc.phase === "active" && (
        <button
          type="button"
          onClick={() => sim.acknowledge()}
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          Mark mitigated
        </button>
      )}
      {inc.phase === "mitigating" && (
        <p className="rounded-lg bg-indigo-50 px-3 py-2 text-xs text-indigo-800">
          Fix applied to the diagram. Watching monitors recover; the incident closes when every monitor is back to OK.
        </p>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-white/70 px-2 py-1.5">
      <p className="text-[10px] font-medium uppercase text-emerald-700">{label}</p>
      <p className="text-sm font-semibold tabular-nums text-emerald-950">{value}</p>
    </div>
  );
}

function MonitorList({ monitors }: { monitors: MonitorState[] }) {
  const order = { ALERT: 0, WARN: 1, OK: 2 } as const;
  const sorted = [...monitors].sort((a, b) => order[a.status] - order[b.status]);
  return (
    <ul className="space-y-2">
      {sorted.map((m) => {
        const metric = m.def.kind === "metric" ? (m.def as MonitorDef) : null;
        const tone = m.status === "ALERT" ? "bg-rose-600" : m.status === "WARN" ? "bg-amber-500" : "bg-emerald-500";
        return (
          <li key={m.def.id} className="rounded-xl border border-slate-200 p-3">
            <div className="flex items-start gap-2">
              <span className={`mt-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold text-white ${tone}`}>{m.status}</span>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-slate-900">{m.def.name}</p>
                {metric ? (
                  <p className="mt-1 text-[11px] tabular-nums text-slate-500">
                    now {formatMetric(m.value, metric.unit)} · warn {formatMetric(metric.warning, metric.unit)} · crit{" "}
                    {formatMetric(metric.critical, metric.unit)}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">{m.def.kind === "composite" ? m.def.description : ""}</p>
                )}
                <p className="mt-1 truncate font-mono text-[10px] text-slate-400" title={metric?.query}>
                  {metric ? metric.query : "composite"}
                </p>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function EventList({ snap }: { snap: Snapshot }) {
  const events = [...snap.events].reverse();
  if (events.length === 0) return <p className="text-xs text-slate-500">No events yet. Monitor transitions and incident milestones appear here.</p>;
  const dot: Record<string, string> = {
    inject: "bg-slate-900",
    alert: "bg-rose-600",
    warn: "bg-amber-500",
    ok: "bg-emerald-500",
    detect: "bg-rose-600",
    rca: "bg-indigo-600",
    fix: "bg-indigo-600",
    recover: "bg-emerald-600",
  };
  return (
    <ol className="relative space-y-3 border-l border-slate-200 pl-4">
      {events.map((e, i) => (
        <li key={`${e.t}-${i}`} className="relative">
          <span className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full ring-2 ring-white ${dot[e.kind]}`} />
          <p className="font-mono text-[10px] text-slate-400">{clock(e.t)}</p>
          <p className="text-xs text-slate-800">{e.text}</p>
        </li>
      ))}
    </ol>
  );
}

export default function ObserveConsole() {
  return (
    <ReactFlowProvider>
      <ConsoleInner />
    </ReactFlowProvider>
  );
}


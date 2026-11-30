"use client";

import { Handle, Position, type NodeProps } from "@xyflow/react";
import { metaForType } from "@/lib/aws-resources";
import type { NodeState } from "@/lib/observability/simulator";
import { formatMetric, profileFor } from "@/lib/observability/profiles";
import type { AwsResourceType } from "@/lib/types";
import Sparkline from "./Sparkline";

export type ObservedNodeData = {
  label: string;
  resourceType: AwsResourceType;
  state?: NodeState;
  /** Critical threshold of the monitor on the primary metric, drawn on the sparkline. */
  primaryThreshold?: number;
  role?: "root" | "blast" | "dim" | null;
};

const HEALTH = {
  ok: { dot: "bg-emerald-500", ring: "border-slate-200", text: "text-emerald-700", label: "OK", line: "#059669" },
  warn: { dot: "bg-amber-500", ring: "border-amber-400", text: "text-amber-700", label: "WARN", line: "#d97706" },
  alert: { dot: "bg-rose-600", ring: "border-rose-500", text: "text-rose-700", label: "ALERT", line: "#e11d48" },
} as const;

export function ObservedNode({ data }: NodeProps) {
  const d = data as ObservedNodeData;
  const meta = metaForType(d.resourceType);
  const profile = profileFor(d.resourceType);
  const s = d.state;
  const h = HEALTH[s?.health ?? "ok"];
  const primary = profile?.metrics.find((m) => m.key === profile.primary);
  const secondary = (profile?.metrics ?? []).filter((m) => m.key !== profile?.primary).slice(0, 2);
  const isClient = d.resourceType === "external_client";

  return (
    <div
      className={`relative w-[232px] rounded-2xl border-2 bg-white shadow-sm transition-opacity duration-500 ${h.ring} ${
        d.role === "dim" ? "opacity-40" : "opacity-100"
      } ${d.role === "root" ? "cloudify-root-pulse" : ""}`}
    >
      {d.role === "root" && (
        <span className="absolute -top-3 left-3 rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white shadow">
          Probable root cause
        </span>
      )}
      {d.role === "blast" && (
        <span className="absolute -top-3 left-3 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-800 ring-1 ring-amber-300">
          Blast radius
        </span>
      )}
      {!isClient && <Handle type="target" position={Position.Left} id="in" className="!h-2.5 !w-2.5 !border-2 !border-slate-400 !bg-white" />}
      <div className="flex items-center gap-2.5 px-3 pt-3">
        {meta?.iconUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={meta.iconUrl} alt="" width={30} height={30} className="shrink-0 rounded-md" />
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold leading-tight text-slate-900">{d.label}</p>
          <p className="truncate text-[11px] text-slate-500">{meta?.label ?? d.resourceType}</p>
        </div>
        {!isClient && (
          <span className={`flex items-center gap-1 text-[10px] font-bold ${h.text}`}>
            <span className={`relative inline-flex h-2 w-2 rounded-full ${h.dot}`}>
              {s?.health !== "ok" && <span className={`absolute inset-0 animate-ping rounded-full ${h.dot} opacity-70`} />}
            </span>
            {h.label}
          </span>
        )}
      </div>
      {primary && s && (
        <div className="px-3 pb-3 pt-2">
          <div className="flex items-end justify-between gap-2">
            <div>
              <p className="text-[10px] font-medium uppercase tracking-wide text-slate-500">{primary.label}</p>
              <p className="text-lg font-semibold tabular-nums leading-tight text-slate-900">
                {formatMetric(s.values[primary.key] ?? 0, primary.unit.trim())}
              </p>
            </div>
            <Sparkline values={s.history[primary.key] ?? []} width={104} height={30} color={h.line} threshold={d.primaryThreshold} />
          </div>
          {secondary.length > 0 && (
            <div className="mt-2 grid grid-cols-2 gap-2 border-t border-slate-100 pt-2">
              {secondary.map((m) => (
                <div key={m.key} className="min-w-0">
                  <p className="truncate text-[10px] text-slate-500">{m.label}</p>
                  <p className="text-xs font-semibold tabular-nums text-slate-800">{formatMetric(s.values[m.key] ?? 0, m.unit.trim())}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <Handle type="source" position={Position.Right} id="out" className="!h-2.5 !w-2.5 !border-2 !border-slate-400 !bg-white" />
    </div>
  );
}

import { Suspense } from "react";
import MarketingShell from "@/components/landing/MarketingShell";
import ObserveConsole from "@/components/observe/ObserveConsole";

export default function ObservePage() {
  return (
    <MarketingShell mainClassName="flex min-h-0 flex-col overflow-y-auto lg:overflow-hidden">
      <Suspense fallback={<p className="p-8 text-sm text-slate-600">Connecting to telemetry…</p>}>
        <ObserveConsole />
      </Suspense>
    </MarketingShell>
  );
}

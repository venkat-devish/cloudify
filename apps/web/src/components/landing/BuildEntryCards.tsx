import Image from "next/image";
import Link from "next/link";

const ENTRIES = [
  {
    href: "/create",
    src: "/brand/architecture-editor.svg",
    title: "Architecture editor",
    blurb: "Drag AWS blocks, connect the flow, generate Terraform.",
    primary: true,
  },
  {
    href: "/upload",
    src: "/brand/diagram-import.svg",
    title: "Import diagram",
    blurb: "Upload a screenshot or Draw.io file—we read the architecture.",
    primary: false,
  },
] as const;

export default function BuildEntryCards() {
  return (
    <div className="space-y-4">
    <div className="grid gap-4 sm:grid-cols-2">
      {ENTRIES.map((entry) => (
        <Link
          key={entry.href}
          href={entry.href}
          className={`group flex flex-col rounded-2xl border p-5 shadow-sm transition hover:shadow-md ${
            entry.primary
              ? "border-rose-200 bg-white hover:border-rose-300"
              : "border-slate-200 bg-white/95 hover:border-slate-300"
          }`}
        >
          <Image
            src={entry.src}
            alt=""
            width={56}
            height={56}
            className="h-14 w-14 transition group-hover:scale-105"
          />
          <h2 className="mt-4 text-base font-semibold text-slate-900">{entry.title}</h2>
          <p className="mt-1 text-sm leading-snug text-slate-600">{entry.blurb}</p>
          <span
            className={`mt-4 text-sm font-semibold ${
              entry.primary ? "text-rose-700 group-hover:text-rose-800" : "text-sky-800 group-hover:text-sky-900"
            }`}
          >
            Open →
          </span>
        </Link>
      ))}
    </div>
      <Link
        href="/observe"
        className="group flex flex-col gap-4 rounded-2xl border border-emerald-200 bg-white p-5 shadow-sm transition hover:border-emerald-300 hover:shadow-md sm:flex-row sm:items-center"
      >
        <svg viewBox="0 0 96 40" className="h-12 w-28 shrink-0" aria-hidden>
          <polyline
            points="0,30 14,28 24,30 34,24 44,26 52,8 60,32 70,22 82,24 96,20"
            fill="none"
            stroke="#059669"
            strokeWidth="2.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <circle cx="52" cy="8" r="3.5" fill="#e11d48" />
        </svg>
        <div className="flex-1">
          <p className="flex items-center gap-2 text-base font-semibold text-slate-900">
            Observe live
            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-700">New</span>
          </p>
          <p className="mt-1 text-sm leading-snug text-slate-600">
            The diagram becomes the dashboard: live health on every node, traffic on every edge, and graph-based root cause when
            something breaks.
          </p>
        </div>
        <span className="text-sm font-semibold text-emerald-700 group-hover:text-emerald-800">Open →</span>
      </Link>
    </div>
  );
}

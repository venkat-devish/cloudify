"use client";

export default function Sparkline({
  values,
  width = 120,
  height = 28,
  color = "#0f766e",
  threshold,
  fill = true,
}: {
  values: number[];
  width?: number;
  height?: number;
  color?: string;
  threshold?: number;
  fill?: boolean;
}) {
  if (values.length < 2) return <svg width={width} height={height} aria-hidden />;
  const maxV = Math.max(...values, threshold !== undefined ? threshold * 1.15 : 0) || 1;
  const minV = Math.min(0, ...values);
  const span = maxV - minV || 1;
  const step = width / (values.length - 1);
  const y = (v: number) => height - 2 - ((v - minV) / span) * (height - 4);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const last = values[values.length - 1];
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden className="block overflow-visible">
      {fill && <polygon points={`0,${height} ${pts} ${width},${height}`} fill={color} opacity={0.1} />}
      {threshold !== undefined && threshold <= maxV && (
        <line x1={0} x2={width} y1={y(threshold)} y2={y(threshold)} stroke="#e11d48" strokeWidth={1} strokeDasharray="3 3" opacity={0.55} />
      )}
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={width} cy={y(last)} r={2.2} fill={color} />
    </svg>
  );
}

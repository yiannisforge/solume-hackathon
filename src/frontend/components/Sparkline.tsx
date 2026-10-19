import type { SparkPoint } from '../../shared/api-types';

interface Props {
  points: SparkPoint[];
  width?: number;
  height?: number;
}

/** Tiny SVG trend line — direction only, no axes. */
export function Sparkline({ points, width = 96, height = 28 }: Props) {
  if (points.length < 2) {
    return (
      <span className="spark-empty" title="Collecting price history">
        ···
      </span>
    );
  }
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const minX = Math.min(...xs);
  const spanX = Math.max(...xs) - minX || 1;
  const minY = Math.min(...ys);
  const rangeY = Math.max(...ys) - minY;
  // A minimum vertical span (0.2% of price) keeps near-flat series visually flat.
  const spanY = Math.max(rangeY, Math.abs(minY) * 0.002) || 1;
  const offsetY = (spanY - rangeY) / 2;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;

  const d = points
    .map((p, i) => {
      const x = pad + ((p[0] - minX) / spanX) * innerW;
      const y = pad + (1 - (p[1] - minY + offsetY) / spanY) * innerH;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const first = ys[0] ?? 0;
  const last = ys[ys.length - 1] ?? 0;
  const trend = last > first * 1.0005 ? 'up' : last < first * 0.9995 ? 'down' : 'flat';
  return (
    <svg className={`spark ${trend}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Trend ${trend}`}>
      <path d={d} fill="none" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

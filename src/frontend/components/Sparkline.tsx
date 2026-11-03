import type { SparkPoint } from '../../shared/api-types';
import { useTokenMarket } from '../lib/dexes';
import { changeClass } from '../lib/format';

interface Props {
  points: SparkPoint[];
  width?: number;
  height?: number;
  /** Colour by the overall movement shown elsewhere on the card (the displayed change); derived from the series when absent. */
  trend?: 'up' | 'down' | 'flat';
}

/** Overall movement of a series by the same rounding rule as the displayed change (first → last, in %). */
export function seriesTrend(points: SparkPoint[]): 'up' | 'down' | 'flat' {
  const first = points[0]?.[1];
  const last = points[points.length - 1]?.[1];
  if (first === undefined || last === undefined || first === 0) return 'flat';
  return changeClass(((last - first) / first) * 100);
}

/**
 * Tiny SVG trend line — direction only, no axes. The drawing stretches to its box (the trend
 * box is wider on phones) while the stroke and the endpoint keep their size.
 */
export function Sparkline({ points, width = 96, height = 28, trend }: Props) {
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

  const xy = points.map((p) => [pad + ((p[0] - minX) / spanX) * innerW, pad + (1 - (p[1] - minY + offsetY) / spanY) * innerH] as const);
  const d = xy.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const first = xy[0]!;
  const last = xy[xy.length - 1]!;
  // A faint fill under the line and an emphasised endpoint: the current price is the point that matters.
  const area = `${d} L${last[0].toFixed(1)},${(height - pad).toFixed(1)} L${first[0].toFixed(1)},${(height - pad).toFixed(1)} Z`;

  const cls = trend ?? seriesTrend(points);
  return (
    <svg className={`spark ${cls}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`Price trend ${cls}`}>
      <path className="spark-area" d={area} stroke="none" />
      <path d={d} fill="none" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <path className="spark-end" d={`M${last[0].toFixed(1)},${last[1].toFixed(1)}h0.01`} fill="none" strokeWidth="4" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * The card's price-trend chart: a small labelled box, coloured by the selected
 * timeframe's movement (green up, red down, amber flat), tied to that timeframe.
 */
export function TrendBox({ points, timeframeLabel, trend }: { points: SparkPoint[]; timeframeLabel: string; trend?: 'up' | 'down' | 'flat' }) {
  const cls = trend ?? seriesTrend(points);
  const tm = useTokenMarket();
  return (
    <div className={`trend-box trend-${cls}`} title={`Price over the last ${timeframeLabel} (${tm.label} price samples); colour follows ${trend ? `the ${timeframeLabel} change` : 'the samples drawn'}`}>
      <span className="trend-label">
        Price trend <span className="trend-tf">{timeframeLabel}</span>
      </span>
      <Sparkline points={points} width={120} height={26} trend={cls} />
    </div>
  );
}

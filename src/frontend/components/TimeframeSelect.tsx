import { TIMEFRAMES, type Timeframe } from '../../shared/domain';

export const TIMEFRAME_LABELS: Record<Timeframe, string> = {
  '5m': '5 minutes',
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
};

export const TIMEFRAME_SHORT: Record<Timeframe, string> = { '5m': '5M', '1h': '1H', '6h': '6H', '24h': '24H' };

/** The single global timeframe control for the Markets screen. */
export function TimeframeSelect({ value, onChange }: { value: Timeframe; onChange: (tf: Timeframe) => void }) {
  return (
    <label className="tf-select">
      <span>Timeframe</span>
      <select value={value} onChange={(e) => onChange(e.target.value as Timeframe)} aria-label="Timeframe">
        {TIMEFRAMES.map((tf) => (
          <option key={tf} value={tf}>
            {TIMEFRAME_LABELS[tf]}
          </option>
        ))}
      </select>
    </label>
  );
}

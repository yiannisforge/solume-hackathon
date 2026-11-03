import { TIMEFRAMES, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';

export const TIMEFRAME_LABELS: Record<Timeframe, string> = {
  '5m': '5 minutes',
  '15m': '15 minutes',
  '30m': '30 minutes',
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
};

export const TIMEFRAME_SHORT: Record<Timeframe, string> = TIMEFRAME_LABEL_SHORT;

/** The single global timeframe control for the Markets screen: compact 5M / 15M / 30M / 1H / 6H / 24H buttons. */
export function TimeframeSelect({ value, onChange }: { value: Timeframe; onChange: (tf: Timeframe) => void }) {
  return (
    <div className="tf-select" role="group" aria-label="Timeframe">
      {TIMEFRAMES.map((tf) => (
        <button key={tf} type="button" className={tf === value ? 'active' : undefined} aria-pressed={tf === value} title={TIMEFRAME_LABELS[tf]} onClick={() => onChange(tf)}>
          {TIMEFRAME_SHORT[tf]}
        </button>
      ))}
    </div>
  );
}

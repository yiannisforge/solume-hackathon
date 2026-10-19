import type { TransferFeeView } from '../../shared/api-types';

export function feePercent(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

/** Compact TRANSFER FEE cell: "0%", "⚠ 1.00%", "0% · mutable". */
export function TransferFeeBadge({ fee }: { fee: TransferFeeView | null }) {
  if (!fee) return <span className="muted" title="Not checked yet">—</span>;
  if (fee.currentBps > 0) {
    return (
      <span className="fee fee-warn" title={`Token-2022 transfer fee ${feePercent(fee.currentBps)}${fee.mutable ? ' (fee can be changed by its authority)' : ''}`}>
        ⚠ {feePercent(fee.currentBps)}
      </span>
    );
  }
  if (fee.pendingBps && fee.pendingBps > 0) {
    return (
      <span className="fee fee-warn" title={`A ${feePercent(fee.pendingBps)} transfer fee takes effect at epoch ${fee.pendingEpoch}`}>
        0% → ⚠ {feePercent(fee.pendingBps)}
      </span>
    );
  }
  if (fee.hasTransferFee && fee.mutable) {
    return (
      <span className="fee fee-mutable" title="Token-2022 TransferFeeConfig at 0%, but a fee authority can raise it">
        0% · mutable
      </span>
    );
  }
  return (
    <span className="fee fee-none" title={fee.tokenProgram === 'token-2022' ? 'Token-2022 without a transfer fee' : 'Legacy SPL token: no transfer fee'}>
      0%
    </span>
  );
}

/** Explanation shown in the expanded row. */
export function TransferFeeDetails({ fee }: { fee: TransferFeeView | null }) {
  if (!fee) return <p className="muted small">Transfer-fee configuration has not been checked yet.</p>;
  const program = fee.tokenProgram === 'token-2022' ? 'Token-2022' : fee.tokenProgram === 'spl-token' ? 'SPL Token (legacy)' : 'Unknown token program';
  return (
    <div className={`fee-details ${fee.currentBps > 0 || (fee.pendingBps ?? 0) > 0 ? 'warn' : ''}`}>
      <p>
        <strong>{program}</strong>
        {fee.hasTransferFee ? (
          <>
            {' '}
            with a <strong>TransferFeeConfig</strong>: current fee <strong>{feePercent(fee.currentBps)}</strong>
            {fee.maxFee ? <> (maximum {fee.maxFee === 'unlimited' ? 'uncapped' : `${fee.maxFee} base units`})</> : null}
            {fee.pendingBps !== null ? (
              <>
                , changing to <strong>{feePercent(fee.pendingBps)}</strong> at epoch {fee.pendingEpoch}
              </>
            ) : null}
            . {fee.mutable ? 'The fee authority is still set, so the fee can be changed.' : 'No fee authority: the fee can no longer be changed.'}
          </>
        ) : (
          ' — no transfer fee.'
        )}
      </p>
      {fee.hasTransferFee ? (
        <p className="muted small">
          A Token-2022 transfer fee is withheld by the token program on every transfer, including swaps and adding or removing liquidity, so repeated LP
          deposits, withdrawals and rebalancing compound the cost.
        </p>
      ) : null}
      {fee.extensions.length > 0 ? <p className="muted small">Mint extensions: {fee.extensions.join(', ')}</p> : null}
    </div>
  );
}

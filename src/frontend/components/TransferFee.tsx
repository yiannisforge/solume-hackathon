import type { TransferFeeView } from '../../shared/api-types';
import { Icon } from './Icon';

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

/** "0%", "⚠ 1.00% · mutable", "0% → ⚠ 0.50% at epoch 812", "0% · mutable", or "not checked yet". */
export function TransferFeeText({ fee, label = false }: { fee: TransferFeeView | null | undefined; label?: boolean }) {
  const pre = label ? 'Transfer fee ' : '';
  if (!fee) return <span className="muted">{pre}not checked yet</span>;
  if (fee.currentBps > 0) {
    return (
      <span
        className="warn-text"
        title="Token-2022 transfer fee charged on every transfer, including deposits, withdrawals and swaps; repeated LP actions compound it. Not included in the LP score."
      >
        <Icon name="warn" size={12} /> {pre}
        {feePercent(fee.currentBps)}
        {fee.mutable ? ' · mutable' : ''}
      </span>
    );
  }
  if (fee.pendingBps && fee.pendingBps > 0) {
    return (
      <span className="warn-text" title={`A ${feePercent(fee.pendingBps)} transfer fee takes effect at epoch ${fee.pendingEpoch}`}>
        <Icon name="warn" size={12} /> {pre}0% → {feePercent(fee.pendingBps)} at epoch {fee.pendingEpoch}
      </span>
    );
  }
  return (
    <span className={fee.hasTransferFee && fee.mutable ? 'fee-mutable' : undefined} title={fee.tokenProgram === 'token-2022' ? 'Token-2022 mint' : 'SPL token mint'}>
      {pre}0%{fee.hasTransferFee && fee.mutable ? ' · mutable' : ''}
    </span>
  );
}

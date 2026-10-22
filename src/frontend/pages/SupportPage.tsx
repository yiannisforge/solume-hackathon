import qrcode from 'qrcode-generator';
import { useMemo, useState } from 'react';
import type { SupportConfigResponse } from '../../shared/api-types';
import { SUPPORT_DECIMALS, isStripePaymentLink, normalizeAmount, solanaPayUrl, type SupportAsset } from '../../shared/support';
import { CopyButton } from '../components/common';
import { useApi } from '../hooks/useApi';

/** QR code of a value as inline SVG (dark modules as one path): nothing external, nothing rasterised. */
export function QrSvg({ value, size = 168 }: { value: string; size?: number }) {
  const { path, n } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { path: d, n: count };
  }, [value]);
  const pad = 2;
  return (
    <svg className="qr" width={size} height={size} viewBox={`${-pad} ${-pad} ${n + pad * 2} ${n + pad * 2}`} role="img" aria-label="QR code">
      <rect x={-pad} y={-pad} width={n + pad * 2} height={n + pad * 2} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

type Tab = 'card' | 'SOL' | 'USDC';

export function SupportPage() {
  const cfg = useApi<SupportConfigResponse>('/api/support', {}, 0);
  const [tab, setTab] = useState<Tab>('card');
  const [amount, setAmount] = useState('');
  const c = cfg.data;
  const stripe = c && isStripePaymentLink(c.stripeUrl) ? c.stripeUrl : null;
  const address = c?.solanaAddress ?? null;
  const asset: SupportAsset | null = tab === 'card' ? null : tab;
  const amountOk = amount.trim() === '' || (asset !== null && normalizeAmount(amount, SUPPORT_DECIMALS[asset]) !== null);
  const payUrl = asset && address ? solanaPayUrl(address, asset, amount.trim() === '' ? null : amount) : null;

  return (
    <div className="page narrow support">
      <article className="prose">
        <div className="page-head">
          <h1>Find Solume useful?</h1>
        </div>
        <p>
          Solume is free to use. If it saves you time and you’d like to support continued development, you can buy me a coffee. Support never changes rankings, LP
          Scores, which tokens are shown or any market data.
        </p>

        <div className="seg support-tabs" role="tablist" aria-label="Support method">
          {(
            [
              ['card', 'Card'],
              ['SOL', 'SOL'],
              ['USDC', 'USDC'],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" role="tab" className={tab === k ? 'active' : ''} aria-selected={tab === k} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </div>

        {cfg.error && !c ? <p className="muted">Support options could not be loaded right now.</p> : null}
        {!c && !cfg.error ? <div className="skeleton block small" /> : null}

        {c && tab === 'card' ? (
          <section className="support-panel" aria-label="Card">
            <p>
              <strong>Card / Apple Pay / Google Pay</strong> — a one-off amount of your choice through Stripe’s hosted checkout. Solume never sees your card details.
            </p>
            {stripe ? (
              <a className="support-btn" href={stripe} target="_blank" rel="noopener noreferrer">
                ♥ Buy me a coffee
              </a>
            ) : (
              <p className="muted support-unset">Card support is not set up yet.</p>
            )}
          </section>
        ) : null}

        {c && asset ? (
          <section className="support-panel" aria-label={asset}>
            <p>
              <strong>{asset === 'SOL' ? 'SOL' : 'USDC on Solana'}</strong> — a direct transfer to the public Solume support wallet, as a Solana Pay request. No wallet
              connection is needed to use this page; choose an amount (or leave it blank and set it in your wallet).
            </p>
            {address && payUrl !== null ? (
              <div className="support-crypto">
                <QrSvg value={payUrl} />
                <div className="support-fields">
                  <label className="support-amount">
                    <span>Amount ({asset})</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      placeholder={asset === 'SOL' ? 'e.g. 0.05' : 'e.g. 5'}
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      aria-invalid={!amountOk}
                      maxLength={20}
                    />
                  </label>
                  {!amountOk ? <p className="warn-text support-warn">Enter a positive amount with at most {SUPPORT_DECIMALS[asset]} decimals.</p> : null}
                  <a className="support-btn" href={payUrl} title="Open in a Solana wallet that handles Solana Pay links">
                    Open in wallet
                  </a>
                  <div className="support-address">
                    <span className="muted small">Or send {asset} to</span>
                    <code>{address}</code>
                    <CopyButton value={address} label="support address" />
                  </div>
                  {asset === 'USDC' ? (
                    <p className="muted small">
                      Canonical Solana USDC only (mint <code>{c.usdcMint}</code>). Other networks or tokens cannot be recovered.
                    </p>
                  ) : (
                    <p className="muted small">Solana mainnet only. The label shown in your wallet is “{c.label}”.</p>
                  )}
                </div>
              </div>
            ) : address === null ? (
              <p className="muted support-unset">Crypto support is not set up yet.</p>
            ) : (
              <p className="warn-text support-warn">Enter a positive amount with at most {SUPPORT_DECIMALS[asset]} decimals.</p>
            )}
          </section>
        ) : null}

        <p className="footnote">Thank you. Solume stays free, read-only and independent either way.</p>
      </article>
    </div>
  );
}

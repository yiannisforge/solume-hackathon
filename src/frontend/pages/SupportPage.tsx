import qrcode from 'qrcode-generator';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { SupportConfigResponse } from '../../shared/api-types';
import { SUPPORT_DECIMALS, isStripePaymentLink, normalizeAmount, solanaPayUrl, type SupportAsset } from '../../shared/support';
import { CopyButton } from '../components/common';
import { Icon } from '../components/Icon';
import { LegalLinks } from '../components/LegalLinks';
import { SocialLinks } from '../components/SocialLinks';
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
  // While an amount is being typed (or is invalid) the request simply carries no amount — the QR, link and
  // address stay on screen and the warning says what is wrong; nothing unmounts under the supporter's cursor.
  const payUrl = asset && address ? solanaPayUrl(address, asset, amountOk && amount.trim() !== '' ? amount : null) : null;
  // After "Open in wallet": if this page is still the visible, focused document a moment later, no wallet took over.
  const [walletNote, setWalletNote] = useState(false);
  const noteTimer = useRef<number | null>(null);
  const onOpenWallet = () => {
    setWalletNote(false);
    if (noteTimer.current !== null) window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => {
      noteTimer.current = null;
      if (document.visibilityState === 'visible' && document.hasFocus()) setWalletNote(true);
    }, 1_800);
  };
  useEffect(() => () => {
    if (noteTimer.current !== null) window.clearTimeout(noteTimer.current);
  }, []);
  // A new tab or amount is a new request: the note no longer applies.
  const requestKey = `${tab}|${payUrl ?? ''}`;
  const [notedFor, setNotedFor] = useState(requestKey);
  if (notedFor !== requestKey) {
    setNotedFor(requestKey);
    setWalletNote(false);
  }

  return (
    <div className="page narrow support">
      <article className="prose">
        <div className="page-head">
          <h1>Find Solume useful?</h1>
        </div>
        <p>
          Solume is completely free to use, but it isn’t free to run. Hosting, infrastructure and ongoing development all have a cost. If you find Solume useful and
          would like to help keep it running and support continued development, you can buy me a coffee.
        </p>

        <div className="seg support-tabs" role="tablist" aria-label="Support method">
          {(
            [
              ['card', 'Card'],
              ['SOL', 'SOL'],
              ['USDC', 'USDC'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              className={tab === k ? 'active' : ''}
              aria-selected={tab === k}
              onClick={() => {
                setTab(k);
                setAmount(''); // an amount is in the selected asset's units: never carried from SOL to USDC
              }}
            >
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
                <Icon name="heart" size={13} /> Buy me a coffee
              </a>
            ) : (
              <p className="muted support-unset">Card support is not set up yet.</p>
            )}
          </section>
        ) : null}

        {c && asset ? (
          <section className="support-panel" aria-label={asset}>
            <p>
              <strong>{asset === 'SOL' ? 'SOL on Solana' : 'USDC on Solana'}</strong> — a direct transfer to the public Solume support wallet, as an unsigned Solana Pay
              request your wallet reviews and signs. No wallet connection is needed on this page; choose an amount, or leave it blank and set it in your wallet.
            </p>
            <p className="warn-text support-warn">
              <Icon name="warn" size={12} /> Only send {asset} on Solana.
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
                  {/*
                    A genuine link to the solana: URI, navigated by the supporter's own click (no window.open, no _blank, no
                    wallet SDK): the browser hands a registered wallet the request. A desktop with nothing registered for the
                    scheme does nothing at all, so a quiet note points at the QR and the copy actions after a moment — browsers
                    give no dependable cross-wallet confirmation, hence the question mark.
                  */}
                  <a className="support-btn" href={payUrl} title="Open in a Solana wallet that handles Solana Pay links" onClick={onOpenWallet}>
                    Open in wallet
                  </a>
                  {walletNote ? (
                    <p className="muted small support-note" role="status">
                      No wallet opened? Scan the QR code with your Solana wallet or copy the payment link below.
                    </p>
                  ) : null}
                  <div className="support-address">
                    <span className="muted small">Or send {asset === 'SOL' ? 'SOL' : 'USDC (Solana)'} to the Solume support wallet</span>
                    <code>{address}</code>
                    <CopyButton value={address} label={`Solume support wallet address (${asset} on Solana)`} />
                  </div>
                  <div className="support-address">
                    <span className="muted small">Solana Pay link{asset === 'USDC' ? ' (includes the USDC mint)' : ''}</span>
                    <code className="support-uri">{payUrl}</code>
                    <CopyButton value={payUrl} label={`Solana Pay link for ${asset}`} />
                  </div>
                  {asset === 'USDC' ? (
                    <p className="muted small">
                      Canonical Solana USDC only (mint <code>{c.usdcMint}</code>). USDC on any other network cannot be recovered.
                    </p>
                  ) : (
                    <p className="muted small">Solana mainnet only. Your wallet shows the request as “{c.label}”.</p>
                  )}
                </div>
              </div>
            ) : (
              <p className="muted support-unset">Crypto support is not set up yet.</p>
            )}
          </section>
        ) : null}

        <section className="support-social" aria-label="Find Solume elsewhere">
          <p className="muted">Questions, feedback or a listing to suggest? Find me on</p>
          <SocialLinks />
        </section>
        <LegalLinks />
      </article>
    </div>
  );
}

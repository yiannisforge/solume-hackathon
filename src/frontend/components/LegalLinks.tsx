import { navigate } from '../hooks/useRouter';

/** The two policy pages, linked from the About and Support pages (no site footer by design). */
export function LegalLinks() {
  const go = (to: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    navigate(to);
  };
  return (
    <p className="legal-links muted small">
      <a href="/legal" onClick={go('/legal')}>
        Terms and risk disclosures
      </a>
      {' · '}
      <a href="/privacy" onClick={go('/privacy')}>
        Privacy
      </a>
    </p>
  );
}

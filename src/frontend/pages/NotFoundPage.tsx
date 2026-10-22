import { navigate } from '../hooks/useRouter';

/** Unknown paths (the Worker answers 404 itself for retired internal routes such as /status). */
export function NotFoundPage() {
  return (
    <div className="page narrow">
      <article className="prose">
        <div className="page-head">
          <h1>Page not found</h1>
        </div>
        <p>There is nothing at this address.</p>
        <p>
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
          >
            Back to Markets
          </a>
        </p>
      </article>
    </div>
  );
}

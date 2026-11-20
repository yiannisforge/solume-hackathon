import { useEffect } from 'react';

/** Sets the document title and meta description for a page while it is mounted; the previous values return on unmount. */
export function usePageMeta(title: string, description: string): void {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const previous = { title: document.title, description: meta?.content ?? null };
    document.title = title;
    if (meta) meta.content = description;
    return () => {
      document.title = previous.title;
      if (meta && previous.description !== null) meta.content = previous.description;
    };
  }, [title, description]);
}

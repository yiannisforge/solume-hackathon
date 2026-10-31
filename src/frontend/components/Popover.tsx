import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';

export interface TriggerAttrs {
  'aria-expanded': boolean;
  'aria-controls': string;
  'aria-haspopup': 'dialog' | 'listbox';
  onClick: () => void;
  ref: RefObject<HTMLButtonElement | null>;
}

interface PopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The trigger button, rendered by the caller with the given attributes. */
  trigger: (attrs: TriggerAttrs) => ReactNode;
  /** Accessible name of the panel. */
  label: string;
  /** `dialog` for a filters panel, `listbox` for a menu (the children render the options). */
  role?: 'dialog' | 'listbox';
  /** Right-align the panel to the trigger (default left). */
  align?: 'left' | 'right';
  className?: string;
  children: ReactNode;
}

/**
 * Anchored panel on wide screens and a bottom sheet on phones (CSS decides). Escape and a click outside close it;
 * focus moves into the panel on open and returns to the trigger on close. No motion beyond the shared 150 ms state
 * transition, no scrim blur: the sheet simply sits over a dimmed page.
 */
export function Popover({ open, onOpenChange, trigger, label, role = 'dialog', align = 'left', className, children }: PopoverProps) {
  const id = useId();
  const panelId = `pop-${id}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (!open) {
      if (wasOpen.current) triggerRef.current?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    const close = () => onOpenChange(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    const first = panelRef.current?.querySelector<HTMLElement>('[data-autofocus], [role="option"][aria-selected="true"], button, input');
    first?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open, onOpenChange]);

  return (
    <div className={`popover-anchor ${className ?? ''}`.trim()}>
      {trigger({ 'aria-expanded': open, 'aria-controls': panelId, 'aria-haspopup': role, onClick: () => onOpenChange(!open), ref: triggerRef })}
      {open ? (
        <>
          <div className="popover-scrim" aria-hidden="true" />
          <div id={panelId} ref={panelRef} className={`popover popover-${align}`} role={role} aria-label={label} aria-modal={role === 'dialog' ? true : undefined} tabIndex={-1}>
            {children}
          </div>
        </>
      ) : null}
    </div>
  );
}

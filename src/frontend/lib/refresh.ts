/**
 * Manual revalidation. The Live pill asks every mounted API hook to fetch again — the same requests the page already
 * makes (no new upstream call, no extra schedule). One refresh at a time: while the requests it started are in flight
 * the pill is busy and another press is ignored; a refresh that nothing answers stops being busy on its own.
 */
import { useSyncExternalStore } from 'react';

export interface RefreshState {
  /** Bumped by each manual refresh: a hook refetches when it changes. */
  epoch: number;
  /** A manual refresh is in progress (its requests have not all answered yet). */
  busy: boolean;
  /** API requests in flight right now (polls included). */
  inFlight: number;
}

const MIN_BUSY_MS = 600;
const MAX_BUSY_MS = 20_000;
/** Hooks start their requests after React re-renders; if none does (nothing mounted), the busy state ends shortly. */
const SETTLE_MS = 400;

let epoch = 0;
let inFlight = 0;
let busy = false;
let busySince = 0;
let cap: ReturnType<typeof setTimeout> | null = null;
let snapshot: RefreshState = { epoch, busy, inFlight };
const listeners = new Set<() => void>();

function emit(): void {
  snapshot = { epoch, busy, inFlight };
  listeners.forEach((l) => l());
}

function settle(): void {
  if (!busy) return;
  busy = false;
  if (cap !== null) clearTimeout(cap);
  cap = null;
  emit();
}

/** The busy state ends once nothing is in flight, never before the spinner has been visible for a moment. */
function settleWhenIdle(): void {
  if (!busy || inFlight > 0) return;
  const wait = Math.max(0, busySince + MIN_BUSY_MS - Date.now());
  setTimeout(() => {
    if (inFlight === 0) settle();
  }, wait);
}

/** Start a manual refresh. False while one is already in progress (the press is ignored). */
export function requestRefresh(): boolean {
  if (busy) return false;
  busy = true;
  busySince = Date.now();
  epoch++;
  cap = setTimeout(settle, MAX_BUSY_MS);
  setTimeout(settleWhenIdle, SETTLE_MS);
  emit();
  return true;
}

/** Marks one API request in flight; call the returned function when it settles (idempotent). */
export function beginRequest(): () => void {
  inFlight++;
  emit();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    inFlight--;
    emit();
    settleWhenIdle();
  };
}

export function refreshState(): RefreshState {
  return snapshot;
}

/** Only for tests: forget every in-flight request and busy state. */
export function resetRefreshForTests(): void {
  epoch = 0;
  inFlight = 0;
  busy = false;
  if (cap !== null) clearTimeout(cap);
  cap = null;
  emit();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useRefresh(): RefreshState {
  return useSyncExternalStore(subscribe, refreshState, refreshState);
}

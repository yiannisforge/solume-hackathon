/**
 * The manual refresh store behind the Live pill: one refresh at a time, the epoch every API hook refetches on, the
 * busy state that ends once the requests it started have answered (never before the spinner was visible).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { beginRequest, refreshState, requestRefresh, resetRefreshForTests } from '../src/frontend/lib/refresh';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('manual refresh', () => {
  beforeEach(() => resetRefreshForTests());

  it('bumps the epoch once per press, ignores a press while busy, and settles once every request has answered', async () => {
    expect(refreshState()).toMatchObject({ epoch: 0, busy: false, inFlight: 0 });
    expect(requestRefresh()).toBe(true);
    expect(refreshState()).toMatchObject({ epoch: 1, busy: true });
    expect(requestRefresh()).toBe(false);
    expect(refreshState().epoch).toBe(1);
    const done = beginRequest();
    const done2 = beginRequest();
    expect(refreshState().inFlight).toBe(2);
    done();
    done(); // idempotent
    expect(refreshState().inFlight).toBe(1);
    done2();
    expect(refreshState().inFlight).toBe(0);
    // Not before the minimum visible time.
    expect(refreshState().busy).toBe(true);
    await sleep(800);
    expect(refreshState().busy).toBe(false);
    expect(requestRefresh()).toBe(true);
    expect(refreshState().epoch).toBe(2);
  });

  it('a refresh that nothing answers stops being busy on its own; polls in flight never make the pill busy', async () => {
    const done = beginRequest();
    expect(refreshState()).toMatchObject({ busy: false, inFlight: 1 });
    done();
    expect(requestRefresh()).toBe(true);
    await sleep(800);
    expect(refreshState()).toMatchObject({ busy: false, inFlight: 0 });
  });
});

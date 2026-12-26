import { describe, expect, it, vi } from 'vitest';
import { createWakeLockController, type WakeLockLike, type WakeLockSentinelLike } from './wake-lock';

interface FakeSentinel extends WakeLockSentinelLike {
  readonly releaseMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  emitRelease(): void;
}

function createFakeSentinel(): FakeSentinel {
  let released = false;
  const listeners = new Set<() => void>();

  const emitRelease = () => {
    if (released) return;
    released = true;
    for (const listener of [...listeners]) {
      listeners.delete(listener);
      listener();
    }
  };

  const releaseMock = vi.fn(async () => {
    emitRelease();
  });

  return {
    get released() {
      return released;
    },
    release: releaseMock,
    releaseMock,
    addEventListener(type, listener, options) {
      if (type !== 'release') return;
      if (options?.once) {
        const once = () => {
          listeners.delete(once);
          listener();
        };
        listeners.add(once);
      } else {
        listeners.add(listener);
      }
    },
    emitRelease,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeWakeLock() {
  const sentinels: FakeSentinel[] = [];
  const request = vi.fn((type: 'screen'): Promise<WakeLockSentinelLike> => {
    expect(type).toBe('screen');
    const sentinel = createFakeSentinel();
    sentinels.push(sentinel);
    return Promise.resolve(sentinel);
  });

  return {
    wakeLock: { request } satisfies WakeLockLike,
    request,
    sentinels,
    activeCount: () => sentinels.filter((lock) => !lock.released).length,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('createWakeLockController', () => {
  it('requests once across repeated Esc pause/resume cycles and releases on journal', async () => {
    const fake = createFakeWakeLock();
    let canHold = true;
    const controller = createWakeLockController({
      wakeLock: fake.wakeLock,
      canHold: () => canHold,
    });

    // Dream starts.
    controller.acquire();
    await flushMicrotasks();

    // Two Esc -> pause -> Esc -> resume cycles while tab stays visible.
    controller.acquire();
    controller.acquire();
    await flushMicrotasks();

    expect(fake.request).toHaveBeenCalledTimes(1);
    expect(fake.activeCount()).toBe(1);

    // Entering the journal releases the lock.
    canHold = false;
    controller.release();
    await flushMicrotasks();

    expect(fake.sentinels[0]?.releaseMock).toHaveBeenCalledTimes(1);
    expect(fake.activeCount()).toBe(0);
  });

  it('does not start a second request while one is still in flight', async () => {
    const first = createDeferred<FakeSentinel>();
    const request = vi.fn(() => first.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    controller.acquire();
    controller.acquire();

    expect(request).toHaveBeenCalledTimes(1);

    const sentinel = createFakeSentinel();
    first.resolve(sentinel);
    await flushMicrotasks();

    expect(sentinel.released).toBe(false);
    controller.release();
    expect(sentinel.releaseMock).toHaveBeenCalledTimes(1);
    expect(sentinel.released).toBe(true);
  });

  it('immediately releases a late-resolving lock after release()', async () => {
    const deferred = createDeferred<FakeSentinel>();
    const request = vi.fn(() => deferred.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    controller.release();

    const late = createFakeSentinel();
    deferred.resolve(late);
    await flushMicrotasks();

    expect(late.releaseMock).toHaveBeenCalledTimes(1);
    expect(late.released).toBe(true);
  });

  it('keeps the in-flight guard for a newer request when an older request settles late', async () => {
    const first = createDeferred<FakeSentinel>();
    const second = createDeferred<FakeSentinel>();
    const request = vi.fn<WakeLockLike['request']>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    controller.release();
    controller.acquire();
    expect(request).toHaveBeenCalledTimes(2);

    const stale = createFakeSentinel();
    first.resolve(stale);
    await flushMicrotasks();

    expect(stale.releaseMock).toHaveBeenCalledTimes(1);
    expect(stale.released).toBe(true);

    // Second request is still in flight, so acquire() must not trigger a third request.
    controller.acquire();
    expect(request).toHaveBeenCalledTimes(2);

    const fresh = createFakeSentinel();
    second.resolve(fresh);
    await flushMicrotasks();

    expect(fresh.released).toBe(false);
    controller.release();
    expect(fresh.released).toBe(true);
  });

  it('acquires a new lock after the browser emits a release event', async () => {
    const fake = createFakeWakeLock();
    const controller = createWakeLockController({
      wakeLock: fake.wakeLock,
      canHold: () => true,
    });

    controller.acquire();
    await flushMicrotasks();
    expect(fake.request).toHaveBeenCalledTimes(1);
    expect(fake.activeCount()).toBe(1);

    // Tab went to the background; browser released the sentinel.
    fake.sentinels[0]?.emitRelease();
    expect(fake.activeCount()).toBe(0);

    // Returning from pause acquires a fresh sentinel.
    controller.acquire();
    await flushMicrotasks();

    expect(fake.request).toHaveBeenCalledTimes(2);
    expect(fake.activeCount()).toBe(1);

    controller.release();
    expect(fake.sentinels[1]?.releaseMock).toHaveBeenCalledTimes(1);
    expect(fake.activeCount()).toBe(0);
  });

  it('releases immediately if canHold() becomes false before resolution', async () => {
    const deferred = createDeferred<FakeSentinel>();
    const request = vi.fn(() => deferred.promise);
    let canHold = false;
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => canHold,
    });

    controller.acquire();
    expect(request).not.toHaveBeenCalled();

    canHold = true;
    controller.acquire();
    expect(request).toHaveBeenCalledTimes(1);

    canHold = false;
    const sentinel = createFakeSentinel();
    deferred.resolve(sentinel);
    await flushMicrotasks();

    expect(sentinel.releaseMock).toHaveBeenCalledTimes(1);
    expect(sentinel.released).toBe(true);
  });

  it('safely ignores missing wakeLock and rejected or throwing requests', async () => {
    const missing = createWakeLockController({ wakeLock: null, canHold: () => true });
    expect(() => missing.acquire()).not.toThrow();
    expect(() => missing.release()).not.toThrow();

    const undef = createWakeLockController({ canHold: () => true });
    expect(() => undef.acquire()).not.toThrow();
    expect(() => undef.release()).not.toThrow();

    const sentinel = createFakeSentinel();
    const request = vi
      .fn<WakeLockLike['request']>()
      .mockRejectedValueOnce(new Error('not allowed'))
      .mockImplementationOnce(() => {
        throw new Error('sync failure');
      })
      .mockResolvedValueOnce(sentinel);

    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(1);

    controller.acquire();
    expect(request).toHaveBeenCalledTimes(2);

    controller.acquire();
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(3);
    expect(sentinel.released).toBe(false);

    controller.release();
    expect(sentinel.released).toBe(true);
  });

  it('retries once when an in-flight request rejects after a newer acquire() call', async () => {
    const first = createDeferred<FakeSentinel>();
    const second = createDeferred<FakeSentinel>();
    const request = vi
      .fn<WakeLockLike['request']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    // Returning from background / pressing "Продолжить" while first request is still pending.
    controller.acquire();
    expect(request).toHaveBeenCalledTimes(1);

    first.reject(new Error('tab was hidden'));
    await flushMicrotasks();

    expect(request).toHaveBeenCalledTimes(2);
    const fresh = createFakeSentinel();
    second.resolve(fresh);
    await flushMicrotasks();
    expect(fresh.released).toBe(false);

    controller.release();
    expect(fresh.released).toBe(true);
  });

  it('does not loop retries when the retried request also rejects', async () => {
    const first = createDeferred<FakeSentinel>();
    const second = createDeferred<FakeSentinel>();
    const request = vi
      .fn<WakeLockLike['request']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    controller.acquire();
    first.reject(new Error('first failed'));
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(2);

    second.reject(new Error('second failed'));
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('retries once when an in-flight request resolves already released after a newer acquire() call', async () => {
    const first = createDeferred<FakeSentinel>();
    const second = createDeferred<FakeSentinel>();
    const request = vi
      .fn<WakeLockLike['request']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => true,
    });

    controller.acquire();
    controller.acquire();

    const releasedLock = createFakeSentinel();
    releasedLock.emitRelease();
    first.resolve(releasedLock);
    await flushMicrotasks();

    expect(request).toHaveBeenCalledTimes(2);
    const fresh = createFakeSentinel();
    second.resolve(fresh);
    await flushMicrotasks();
    expect(fresh.released).toBe(false);

    controller.release();
    expect(fresh.released).toBe(true);
  });

  it('cancels a pending retry when entering the journal or calling release()', async () => {
    const first = createDeferred<FakeSentinel>();
    let canHold = true;
    const request = vi.fn<WakeLockLike['request']>().mockReturnValueOnce(first.promise);
    const controller = createWakeLockController({
      wakeLock: { request },
      canHold: () => canHold,
    });

    controller.acquire();
    controller.acquire();
    // Moving to the journal cancels the retry.
    canHold = false;
    first.reject(new Error('failed'));
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(1);

    // Calling release() also cancels the retry even when canHold() stays true.
    canHold = true;
    const second = createDeferred<FakeSentinel>();
    request.mockReturnValueOnce(second.promise);
    controller.acquire();
    controller.acquire();
    controller.release();
    const stale = createFakeSentinel();
    stale.emitRelease();
    second.resolve(stale);
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(2);
  });
});

import { normalizeSeed } from '@dream/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOURNAL_STORAGE_KEY, browserStorage, createDreamJournal, type SeededSummary } from './storage';

/** A Map-backed `Storage`. */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => void data.delete(key),
    setItem: (key, value) => void data.set(key, String(value)),
  };
}

/** A `Storage` whose every method throws, like a blocked or full one. */
function brokenStorage(): Storage {
  const fail = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  return {
    get length() {
      return fail();
    },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  };
}

/** Lists active claim keys created for concurrent coordination under a journal prefix. */
function claimKeys(storage: Storage, prefix = JOURNAL_STORAGE_KEY): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key && key.startsWith(`${prefix}:claim:`)) {
      keys.push(key);
    }
  }
  return keys;
}

/** Lists independent entry keys stored under a journal prefix. */
function entryKeys(storage: Storage, prefix = JOURNAL_STORAGE_KEY): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key && key.startsWith(`${prefix}:entry:`)) {
      keys.push(key);
    }
  }
  return keys;
}

/**
 * Wraps a shared `Storage` to run `onIntercept` during the Nth `getItem(targetKey)`.
 * When `returnStale` is true, returns the value observed before `onIntercept` ran,
 * modeling two tabs completing reads before either write becomes visible.
 */
function interceptingStorage(
  base: Storage,
  targetKey: string,
  targetReadIndex: number,
  returnStale: boolean,
  onIntercept: () => void,
): Storage {
  let reads = 0;
  let active = false;
  return {
    get length() {
      return base.length;
    },
    clear: () => base.clear(),
    key: (index) => base.key(index),
    removeItem: (key) => base.removeItem(key),
    setItem: (key, value) => base.setItem(key, value),
    getItem: (key) => {
      const stale = base.getItem(key);
      if (key === targetKey && !active) {
        reads += 1;
        if (reads === targetReadIndex) {
          active = true;
          try {
            onIntercept();
          } finally {
            active = false;
          }
          return returnStale ? stale : base.getItem(key);
        }
      }
      return stale;
    },
  };
}

const seeds = ['DREAM-8F72-A19C-37B2', 'DREAM-0000-0000-0000', 'DREAM-C0DE-BEEF-0451'].map(normalizeSeed);
const summaryOf = (index: number): SeededSummary => ({ seed: seeds[index % seeds.length]! });
const date = new Date('2026-10-02T21:00:00Z');

afterEach(() => { vi.unstubAllGlobals(); });

describe('cross-tab numbering', () => {
  it('queues both writers before reading and numbers them in lock order', async () => {
    const shared = memoryStorage();
    const writers: (() => void)[] = [];
    const request = vi.fn((_key: string, commit: () => unknown) =>
      new Promise((resolve) => writers.push(() => resolve(commit()))),
    );
    vi.stubGlobal('navigator', { locks: { request } });
    const a = createDreamJournal(() => shared);
    const b = createDreamJournal(() => shared);
    const first = a.record(summaryOf(0), date);
    const second = b.record(summaryOf(1), date);
    expect(request.mock.calls.map(([key]) => key)).toEqual([JOURNAL_STORAGE_KEY, JOURNAL_STORAGE_KEY]);
    expect(shared.length).toBe(0);
    writers[1]!();
    writers[0]!();
    const [one, two] = await Promise.all([second, first]);
    expect([one.number, two.number]).toEqual([1, 2]);
    expect(createDreamJournal(() => shared).entries()).toEqual([one, two]);
  });

  it.each([false, true])('waits for the transaction when Web Locks are unavailable (denied: %s)', async (denied) => {
    const shared = memoryStorage();
    const gate = { onsuccess: () => {} };
    const transaction = vi.fn(() => ({ objectStore: () => ({ get: () => gate }) }));
    const open = { result: { transaction, close: vi.fn() }, onsuccess: () => {} };
    const request = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', denied ? { locks: { request } } : {});
    vi.stubGlobal('indexedDB', { open: () => open });
    const journal = createDreamJournal(() => shared);
    const pending = journal.record(summaryOf(0), date);
    await Promise.resolve();
    open.onsuccess();
    expect(transaction).toHaveBeenCalledWith('writers', 'readwrite');
    expect(shared.length).toBe(0);
    gate.onsuccess();
    expect(journal.entries()).toEqual([await pending]);
  });

  it('still returns one card when the browser denies a lock', async () => {
    const request = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { locks: { request } });
    const shared = memoryStorage();
    const journal = createDreamJournal(() => shared);
    const entry = await journal.record(summaryOf(0), date);
    expect(journal.entries()).toEqual([entry]);
    expect(request).toHaveBeenCalledOnce();
  });

  it('falls back once when IndexedDB open fails', async () => {
    const shared = memoryStorage();
    const open = { onerror: () => {} };
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('indexedDB', { open: () => open });
    const journal = createDreamJournal(() => shared);
    const pending = journal.record(summaryOf(0), date);
    await Promise.resolve();
    open.onerror();
    const entry = await pending;
    expect(journal.entries()).toEqual([entry]);
    expect(entryKeys(shared)).toHaveLength(1);
  });

  it('ignores a late IndexedDB open success after open.onblocked', async () => {
    const shared = memoryStorage();
    const transaction = vi.fn();
    const close = vi.fn();
    const open = {
      result: { transaction, close },
      onblocked: () => {},
      onsuccess: () => {},
    };
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('indexedDB', { open: () => open });
    const journal = createDreamJournal(() => shared);
    const pending = journal.record(summaryOf(0), date);
    await Promise.resolve();
    open.onblocked();
    const entry = await pending;
    open.onsuccess();
    expect(close).toHaveBeenCalledOnce();
    expect(transaction).not.toHaveBeenCalled();
    expect(journal.entries()).toEqual([entry]);
    expect(entryKeys(shared)).toHaveLength(1);
  });

  it('ignores a late request success after IndexedDB transaction abort', async () => {
    const shared = memoryStorage();
    const gate = { onsuccess: () => {} };
    const tx = { onabort: () => {}, objectStore: () => ({ get: () => gate }) };
    const close = vi.fn();
    const open = { result: { transaction: vi.fn(() => tx), close }, onsuccess: () => {} };
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('indexedDB', { open: () => open });
    const journal = createDreamJournal(() => shared);
    const pending = journal.record(summaryOf(0), date);
    await Promise.resolve();
    open.onsuccess();
    tx.onabort();
    const entry = await pending;
    gate.onsuccess();
    expect(close).toHaveBeenCalledOnce();
    expect(journal.entries()).toEqual([entry]);
    expect(entryKeys(shared)).toHaveLength(1);
  });
});

describe('createDreamJournal', () => {
  // Exercise the fallback independently of the test runtime's browser APIs.
  beforeEach(() => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('indexedDB', undefined);
  });

  it('numbers the dreams from 1 and keeps their seeds, summaries and dates', async () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage);
    expect(journal.nextNumber()).toBe(1);
    const first = await journal.record(summaryOf(0), date);
    const second = await journal.record(summaryOf(1), date);
    expect(first).toMatchObject({ number: 1, seed: seeds[0], date: '2026-10-02T21:00:00.000Z' });
    expect(second.number).toBe(2);
    expect(journal.nextNumber()).toBe(3);
    expect(claimKeys(storage)).toEqual([]);
    expect(entryKeys(storage)).toHaveLength(2);
    // A new page (a new journal object) reads the same.
    const again = createDreamJournal(() => storage);
    expect(again.entries()).toEqual([first, second]);
    expect(again.recentSeeds(5)).toEqual([seeds[0], seeds[1]]);
    expect(again.recentSeeds(1)).toEqual([seeds[1]]);
    expect(again.recentSeeds(0)).toEqual([]);
  });

  it('keeps only the last entries but goes on numbering', async () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage, { limit: 3 });
    for (let i = 0; i < 5; i++) await journal.record(summaryOf(i), date);
    expect(journal.entries().map((entry) => entry.number)).toEqual([3, 4, 5]);
    expect(journal.nextNumber()).toBe(6);
    expect(claimKeys(storage)).toEqual([]);
    expect(entryKeys(storage)).toHaveLength(3);
  });

  it('preserves both records and assigns distinct sequential numbers when two tabs interleave', async () => {
    const cases = [
      { label: 'before first claim', readIndex: 1, returnStale: true },
      { label: 'after first claim with stale read', readIndex: 2, returnStale: true },
      { label: 'after first claim with fresh read', readIndex: 2, returnStale: false },
    ];

    for (const testCase of cases) {
      const shared = memoryStorage();
      const secondTab = createDreamJournal(() => shared);
      let secondEntryPromise: ReturnType<typeof secondTab.record> | undefined;
      const firstView = interceptingStorage(shared, JOURNAL_STORAGE_KEY, testCase.readIndex, testCase.returnStale, () => {
        secondEntryPromise = secondTab.record(summaryOf(1), date);
      });
      const firstTab = createDreamJournal(() => firstView);
      const firstEntry = await firstTab.record(summaryOf(0), date);
      const secondEntry = await secondEntryPromise;

      expect(secondEntry, testCase.label).toBeDefined();
      expect([firstEntry.number, secondEntry!.number].sort((a, b) => a - b), testCase.label).toEqual([1, 2]);
      const expected = [firstEntry, secondEntry!].sort((a, b) => a.number - b.number);
      const freshReader = createDreamJournal(() => shared);
      expect(freshReader.entries(), testCase.label).toEqual(expected);
      expect(freshReader.recentSeeds(5), testCase.label).toEqual(expected.map((entry) => entry.seed));
      expect(claimKeys(shared), testCase.label).toEqual([]);
      expect(entryKeys(shared), testCase.label).toHaveLength(2);
    }
  });

  it('preserves both records when a second tab completes right before the first tab prunes (legacy readIndex 3)', async () => {
    const shared = memoryStorage();
    shared.setItem(
      JOURNAL_STORAGE_KEY,
      JSON.stringify([{ number: 1, seed: seeds[0], date: '2026-10-01T00:00:00.000Z', summary: summaryOf(0) }]),
    );
    const secondTab = createDreamJournal(() => shared, { limit: 2 });
    let secondEntryPromise: ReturnType<typeof secondTab.record> | undefined;
    // After writing its own independent entry (limit=2: legacy #1 + new entry),
    // the first tab may read the main key again during cleanup (readIndex 3).
    const firstView = interceptingStorage(shared, JOURNAL_STORAGE_KEY, 3, true, () => {
      secondEntryPromise = secondTab.record(summaryOf(2), date);
    });
    const firstTab = createDreamJournal(() => firstView, { limit: 2 });
    const firstEntry = await firstTab.record(summaryOf(1), date);
    const secondEntry = await secondEntryPromise;

    const freshReader = createDreamJournal(() => shared, { limit: 2 });
    if (secondEntry) {
      expect([firstEntry.number, secondEntry.number].sort((a, b) => a - b)).toEqual([2, 3]);
      expect(freshReader.entries().map((entry) => entry.number)).toEqual([2, 3]);
      expect(entryKeys(shared)).toHaveLength(2);
    } else {
      // If cleanup no longer touches the main key, record a second tab right after the first tab wrote its entry.
      const followUp = await secondTab.record(summaryOf(2), date);
      expect([firstEntry.number, followUp.number]).toEqual([2, 3]);
      expect(freshReader.entries().map((entry) => entry.number)).toEqual([2, 3]);
      expect(entryKeys(shared)).toHaveLength(2);
    }
    expect(claimKeys(shared)).toEqual([]);

    // Directly model the review race: tab B completes between tab A writing its entry key and running cleanup.
    const raceShared = memoryStorage();
    const tabB = createDreamJournal(() => raceShared);
    let tabBEntryPromise: ReturnType<typeof tabB.record> | undefined;
    let intercepted = false;
    const raceView: Storage = {
      get length() {
        return raceShared.length;
      },
      clear: () => raceShared.clear(),
      getItem: (key) => raceShared.getItem(key),
      key: (index) => raceShared.key(index),
      removeItem: (key) => raceShared.removeItem(key),
      setItem: (key, value) => {
        raceShared.setItem(key, value);
        if (!intercepted && key.startsWith(`${JOURNAL_STORAGE_KEY}:entry:`)) {
          intercepted = true;
          tabBEntryPromise = tabB.record(summaryOf(1), date);
        }
      },
    };
    const tabA = createDreamJournal(() => raceView);
    const tabAEntry = await tabA.record(summaryOf(0), date);
    const tabBEntry = await tabBEntryPromise;

    expect(intercepted).toBe(true);
    expect(tabBEntry).toBeDefined();
    expect([tabAEntry.number, tabBEntry!.number].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(createDreamJournal(() => raceShared).entries().map((entry) => entry.number)).toEqual([1, 2]);
    expect(claimKeys(raceShared)).toEqual([]);
    expect(entryKeys(raceShared)).toHaveLength(2);
  });

  it('preserves existing entries and respects limit under concurrent interleaving', async () => {
    const shared = memoryStorage();
    const seedJournal = createDreamJournal(() => shared);
    const existing1 = await seedJournal.record(summaryOf(0), date);
    const existing2 = await seedJournal.record(summaryOf(1), date);

    const secondTab = createDreamJournal(() => shared);
    let secondEntryPromise: ReturnType<typeof secondTab.record> | undefined;
    const firstView = interceptingStorage(shared, JOURNAL_STORAGE_KEY, 2, true, () => {
      secondEntryPromise = secondTab.record(summaryOf(2), date);
    });
    const firstTab = createDreamJournal(() => firstView);
    const firstEntry = await firstTab.record(summaryOf(0), date);
    const secondEntry = await secondEntryPromise;

    expect(secondEntry).toBeDefined();
    expect([firstEntry.number, secondEntry!.number].sort((a, b) => a - b)).toEqual([3, 4]);
    const expectedAll = [existing1, existing2, firstEntry, secondEntry!].sort((a, b) => a.number - b.number);
    expect(createDreamJournal(() => shared).entries()).toEqual(expectedAll);
    expect(createDreamJournal(() => shared).recentSeeds(5)).toEqual(expectedAll.map((entry) => entry.seed));
    expect(claimKeys(shared)).toEqual([]);

    for (const readIndex of [2, 3]) {
      const limitedShared = memoryStorage();
      const limitedSeed = createDreamJournal(() => limitedShared, { limit: 3 });
      await limitedSeed.record(summaryOf(0), date);
      await limitedSeed.record(summaryOf(1), date);
      const limitedSecond = createDreamJournal(() => limitedShared, { limit: 3 });
      let limitedSecondEntryPromise: ReturnType<typeof limitedSecond.record> | undefined;
      const limitedView = interceptingStorage(limitedShared, JOURNAL_STORAGE_KEY, readIndex, true, () => {
        limitedSecondEntryPromise = limitedSecond.record(summaryOf(2), date);
      });
      const limitedFirst = createDreamJournal(() => limitedView, { limit: 3 });
      const limitedFirstEntry = await limitedFirst.record(summaryOf(0), date);
      const limitedSecondEntry = await limitedSecondEntryPromise;

      expect(limitedSecondEntry).toBeDefined();
      expect([limitedFirstEntry.number, limitedSecondEntry!.number].sort((a, b) => a - b)).toEqual([3, 4]);
      const freshLimited = createDreamJournal(() => limitedShared, { limit: 3 });
      expect(freshLimited.entries().map((entry) => entry.number)).toEqual([2, 3, 4]);
      expect(freshLimited.nextNumber()).toBe(5);
      expect(claimKeys(limitedShared)).toEqual([]);
      expect(entryKeys(limitedShared)).toHaveLength(3);
    }
  });

  it('ignores expired claims older than 30s and respects fresh active claims', async () => {
    const shared = memoryStorage();
    const now = Date.now();
    shared.setItem(
      `${JOURNAL_STORAGE_KEY}:claim:stale`,
      JSON.stringify({ order: 1, base: 1, createdAt: now - 31_000 }),
    );
    const journal = createDreamJournal(() => shared);
    expect((await journal.record(summaryOf(0), date)).number).toBe(1);
    expect(claimKeys(shared)).toEqual([]);

    const freshShared = memoryStorage();
    freshShared.setItem(
      `${JOURNAL_STORAGE_KEY}:claim:fresh`,
      JSON.stringify({ order: 1, base: 1, createdAt: Date.now() }),
    );
    const freshJournal = createDreamJournal(() => freshShared);
    expect((await freshJournal.record(summaryOf(1), date)).number).toBe(2);
    expect(freshShared.getItem(`${JOURNAL_STORAGE_KEY}:claim:fresh`)).not.toBeNull();
  });

  it('merges unconsolidated buffered entries without leaking internal fields', () => {
    const shared = memoryStorage();
    const bufferedEntry = {
      number: 2,
      seed: seeds[1]!,
      date: '2026-10-02T21:00:00.000Z',
      summary: summaryOf(1),
    };
    shared.setItem(
      JOURNAL_STORAGE_KEY,
      JSON.stringify([{ number: 1, seed: seeds[0], date: '2026-10-02T20:00:00.000Z', summary: summaryOf(0) }]),
    );
    shared.setItem(`${JOURNAL_STORAGE_KEY}:entry:tok-2`, JSON.stringify({ ...bufferedEntry, token: 'tok-2' }));

    const journal = createDreamJournal(() => shared);
    expect(journal.entries()[1]).toEqual(bufferedEntry);
    expect('token' in journal.entries()[1]!).toBe(false);
    expect(journal.nextNumber()).toBe(3);
    expect(journal.recentSeeds(2)).toEqual([seeds[0], seeds[1]]);
  });

  it('works without storage: every dream is number 1', async () => {
    const journal = createDreamJournal(() => null);
    expect((await journal.record(summaryOf(0), date)).number).toBe(1);
    expect((await journal.record(summaryOf(1), date)).number).toBe(1);
    expect(journal.entries()).toEqual([]);
    expect(journal.recentSeeds(5)).toEqual([]);
  });

  it('survives a storage that throws on every call', async () => {
    const journal = createDreamJournal(brokenStorage);
    await expect(journal.record(summaryOf(0), date)).resolves.toMatchObject({ number: 1 });
    expect((await journal.record(summaryOf(0), date)).number).toBe(1);
    expect(journal.nextNumber()).toBe(1);
    expect(journal.entries()).toEqual([]);
  });

  it('survives a storage getter that throws', async () => {
    const journal = createDreamJournal(() => {
      throw new DOMException('Access is denied', 'SecurityError');
    });
    expect((await journal.record(summaryOf(0), date)).number).toBe(1);
  });

  it('goes on when the storage is full', async () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage);
    await journal.record(summaryOf(0), date);
    storage.setItem = () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    };
    expect((await journal.record(summaryOf(1), date)).number).toBe(2);
    expect(journal.entries()).toHaveLength(1);
  });

  it('cleans up its claim when entry write hits quota', async () => {
    const entryFailStorage = memoryStorage();
    const entryFailJournal = createDreamJournal(() => entryFailStorage);
    const originalSetEntry = entryFailStorage.setItem.bind(entryFailStorage);
    entryFailStorage.setItem = (key, value) => {
      if (key.startsWith(`${JOURNAL_STORAGE_KEY}:entry:`)) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      originalSetEntry(key, value);
    };
    expect((await entryFailJournal.record(summaryOf(0), date)).number).toBe(1);
    expect(claimKeys(entryFailStorage)).toEqual([]);
    expect(entryKeys(entryFailStorage)).toEqual([]);
  });

  it('ignores garbage in the storage', async () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage);
    storage.setItem(JOURNAL_STORAGE_KEY, '{not json');
    expect(journal.nextNumber()).toBe(1);
    storage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify({ number: 7 }));
    expect(journal.nextNumber()).toBe(1);
    storage.setItem(`${JOURNAL_STORAGE_KEY}:claim:bad`, '{broken');
    storage.setItem(`${JOURNAL_STORAGE_KEY}:entry:bad`, '{broken');
    storage.setItem(
      JOURNAL_STORAGE_KEY,
      JSON.stringify([
        { number: 4, seed: 'not a seed', date: '', summary: {} },
        { number: -1, seed: seeds[0], date: '', summary: {} },
        { number: 9, seed: seeds[1], date: '2026-10-01T00:00:00.000Z', summary: {} },
        null,
      ]),
    );
    expect(journal.entries().map((entry) => entry.number)).toEqual([9]);
    expect((await journal.record(summaryOf(0), date)).number).toBe(10);
  });
});

describe('entries of the v1.2 game', () => {
  // What the game build wrote under the same key: a summary of another shape.
  const gameEntry = {
    number: 7,
    seed: seeds[0],
    date: '2026-10-05T20:15:00.000Z',
    summary: {
      seed: seeds[0],
      engineVersion: 8,
      temperature: { asleep: 37.2, awake: 36.9 },
      duration: 192.4,
      locations: ['yard', 'fall', 'jam'],
      events: [{ id: 'thermometer', count: 1 }],
      strangestObject: { kind: 'will_clause', clause: 'cat' },
      wakeReason: 'tea_brought',
      heard: [{ motif: 'vacuum', source: 'cleaning', count: 3, firstSceneIndex: 1 }],
    },
  };

  it('are read, and the numbering goes on from them', async () => {
    const storage = memoryStorage();
    storage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify([gameEntry]));
    const journal = createDreamJournal(() => storage);
    expect(journal.entries()).toEqual([gameEntry]);
    expect(journal.recentSeeds(5)).toEqual([seeds[0]]);
    const next = await journal.record(summaryOf(1), date);
    expect(next.number).toBe(8);
    expect(journal.entries().map((entry) => entry.number)).toEqual([7, 8]);
  });
});

describe('browserStorage', () => {
  it('is null where there is no window', () => {
    expect(browserStorage()).toBeNull();
  });
});

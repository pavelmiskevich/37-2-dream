import { normalizeSeed } from '@dream/core';
import { describe, expect, it } from 'vitest';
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

/** Lists service keys created for concurrent coordination under a journal prefix. */
function serviceKeys(storage: Storage, prefix = JOURNAL_STORAGE_KEY): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key && (key.startsWith(`${prefix}:claim:`) || key.startsWith(`${prefix}:entry:`))) {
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

describe('createDreamJournal', () => {
  it('numbers the dreams from 1 and keeps their seeds, summaries and dates', () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage);
    expect(journal.nextNumber()).toBe(1);
    const first = journal.record(summaryOf(0), date);
    const second = journal.record(summaryOf(1), date);
    expect(first).toMatchObject({ number: 1, seed: seeds[0], date: '2026-10-02T21:00:00.000Z' });
    expect(second.number).toBe(2);
    expect(journal.nextNumber()).toBe(3);
    expect(serviceKeys(storage)).toEqual([]);
    // A new page (a new journal object) reads the same.
    const again = createDreamJournal(() => storage);
    expect(again.entries()).toEqual([first, second]);
    expect(again.recentSeeds(5)).toEqual([seeds[0], seeds[1]]);
    expect(again.recentSeeds(1)).toEqual([seeds[1]]);
    expect(again.recentSeeds(0)).toEqual([]);
  });

  it('keeps only the last entries but goes on numbering', () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage, { limit: 3 });
    for (let i = 0; i < 5; i++) journal.record(summaryOf(i), date);
    expect(journal.entries().map((entry) => entry.number)).toEqual([3, 4, 5]);
    expect(journal.nextNumber()).toBe(6);
    expect(serviceKeys(storage)).toEqual([]);
  });

  it('preserves both records and assigns distinct sequential numbers when two tabs interleave', () => {
    const cases = [
      { label: 'before first claim', readIndex: 1, returnStale: true },
      { label: 'after first claim with stale read', readIndex: 2, returnStale: true },
      { label: 'after first claim with fresh read', readIndex: 2, returnStale: false },
    ];

    for (const testCase of cases) {
      const shared = memoryStorage();
      const secondTab = createDreamJournal(() => shared);
      let secondEntry: ReturnType<typeof secondTab.record> | undefined;
      const firstView = interceptingStorage(shared, JOURNAL_STORAGE_KEY, testCase.readIndex, testCase.returnStale, () => {
        secondEntry = secondTab.record(summaryOf(1), date);
      });
      const firstTab = createDreamJournal(() => firstView);
      const firstEntry = firstTab.record(summaryOf(0), date);

      expect(secondEntry, testCase.label).toBeDefined();
      expect([firstEntry.number, secondEntry!.number].sort((a, b) => a - b), testCase.label).toEqual([1, 2]);
      expect(secondTab.entries(), testCase.label).toEqual(
        [firstEntry, secondEntry!].sort((a, b) => a.number - b.number),
      );
      expect(secondTab.recentSeeds(5), testCase.label).toEqual(
        [firstEntry, secondEntry!].sort((a, b) => a.number - b.number).map((entry) => entry.seed),
      );
      expect(serviceKeys(shared), testCase.label).toEqual([]);
    }
  });

  it('preserves existing entries and respects limit under concurrent interleaving', () => {
    const shared = memoryStorage();
    const seedJournal = createDreamJournal(() => shared);
    const existing1 = seedJournal.record(summaryOf(0), date);
    const existing2 = seedJournal.record(summaryOf(1), date);

    const secondTab = createDreamJournal(() => shared);
    let secondEntry: ReturnType<typeof secondTab.record> | undefined;
    const firstView = interceptingStorage(shared, JOURNAL_STORAGE_KEY, 2, true, () => {
      secondEntry = secondTab.record(summaryOf(2), date);
    });
    const firstTab = createDreamJournal(() => firstView);
    const firstEntry = firstTab.record(summaryOf(0), date);

    expect(secondEntry).toBeDefined();
    expect([firstEntry.number, secondEntry!.number].sort((a, b) => a - b)).toEqual([3, 4]);
    const expectedAll = [existing1, existing2, firstEntry, secondEntry!].sort((a, b) => a.number - b.number);
    expect(seedJournal.entries()).toEqual(expectedAll);
    expect(seedJournal.recentSeeds(5)).toEqual(expectedAll.map((entry) => entry.seed));
    expect(serviceKeys(shared)).toEqual([]);

    const limitedShared = memoryStorage();
    const limitedSeed = createDreamJournal(() => limitedShared, { limit: 3 });
    limitedSeed.record(summaryOf(0), date);
    limitedSeed.record(summaryOf(1), date);
    const limitedSecond = createDreamJournal(() => limitedShared, { limit: 3 });
    let limitedSecondEntry: ReturnType<typeof limitedSecond.record> | undefined;
    const limitedView = interceptingStorage(limitedShared, JOURNAL_STORAGE_KEY, 2, true, () => {
      limitedSecondEntry = limitedSecond.record(summaryOf(2), date);
    });
    const limitedFirst = createDreamJournal(() => limitedView, { limit: 3 });
    const limitedFirstEntry = limitedFirst.record(summaryOf(0), date);

    expect(limitedSecondEntry).toBeDefined();
    expect([limitedFirstEntry.number, limitedSecondEntry!.number].sort((a, b) => a - b)).toEqual([3, 4]);
    expect(limitedSeed.entries().map((entry) => entry.number)).toEqual([2, 3, 4]);
    expect(limitedSeed.nextNumber()).toBe(5);
    expect(serviceKeys(limitedShared)).toEqual([]);
  });

  it('ignores expired claims older than 30s and respects fresh active claims', () => {
    const shared = memoryStorage();
    const now = Date.now();
    shared.setItem(
      `${JOURNAL_STORAGE_KEY}:claim:stale`,
      JSON.stringify({ order: 1, base: 1, createdAt: now - 31_000 }),
    );
    const journal = createDreamJournal(() => shared);
    expect(journal.record(summaryOf(0), date).number).toBe(1);
    expect(serviceKeys(shared)).toEqual([]);

    const freshShared = memoryStorage();
    freshShared.setItem(
      `${JOURNAL_STORAGE_KEY}:claim:fresh`,
      JSON.stringify({ order: 1, base: 1, createdAt: Date.now() }),
    );
    const freshJournal = createDreamJournal(() => freshShared);
    expect(freshJournal.record(summaryOf(1), date).number).toBe(2);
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

  it('works without storage: every dream is number 1', () => {
    const journal = createDreamJournal(() => null);
    expect(journal.record(summaryOf(0), date).number).toBe(1);
    expect(journal.record(summaryOf(1), date).number).toBe(1);
    expect(journal.entries()).toEqual([]);
    expect(journal.recentSeeds(5)).toEqual([]);
  });

  it('survives a storage that throws on every call', () => {
    const journal = createDreamJournal(brokenStorage);
    expect(() => journal.record(summaryOf(0), date)).not.toThrow();
    expect(journal.record(summaryOf(0), date).number).toBe(1);
    expect(journal.nextNumber()).toBe(1);
    expect(journal.entries()).toEqual([]);
  });

  it('survives a storage getter that throws', () => {
    const journal = createDreamJournal(() => {
      throw new DOMException('Access is denied', 'SecurityError');
    });
    expect(journal.record(summaryOf(0), date).number).toBe(1);
  });

  it('goes on when the storage is full', () => {
    const storage = memoryStorage();
    const journal = createDreamJournal(() => storage);
    journal.record(summaryOf(0), date);
    storage.setItem = () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    };
    expect(journal.record(summaryOf(1), date).number).toBe(2);
    expect(journal.entries()).toHaveLength(1);
  });

  it('cleans up its claim when buffered entry write hits quota and retains buffer when consolidation hits quota', () => {
    const entryFailStorage = memoryStorage();
    const entryFailJournal = createDreamJournal(() => entryFailStorage);
    const originalSetEntry = entryFailStorage.setItem.bind(entryFailStorage);
    entryFailStorage.setItem = (key, value) => {
      if (key.startsWith(`${JOURNAL_STORAGE_KEY}:entry:`)) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      originalSetEntry(key, value);
    };
    expect(entryFailJournal.record(summaryOf(0), date).number).toBe(1);
    expect(serviceKeys(entryFailStorage)).toEqual([]);

    const consolidateFailStorage = memoryStorage();
    const consolidateFailJournal = createDreamJournal(() => consolidateFailStorage);
    consolidateFailJournal.record(summaryOf(0), date);
    const originalSetConsolidate = consolidateFailStorage.setItem.bind(consolidateFailStorage);
    consolidateFailStorage.setItem = (key, value) => {
      if (key === JOURNAL_STORAGE_KEY) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      originalSetConsolidate(key, value);
    };
    expect(consolidateFailJournal.record(summaryOf(1), date).number).toBe(2);
    expect(consolidateFailJournal.entries().map((entry) => entry.number)).toEqual([1, 2]);
  });

  it('ignores garbage in the storage', () => {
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
    expect(journal.record(summaryOf(0), date).number).toBe(10);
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

  it('are read, and the numbering goes on from them', () => {
    const storage = memoryStorage();
    storage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify([gameEntry]));
    const journal = createDreamJournal(() => storage);
    expect(journal.entries()).toEqual([gameEntry]);
    expect(journal.recentSeeds(5)).toEqual([seeds[0]]);
    const next = journal.record(summaryOf(1), date);
    expect(next.number).toBe(8);
    expect(journal.entries().map((entry) => entry.number)).toEqual([7, 8]);
  });
});

describe('browserStorage', () => {
  it('is null where there is no window', () => {
    expect(browserStorage()).toBeNull();
  });
});

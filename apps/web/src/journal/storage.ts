import { parseSeed, type DreamSeed } from '@dream/core';

/**
 * Local dream journal (spec §34, D-021): the dreams played on this device,
 * kept in `localStorage`. It stores only what the journal needs — the number,
 * the seed, the summary and the date — and is used for two things: numbering
 * the dreams and steering the choice of the next seed away from the last
 * ones (D-004). The dream itself never reads it.
 *
 * Storage is optional. Every access is wrapped: in a private window, with
 * storage disabled or full, the dream goes on, the journal simply forgets and
 * every dream is "СОН №1".
 */

/** What a journal keeps about a dream: a summary (the film's, D-027); the seed names the dream. */
export interface SeededSummary {
  seed: DreamSeed;
}

export interface JournalEntry<S extends SeededSummary = SeededSummary> {
  /** "СОН №…": 1 for the first dream on this device. */
  number: number;
  seed: DreamSeed;
  /** When the dream ended, ISO 8601 (the app's clock; the core has none). */
  date: string;
  summary: S;
}

export interface DreamJournal<S extends SeededSummary = SeededSummary> {
  /**
   * Recorded dreams, oldest first. Empty without storage. Entries written by
   * an older build (the v1.2 game) may carry a summary of another shape: only `number`,
   * `seed` and `date` are checked on reading.
   */
  entries(): JournalEntry<S>[];
  /** Number the next dream gets: one more than the last recorded, or 1. */
  nextNumber(): number;
  /** Seeds of the last `count` dreams, oldest first. */
  recentSeeds(count: number): DreamSeed[];
  /** Records a dream and returns its entry, numbered, even if it could not be saved. */
  record(summary: S, date: Date): Promise<JournalEntry<S>>;
}

export const JOURNAL_STORAGE_KEY = '37.2-dream/journal/v1';

/** Entries kept; older ones are dropped. Numbering goes on from the last one. */
export const JOURNAL_LIMIT = 100;

/** Lifetime of a concurrent-write claim before it is treated as abandoned. */
const CLAIM_TTL_MS = 30_000;

interface StoredClaim {
  order: number;
  base?: number;
  createdAt: number;
}

interface ActiveClaim extends StoredClaim {
  token: string;
}

interface BufferedEntryRecord<S extends SeededSummary> {
  storageKey: string;
  token: string;
  entry: JournalEntry<S>;
}

let fallbackTokenCounter = 0;

/** `window.localStorage`, or null where even touching it throws (e.g. blocked cookies). */
export function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getStorage(resolve: () => Storage | null): Storage | null {
  try {
    return resolve();
  } catch {
    return null;
  }
}

function safeGetItem(store: Storage, storageKey: string): string | null {
  try {
    return store.getItem(storageKey);
  } catch {
    return null;
  }
}

function safeSetItem(store: Storage, storageKey: string, value: string): boolean {
  try {
    store.setItem(storageKey, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveItem(store: Storage, storageKey: string): void {
  try {
    store.removeItem(storageKey);
  } catch {
    // Ignore cleanup failures when storage is blocked or unavailable.
  }
}

/** Snapshots matching keys first so subsequent removals cannot shift indices. */
function listKeysWithPrefix(store: Storage, prefix: string): string[] {
  const keys: string[] = [];
  try {
    const length = store.length;
    for (let i = 0; i < length; i += 1) {
      const storageKey = store.key(i);
      if (storageKey !== null && storageKey.startsWith(prefix)) {
        keys.push(storageKey);
      }
    }
  } catch {
    return keys;
  }
  return keys;
}

function createToken(now: number): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      const bytes = new Uint8Array(8);
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // Fall back to a local monotonic token if Web Crypto is unavailable or throws.
  }
  fallbackTokenCounter += 1;
  return `${now.toString(36)}-${fallbackTokenCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isEntry<S extends SeededSummary>(value: unknown): value is JournalEntry<S> {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<Record<keyof JournalEntry<S>, unknown>>;
  return (
    isPositiveInteger(entry.number) &&
    typeof entry.seed === 'string' &&
    parseSeed(entry.seed) === entry.seed &&
    typeof entry.date === 'string' &&
    typeof entry.summary === 'object' &&
    entry.summary !== null
  );
}

function toPublicEntry<S extends SeededSummary>(entry: JournalEntry<S>): JournalEntry<S> {
  return {
    number: entry.number,
    seed: entry.seed,
    date: entry.date,
    summary: entry.summary,
  };
}

function parseClaim(raw: string | null): StoredClaim | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const claim = parsed as Partial<Record<keyof StoredClaim, unknown>>;
    if (!isPositiveInteger(claim.order)) return null;
    if (typeof claim.createdAt !== 'number' || !Number.isFinite(claim.createdAt)) return null;
    if (claim.base !== undefined && !isPositiveInteger(claim.base)) return null;
    return claim.base === undefined
      ? { order: claim.order, createdAt: claim.createdAt }
      : { order: claim.order, base: claim.base, createdAt: claim.createdAt };
  } catch {
    return null;
  }
}

function compareClaims(a: ActiveClaim, b: ActiveClaim): number {
  if (a.order !== b.order) return a.order - b.order;
  if (a.token < b.token) return -1;
  if (a.token > b.token) return 1;
  return 0;
}

function entrySignature<S extends SeededSummary>(entry: JournalEntry<S>): string {
  return `${entry.number}\0${entry.seed}\0${entry.date}`;
}

function mergeEntries<S extends SeededSummary>(
  mainEntries: readonly JournalEntry<S>[],
  buffered: readonly BufferedEntryRecord<S>[],
): JournalEntry<S>[] {
  const seenTokens = new Set<string>();
  const seenSignatures = new Set<string>();
  const merged: JournalEntry<S>[] = [];

  for (const entry of mainEntries) {
    const signature = entrySignature(entry);
    if (seenSignatures.has(signature)) continue;
    seenSignatures.add(signature);
    merged.push(toPublicEntry(entry));
  }

  for (const record of buffered) {
    if (seenTokens.has(record.token)) continue;
    const signature = entrySignature(record.entry);
    if (seenSignatures.has(signature)) continue;
    seenTokens.add(record.token);
    seenSignatures.add(signature);
    merged.push(toPublicEntry(record.entry));
  }

  merged.sort((a, b) => a.number - b.number);
  return merged;
}

function nextNumberOf<S extends SeededSummary>(entries: readonly JournalEntry<S>[]): number {
  return entries.reduce((max, entry) => Math.max(max, entry.number), 0) + 1;
}

export interface DreamJournalOptions {
  key?: string;
  limit?: number;
}

/**
 * In browsers without Web Locks (e.g. plain HTTP), a readwrite transaction
 * on the same store serializes tabs. No journal data is written to IndexedDB.
 * Run the synchronous localStorage update while the transaction is active.
 */
function withTransaction<T>(key: string, write: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(key, 1);
    let finished = false;
    const fail = () => {
      finished = true;
      reject(new Error('Journal transaction unavailable'));
    };
    open.onblocked = open.onerror = fail;
    open.onupgradeneeded = () => open.result.createObjectStore('writers');
    open.onsuccess = () => {
      const db = open.result;
      try {
        if (finished) return;
        const tx = db.transaction('writers', 'readwrite');
        tx.onabort = fail;
        const request = tx.objectStore('writers').get(key);
        request.onsuccess = () => {
          if (finished) return;
          try {
            resolve(write());
          } catch (error) {
            reject(error);
          }
        };
      } catch {
        fail();
      } finally {
        db.close();
      }
    };
  });
}

/** Serialize the entire read/number/store operation, including the first read. */
async function withJournalLock<T>(key: string, write: () => T): Promise<T> {
  let started = false;
  const commit = () => {
    started = true;
    return write();
  };
  try {
    if (globalThis.navigator?.locks) return await navigator.locks.request(key, commit);
  } catch (error) {
    // A failed write must never be retried as a second dream.
    if (started) throw error;
  }
  try {
    if (typeof indexedDB !== 'undefined') return await withTransaction(key, commit);
  } catch (error) {
    if (started) throw error;
  }
  // If coordination is blocked, keep the independent entries and best-effort
  // claim ordering. The viewer still gets a card even without storage.
  return write();
}

/**
 * Each new record has its own key. Legacy arrays are only removed once
 * every legacy entry has been superseded by at least limit newer entries.
 */
export function createDreamJournal<S extends SeededSummary = SeededSummary>(
  storage: () => Storage | null = browserStorage,
  { key = JOURNAL_STORAGE_KEY, limit = JOURNAL_LIMIT }: DreamJournalOptions = {},
): DreamJournal<S> {
  const claimPrefix = `${key}:claim:`;
  const entryPrefix = `${key}:entry:`;

  const readMainEntries = (store: Storage): JournalEntry<S>[] => {
    const raw = safeGetItem(store, key);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((value): value is JournalEntry<S> => isEntry<S>(value)).map(toPublicEntry)
        : [];
    } catch {
      return [];
    }
  };

  const readStoredEntries = (store: Storage): BufferedEntryRecord<S>[] => {
    const records: BufferedEntryRecord<S>[] = [];
    for (const storageKey of listKeysWithPrefix(store, entryPrefix)) {
      const raw = safeGetItem(store, storageKey);
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isEntry<S>(parsed)) continue;
        const storedToken = (parsed as { token?: unknown }).token;
        const token =
          typeof storedToken === 'string' && storedToken.length > 0
            ? storedToken
            : storageKey.slice(entryPrefix.length);
        records.push({ storageKey, token, entry: toPublicEntry(parsed) });
      } catch {
        // Ignore malformed entry records.
      }
    }
    records.sort((a, b) => a.entry.number - b.entry.number || a.storageKey.localeCompare(b.storageKey));
    return records;
  };

  const readMergedWithTokens = (store: Storage): { entries: JournalEntry<S>[]; bufferedTokens: Set<string> } => {
    const mainEntries = readMainEntries(store);
    const independent = readStoredEntries(store);
    return {
      entries: mergeEntries(mainEntries, independent),
      bufferedTokens: new Set(independent.map((item) => item.token)),
    };
  };

  const read = (): JournalEntry<S>[] => {
    const store = getStorage(storage);
    if (!store) return [];
    const merged = readMergedWithTokens(store).entries;
    return limit > 0 ? merged.slice(-limit) : [];
  };

  const readActiveClaims = (store: Storage, now: number): ActiveClaim[] => {
    const claims: ActiveClaim[] = [];
    for (const storageKey of listKeysWithPrefix(store, claimPrefix)) {
      const claim = parseClaim(safeGetItem(store, storageKey));
      if (!claim || now - claim.createdAt > CLAIM_TTL_MS) continue;
      claims.push({ token: storageKey.slice(claimPrefix.length), ...claim });
    }
    return claims;
  };

  const removeExpiredClaims = (store: Storage, now: number): void => {
    for (const storageKey of listKeysWithPrefix(store, claimPrefix)) {
      const claim = parseClaim(safeGetItem(store, storageKey));
      if (claim && now - claim.createdAt > CLAIM_TTL_MS) {
        safeRemoveItem(store, storageKey);
      }
    }
  };

  /** Monotone cleanup: deletes only strictly-obsolete keys so concurrent tabs never drop recent entries. */
  const prune = (store: Storage, now: number): void => {
    removeExpiredClaims(store, now);
    const independent = readStoredEntries(store);
    if (limit <= 0) {
      for (const item of independent) {
        safeRemoveItem(store, item.storageKey);
      }
      safeRemoveItem(store, key);
      return;
    }
    if (independent.length > limit) {
      const obsolete = independent.slice(0, independent.length - limit);
      for (const item of obsolete) {
        safeRemoveItem(store, item.storageKey);
      }
    }
    if (independent.length >= limit) {
      const minKept = independent[independent.length - limit]!.entry.number;
      const mainEntries = readMainEntries(store);
      if (mainEntries.length > 0 && mainEntries.every((entry) => entry.number < minKept)) {
        safeRemoveItem(store, key);
      }
    }
  };

  const record = (summary: S, date: Date): JournalEntry<S> => {
    const isoDate = date.toISOString();
    const store = getStorage(storage);
    if (!store) {
      return { number: 1, seed: summary.seed, date: isoDate, summary };
    }

    const now = Date.now();
    const initialEntries = readMergedWithTokens(store).entries;
    const initialBase = nextNumberOf(initialEntries);
    const activeBefore = readActiveClaims(store, now);
    const order = activeBefore.reduce((max, claim) => Math.max(max, claim.order), 0) + 1;
    const token = createToken(now);
    const claimKey = `${claimPrefix}${token}`;
    const ownClaim: ActiveClaim = { token, order, base: initialBase, createdAt: now };

    if (!safeSetItem(store, claimKey, JSON.stringify({ order, base: initialBase, createdAt: now }))) {
      return { number: initialBase, seed: summary.seed, date: isoDate, summary };
    }

    const { entries: existingEntries, bufferedTokens } = readMergedWithTokens(store);
    const currentBase = nextNumberOf(existingEntries);
    const activeClaims = readActiveClaims(store, now);
    const pendingClaims = activeClaims.filter(
      (claim) => claim.token === token || !bufferedTokens.has(claim.token),
    );
    if (!pendingClaims.some((claim) => claim.token === token)) {
      pendingClaims.push(ownClaim);
    }
    pendingClaims.sort(compareClaims);

    const reserved = new Set(existingEntries.map((entry) => entry.number));
    let assignedNumber = initialBase;
    for (const claim of pendingClaims) {
      let candidate = claim.base ?? currentBase;
      while (reserved.has(candidate)) candidate += 1;
      reserved.add(candidate);
      if (claim.token === token) {
        assignedNumber = candidate;
        break;
      }
    }

    const entry: JournalEntry<S> = {
      number: assignedNumber,
      seed: summary.seed,
      date: isoDate,
      summary,
    };
    const entryKey = `${entryPrefix}${token}`;
    if (!safeSetItem(store, entryKey, JSON.stringify({ ...entry, token }))) {
      safeRemoveItem(store, claimKey);
      return entry;
    }

    safeRemoveItem(store, claimKey);
    prune(store, now);
    return entry;
  };

  return {
    entries: read,
    nextNumber: () => nextNumberOf(read()),
    recentSeeds: (count) => (count > 0 ? read().slice(-count).map((entry) => entry.seed) : []),
    record: (summary, date) => withJournalLock(key, () => record(summary, date)),
  };
}

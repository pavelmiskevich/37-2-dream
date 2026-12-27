import { normalizeSeed } from '@dream/core';
import { describe, expect, it } from 'vitest';
import { dreamUrl, initialNoFlash, nextDreamUrl, parseDreamQuery, queryWithDream, queryWithoutNoFlash } from './query';
import { readSessionNoFlash, readSettings, writeSessionNoFlash, writeSettings } from './settings';

const SEED = normalizeSeed('DREAM-8F72-A19C-37B2');
const NEXT_SEED = normalizeSeed('DREAM-1111-2222-3333');
const LOCATION = { origin: 'https://example.test', pathname: '/dream/' };

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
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

function tabState(sessionStorage: () => Storage | null) {
  let windowName = '';
  return {
    read: () => readSessionNoFlash(sessionStorage, () => windowName),
    write: (noFlash: boolean) =>
      writeSessionNoFlash(
        noFlash,
        sessionStorage,
        (value) => {
          windowName = value;
        },
        () => windowName,
      ),
    get windowName() {
      return windowName;
    },
  };
}

describe('parseDreamQuery', () => {
  it('reads the seed, the length and truthy "без вспышек" values only', () => {
    expect(parseDreamQuery('?seed=DREAM-8F72-A19C-37B2&length=long&noflash=1')).toEqual({ seed: SEED, length: 'long', noFlash: true });
    expect(parseDreamQuery('?noflash=TRUE')).toEqual({ seed: null, length: null, noFlash: true });
    expect(parseDreamQuery('?noflash=yes')).toEqual({ seed: null, length: null, noFlash: true });
    expect(parseDreamQuery('?seed=dream-8f72-a19c-37b2&length=SHORT&noflash=0')).toEqual({ seed: SEED, length: 'short', noFlash: false });
    expect(parseDreamQuery('?noflash=FALSE')).toEqual({ seed: null, length: null, noFlash: false });
    expect(parseDreamQuery('?noflash=no')).toEqual({ seed: null, length: null, noFlash: false });
  });

  it('gives defaults for what is missing or malformed', () => {
    expect(parseDreamQuery('')).toEqual({ seed: null, length: null, noFlash: false });
    expect(parseDreamQuery('?seed=dream-8f72-a19c-37b2&length=SHORT')).toEqual({ seed: SEED, length: 'short', noFlash: false });
    expect(parseDreamQuery('?seed=nonsense&length=forever&noflash=maybe')).toEqual({ seed: null, length: null, noFlash: false });
    expect(parseDreamQuery('?noflash=')).toEqual({ seed: null, length: null, noFlash: false });
  });
});

describe('initialNoFlash', () => {
  it('lets ?noflash=1 enable protection but never lets external links disable saved protection', () => {
    expect(initialNoFlash(true, false)).toBe(true);
    expect(initialNoFlash(true, true)).toBe(true);
    expect(initialNoFlash(false, true)).toBe(true);
    expect(initialNoFlash(false, false)).toBe(false);
    // Same-tab session state overrides fallback when URL does not force protection on.
    expect(initialNoFlash(false, true, false)).toBe(false);
    expect(initialNoFlash(false, false, true)).toBe(true);
    expect(initialNoFlash(true, false, false)).toBe(true);
  });
});

describe('queryWithDream and queryWithoutNoFlash', () => {
  it('names the dream and keeps the other parameters', () => {
    expect(queryWithDream('?noflash=1&seed=old', SEED, 'long')).toBe('?noflash=1&seed=DREAM-8F72-A19C-37B2&length=long');
    expect(queryWithDream('', SEED, 'short')).toBe('?seed=DREAM-8F72-A19C-37B2&length=short');
  });

  it('strips noflash while keeping other parameters', () => {
    expect(queryWithoutNoFlash('?seed=DREAM-8F72-A19C-37B2&length=short&noflash=0')).toBe(
      '?seed=DREAM-8F72-A19C-37B2&length=short',
    );
    expect(queryWithoutNoFlash('?noflash=1')).toBe('');
  });

  it('round-trips through parseDreamQuery', () => {
    for (const length of ['short', 'long'] as const) {
      const parsed = parseDreamQuery(queryWithDream('?x=1', SEED, length));
      expect(parsed.seed).toBe(SEED);
      expect(parsed.length).toBe(length);
    }
  });
});

describe('dreamUrl', () => {
  it('is the page with only the seed and the length', () => {
    const url = dreamUrl(SEED, 'long', LOCATION);
    expect(url).toBe('https://example.test/dream/?seed=DREAM-8F72-A19C-37B2&length=long');
    expect(parseDreamQuery(new URL(url).search)).toEqual({ seed: SEED, length: 'long', noFlash: false });
  });
});

describe('nextDreamUrl', () => {
  it('keeps the URL clean when choice matches remembered settings or is false', () => {
    expect(nextDreamUrl(NEXT_SEED, 'short', LOCATION, false, false)).toBe(
      'https://example.test/dream/?seed=DREAM-1111-2222-3333&length=short',
    );
    expect(nextDreamUrl(NEXT_SEED, 'long', LOCATION, true, true)).toBe(
      'https://example.test/dream/?seed=DREAM-1111-2222-3333&length=long',
    );
    // Never emits noflash=0 in a URL.
    expect(nextDreamUrl(NEXT_SEED, 'long', LOCATION, false, true)).toBe(
      'https://example.test/dream/?seed=DREAM-1111-2222-3333&length=long',
    );
  });

  it('carries noflash=1 only when protection is on without being remembered', () => {
    expect(nextDreamUrl(NEXT_SEED, 'short', LOCATION, true, false)).toBe(
      'https://example.test/dream/?seed=DREAM-1111-2222-3333&length=short&noflash=1',
    );
  });

  it('keeps external ?noflash=0 from disabling saved protection or prefers-reduced-motion', () => {
    const storage = memoryStorage({ '37.2-dream/settings/v1': JSON.stringify({ noFlash: true }) });
    const saved = readSettings(() => storage, () => false);
    const query = parseDreamQuery('?seed=DREAM-8F72-A19C-37B2&length=short&noflash=0');
    expect(initialNoFlash(query.noFlash, saved.noFlash, null)).toBe(true);

    const reduced = readSettings(() => memoryStorage(), () => true);
    expect(initialNoFlash(query.noFlash, reduced.noFlash, null)).toBe(true);
  });

  describe('preserves "без вспышек" across "Уснуть снова" and pause reload', () => {
    function runTransition(options: {
      search: string;
      storage: () => Storage | null;
      sessionStorage?: () => Storage | null;
      reducedMotion: boolean;
      toggledTo?: boolean;
    }): { nextUrl: string; nextNoFlash: boolean } {
      const reduced = () => options.reducedMotion;
      const tab = tabState(options.sessionStorage ?? options.storage);
      const firstQuery = parseDreamQuery(options.search);
      const firstNoFlash = initialNoFlash(firstQuery.noFlash, readSettings(options.storage, reduced).noFlash, tab.read());
      const choiceNoFlash = options.toggledTo ?? firstNoFlash;
      if (options.toggledTo !== undefined) {
        writeSettings({ noFlash: options.toggledTo }, options.storage);
        tab.write(options.toggledTo);
      }
      tab.write(choiceNoFlash);
      const nextUrl = nextDreamUrl(
        NEXT_SEED,
        'short',
        LOCATION,
        choiceNoFlash,
        readSettings(options.storage, reduced).noFlash,
      );
      const nextQuery = parseDreamQuery(new URL(nextUrl).search);
      const nextNoFlash = initialNoFlash(nextQuery.noFlash, readSettings(options.storage, reduced).noFlash, tab.read());
      return { nextUrl, nextNoFlash };
    }

    it('keeps ?noflash=1 on a clean profile when the checkbox is left on', () => {
      const storage = memoryStorage();
      const result = runTransition({ search: '?seed=DREAM-8F72-A19C-37B2&length=short&noflash=1', storage: () => storage, reducedMotion: false });
      expect(new URL(result.nextUrl).searchParams.get('noflash')).toBe('1');
      expect(result.nextNoFlash).toBe(true);
    });

    it('drops noflash on a clean profile when the viewer turns ?noflash=1 off', () => {
      const storage = memoryStorage();
      const result = runTransition({
        search: '?seed=DREAM-8F72-A19C-37B2&length=short&noflash=1',
        storage: () => storage,
        reducedMotion: false,
        toggledTo: false,
      });
      expect(new URL(result.nextUrl).searchParams.has('noflash')).toBe(false);
      expect(result.nextNoFlash).toBe(false);
    });

    it('keeps the viewer choice after opening ?noflash=0, toggling on, and reloading via pause exit', () => {
      const storage = memoryStorage();
      const tab = tabState(() => storage);
      const initialSearch = '?seed=DREAM-8F72-A19C-37B2&length=short&noflash=0';
      // Viewer manually turns "без вспышек" on.
      writeSettings({ noFlash: true }, () => storage);
      tab.write(true);
      const reloadedSearch = queryWithoutNoFlash(initialSearch);
      expect(reloadedSearch).toBe('?seed=DREAM-8F72-A19C-37B2&length=short');
      const reloaded = parseDreamQuery(reloadedSearch);
      expect(initialNoFlash(reloaded.noFlash, readSettings(() => storage, () => false).noFlash, tab.read())).toBe(true);
    });

    it('keeps the viewer choice after opening ?noflash=1, toggling off, and reloading via pause exit', () => {
      const storage = memoryStorage();
      const tab = tabState(() => storage);
      const initialSearch = '?seed=DREAM-8F72-A19C-37B2&length=short&noflash=1';
      writeSettings({ noFlash: false }, () => storage);
      tab.write(false);
      const reloadedSearch = queryWithoutNoFlash(initialSearch);
      expect(reloadedSearch).toBe('?seed=DREAM-8F72-A19C-37B2&length=short');
      const reloaded = parseDreamQuery(reloadedSearch);
      expect(initialNoFlash(reloaded.noFlash, readSettings(() => storage, () => false).noFlash, tab.read())).toBe(false);
    });

    it('keeps the URL clean when working storage saves either toggle position', () => {
      const storage = memoryStorage();
      const turnedOn = runTransition({ search: '', storage: () => storage, reducedMotion: false, toggledTo: true });
      expect(new URL(turnedOn.nextUrl).searchParams.has('noflash')).toBe(false);
      expect(turnedOn.nextNoFlash).toBe(true);

      const turnedOff = runTransition({ search: '', storage: () => storage, reducedMotion: false, toggledTo: false });
      expect(new URL(turnedOff.nextUrl).searchParams.has('noflash')).toBe(false);
      expect(turnedOff.nextNoFlash).toBe(false);
    });

    for (const [label, storage] of [
      ['null storage', () => null],
      [
        'throwing storage',
        () => {
          throw new Error('blocked');
        },
      ],
    ] as const) {
      it(`preserves both positions with ${label} and normal motion`, () => {
        const fromUrlOn = runTransition({ search: '?noflash=1', storage, reducedMotion: false });
        expect(new URL(fromUrlOn.nextUrl).searchParams.get('noflash')).toBe('1');
        expect(fromUrlOn.nextNoFlash).toBe(true);

        const toggledOn = runTransition({ search: '', storage, reducedMotion: false, toggledTo: true });
        expect(new URL(toggledOn.nextUrl).searchParams.get('noflash')).toBe('1');
        expect(toggledOn.nextNoFlash).toBe(true);

        const turnedOff = runTransition({ search: '?noflash=1', storage, reducedMotion: false, toggledTo: false });
        expect(new URL(turnedOff.nextUrl).searchParams.has('noflash')).toBe(false);
        expect(turnedOff.nextNoFlash).toBe(false);

        const stayedOff = runTransition({ search: '', storage, reducedMotion: false });
        expect(new URL(stayedOff.nextUrl).searchParams.has('noflash')).toBe(false);
        expect(stayedOff.nextNoFlash).toBe(false);
      });

      it(`preserves both positions with ${label} and reduced motion via tab state without noflash=0`, () => {
        const stayedOn = runTransition({ search: '', storage, reducedMotion: true });
        expect(new URL(stayedOn.nextUrl).searchParams.has('noflash')).toBe(false);
        expect(stayedOn.nextNoFlash).toBe(true);

        const turnedOff = runTransition({ search: '', storage, reducedMotion: true, toggledTo: false });
        expect(new URL(turnedOff.nextUrl).searchParams.has('noflash')).toBe(false);
        expect(turnedOff.nextNoFlash).toBe(false);

        const urlOnTurnedOff = runTransition({ search: '?noflash=1', storage, reducedMotion: true, toggledTo: false });
        expect(new URL(urlOnTurnedOff.nextUrl).searchParams.has('noflash')).toBe(false);
        expect(urlOnTurnedOff.nextNoFlash).toBe(false);

        const urlOffTurnedOn = runTransition({ search: '?noflash=0', storage, reducedMotion: true, toggledTo: true });
        expect(new URL(urlOffTurnedOn.nextUrl).searchParams.has('noflash')).toBe(false);
        expect(urlOffTurnedOn.nextNoFlash).toBe(true);
      });
    }
  });
});

/**
 * What the device remembers between dreams: only the "без вспышек" switch
 * (D-009) — a safety setting should not have to be found again every time.
 * Storage is optional: every access is wrapped. Until the viewer has chosen,
 * the switch follows the system's `prefers-reduced-motion: reduce`; a choice
 * once made, either way, wins over it.
 */
export const SETTINGS_STORAGE_KEY = '37.2-dream/settings/v1';
export const SESSION_NO_FLASH_KEY = '37.2-dream/session-noflash/v1';
const WINDOW_NAME_PREFIX = '37.2-dream/noflash:';

export interface DreamSettings {
  noFlash: boolean;
}

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function browserSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function readWindowName(): string {
  try {
    return window.name;
  } catch {
    return '';
  }
}

function writeWindowName(value: string): void {
  try {
    window.name = value;
  } catch {
    // Ignore restricted window environments.
  }
}

/** The system asks for less motion (and, by the same token, fewer flashes). */
export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function readSettings(
  storage: () => Storage | null = browserStorage,
  reducedMotion: () => boolean = prefersReducedMotion,
): DreamSettings {
  let stored: unknown;
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(SETTINGS_STORAGE_KEY) ?? 'null');
    stored = typeof parsed === 'object' && parsed !== null ? (parsed as { noFlash?: unknown }).noFlash : undefined;
  } catch {
    stored = undefined;
  }
  return { noFlash: typeof stored === 'boolean' ? stored : reducedMotion() };
}

export function writeSettings(settings: DreamSettings, storage: () => Storage | null = browserStorage): void {
  try {
    storage()?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ noFlash: settings.noFlash }));
  } catch {
    // Full, disabled or gone: the switch is not remembered, the dream goes on.
  }
}

/**
 * Reads the tab-scoped "без вспышек" choice carried across reloads and
 * "Уснуть снова" inside the current tab without putting `noflash=0` in the URL.
 */
export function readSessionNoFlash(
  storage: () => Storage | null = browserSessionStorage,
  getName: () => string = readWindowName,
): boolean | null {
  // A failed write may leave an older, still readable value in sessionStorage.
  const fallback = getName();
  if (fallback === `${WINDOW_NAME_PREFIX}1`) return true;
  if (fallback === `${WINDOW_NAME_PREFIX}0`) return false;
  try {
    const raw = storage()?.getItem(SESSION_NO_FLASH_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // No saved choice is accessible.
  }
  return null;
}

/** Saves the tab-scoped "без вспышек" choice for the current tab only. */
export function writeSessionNoFlash(
  noFlash: boolean,
  storage: () => Storage | null = browserSessionStorage,
  setName: (value: string) => void = writeWindowName,
  getName: () => string = readWindowName,
): void {
  try {
    const store = storage();
    if (store) {
      store.setItem(SESSION_NO_FLASH_KEY, noFlash ? '1' : '0');
      // Clear our fallback after recovery, preserving unrelated window names.
      const name = getName();
      if (name === `${WINDOW_NAME_PREFIX}1` || name === `${WINDOW_NAME_PREFIX}0`) setName('');
      return;
    }
  } catch {
    // Fall back to window.name when sessionStorage is blocked or full.
  }
  setName(`${WINDOW_NAME_PREFIX}${noFlash ? '1' : '0'}`);
}

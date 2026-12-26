import { describe, expect, it } from 'vitest';
import { SETTINGS_STORAGE_KEY, readSessionNoFlash, readSettings, writeSessionNoFlash, writeSettings } from './settings';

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
    setItem: (key, value) => void data.set(key, value),
  };
}

describe('dream settings', () => {
  it.each([true, false])('keeps a newer tab choice (%s) when only writes fail, then recovers', (choice) => {
    const storage = memoryStorage();
    let name = 'other-window';
    const save = (value: boolean) => writeSessionNoFlash(value, () => storage, (next) => { name = next; }, () => name);
    const read = () => readSessionNoFlash(() => storage, () => name);
    save(!choice);
    expect(name).toBe('other-window');
    const write = storage.setItem;
    storage.setItem = () => { throw new Error('quota'); };
    save(choice);
    expect(read()).toBe(choice);
    storage.setItem = write;
    save(!choice);
    expect(name).toBe('');
    expect(read()).toBe(!choice);
  });

  it('remembers "без вспышек"', () => {
    const storage = memoryStorage();
    expect(readSettings(() => storage)).toEqual({ noFlash: false });
    writeSettings({ noFlash: true }, () => storage);
    expect(readSettings(() => storage)).toEqual({ noFlash: true });
    writeSettings({ noFlash: false }, () => storage);
    expect(readSettings(() => storage)).toEqual({ noFlash: false });
  });

  it('starts off without storage, with garbage in it, or when it throws', () => {
    expect(readSettings(() => null)).toEqual({ noFlash: false });
    expect(readSettings(() => memoryStorage({ [SETTINGS_STORAGE_KEY]: '{oops' }))).toEqual({ noFlash: false });
    expect(readSettings(() => memoryStorage({ [SETTINGS_STORAGE_KEY]: '{"noFlash":"yes"}' }))).toEqual({ noFlash: false });
    const broken = () => {
      throw new Error('blocked');
    };
    expect(readSettings(broken)).toEqual({ noFlash: false });
    expect(() => writeSettings({ noFlash: true }, broken)).not.toThrow();
    expect(() => writeSettings({ noFlash: true }, () => null)).not.toThrow();
  });

  it('starts on when the system asks for reduced motion and nothing was chosen yet', () => {
    const reduced = () => true;
    expect(readSettings(() => null, reduced)).toEqual({ noFlash: true });
    expect(readSettings(() => memoryStorage(), reduced)).toEqual({ noFlash: true });
    expect(readSettings(() => memoryStorage({ [SETTINGS_STORAGE_KEY]: '{oops' }), reduced)).toEqual({ noFlash: true });
    expect(readSettings(() => memoryStorage({ [SETTINGS_STORAGE_KEY]: '{"noFlash":"yes"}' }), reduced)).toEqual({ noFlash: true });
  });

  it("keeps the viewer's own choice over the system's", () => {
    const storage = memoryStorage();
    writeSettings({ noFlash: false }, () => storage);
    expect(readSettings(() => storage, () => true)).toEqual({ noFlash: false });
    writeSettings({ noFlash: true }, () => storage);
    expect(readSettings(() => storage, () => false)).toEqual({ noFlash: true });
  });
});

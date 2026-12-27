import { describe, expect, it } from 'vitest';
import { deepFreeze } from './freeze';
import * as core from './index';
import { BEAT_MS, BEAT_ROLES, SCARE_COUNT } from './film/beats';
import { COMPATIBILITY, LOCATION_LEANINGS, MOTIF_LEANINGS } from './film/cast';
import { FALL_ENDING } from './film/ending';
import { DREAM_LENGTH_SECONDS, FILM_SOUNDS } from './film/film';
import { CLIP_HOLD_MS } from './film/generate';
import { DREAM_PLACES } from './film/places';
import { DREAM_BEDS } from './film/sound';
import { PROFILE_INTENSITY_KEYS } from './profile';
import { AWAKENING_REASONS, DREAM_MOTIFS, MOTIF_SOURCES } from './awakening';

function expectDeeplyFrozen(value: unknown, label: string, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  expect(Object.isFrozen(value), `${label} should be frozen`).toBe(true);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) {
      expectDeeplyFrozen(descriptor.value, `${label}.${String(key)}`, seen);
    }
  }
}

describe('deepFreeze', () => {
  it('freezes nested objects and arrays', () => {
    const data = { a: [1, { b: 2 }], c: { d: [3, 4] } };
    expect(deepFreeze(data)).toBe(data);
    expectDeeplyFrozen(data, 'data');
    expect(() => {
      (data.a[1] as { b: number }).b = 9;
    }).toThrow(TypeError);
    expect(() => {
      data.c.d.push(5);
    }).toThrow(TypeError);
  });

  it('leaves primitives and null unchanged', () => {
    expect(deepFreeze(null)).toBeNull();
    expect(deepFreeze(undefined)).toBeUndefined();
    expect(deepFreeze(42)).toBe(42);
    expect(deepFreeze('hello')).toBe('hello');
    expect(deepFreeze(true)).toBe(true);
  });

  it('handles cyclic references without overflowing and freezes every node', () => {
    interface Node {
      name: string;
      self?: Node;
      children: Node[];
    }
    const a: Node = { name: 'a', children: [] };
    const b: Node = { name: 'b', self: a, children: [a] };
    a.self = b;
    a.children.push(b);

    expect(deepFreeze(a)).toBe(a);
    expectDeeplyFrozen(a, 'cycle');
    expect(() => {
      a.name = 'mutated';
    }).toThrow(TypeError);
    expect(() => {
      b.children.push(b);
    }).toThrow(TypeError);
  });
});

describe('dream-core exported constants', () => {
  it('deeply freezes every object and array exported from the public entry point', () => {
    for (const [name, value] of Object.entries(core)) {
      if (value !== null && typeof value === 'object') {
        expectDeeplyFrozen(value, name);
      }
    }
  });

  it('deeply freezes submodule-exported table constants', () => {
    const submoduleConstants = {
      BEAT_ROLES,
      BEAT_MS,
      LOCATION_LEANINGS,
      MOTIF_LEANINGS,
      COMPATIBILITY,
      CLIP_HOLD_MS,
      DREAM_PLACES,
      DREAM_BEDS,
    };
    for (const [name, value] of Object.entries(submoduleConstants)) {
      expectDeeplyFrozen(value, name);
    }
  });

  it('throws TypeError on runtime mutation attempts of top-level and nested constants', () => {
    expect(() => {
      (BEAT_MS as unknown as { long: { climax: number[] } }).long.climax[0] = 1;
    }).toThrow(TypeError);
    expect(() => {
      (FILM_SOUNDS as unknown as string[]).push('x');
    }).toThrow(TypeError);
    expect(() => {
      (PROFILE_INTENSITY_KEYS as unknown as string[])[0] = 'x';
    }).toThrow(TypeError);
    expect(() => {
      (DREAM_MOTIFS as unknown as string[]).push('x');
    }).toThrow(TypeError);
    expect(() => {
      (AWAKENING_REASONS as unknown as string[]).push('x');
    }).toThrow(TypeError);
    expect(() => {
      (MOTIF_SOURCES as unknown as Record<string, string>).vacuum = 'x';
    }).toThrow(TypeError);
    expect(() => {
      (DREAM_LENGTH_SECONDS as unknown as { long: { min: number } }).long.min = 1;
    }).toThrow(TypeError);
    expect(() => {
      (SCARE_COUNT as unknown as { long: { max: number } }).long.max = 9;
    }).toThrow(TypeError);
    expect(() => {
      (FALL_ENDING as unknown as { zoom: { to: number[] } }).zoom.to[0] = 9;
    }).toThrow(TypeError);
    expect(() => {
      (COMPATIBILITY as unknown as [string, string, number][])[0]![2] = 9;
    }).toThrow(TypeError);
    expect(() => {
      (DREAM_PLACES as unknown as { count: { short: number[] } }).count.short[0] = 1;
    }).toThrow(TypeError);
    expect(() => {
      (DREAM_BEDS as unknown as { secondChance: { long: number } }).secondChance.long = 0;
    }).toThrow(TypeError);
  });
});

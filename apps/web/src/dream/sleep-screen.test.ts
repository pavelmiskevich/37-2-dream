import type { DreamSeed } from '@dream/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLEEP_ACTION, SLEEP_LOADING } from './lines';
import { createSleepScreen } from './sleep-screen';

const TEST_SEED = 'DREAM-8F72-A19C-37B2' as DreamSeed;

type Listener = (event?: unknown) => void;

class FakeClassList {
  private readonly classes = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) this.classes.add(token);
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) this.classes.delete(token);
  }

  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.classes.has(token)) {
        this.classes.delete(token);
        return false;
      }
      this.classes.add(token);
      return true;
    }
    if (force) this.classes.add(token);
    else this.classes.delete(token);
    return force;
  }

  contains(token: string): boolean {
    return this.classes.has(token);
  }
}

class FakeElement {
  readonly classList = new FakeClassList();
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  parent: FakeElement | null = null;
  type = '';
  name = '';
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  textContent = '';

  constructor(readonly tagName: string) {}

  set className(value: string) {
    for (const token of value.split(/\s+/).filter(Boolean)) this.classList.add(token);
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) listener();
  }

  focus(): void {}

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const result: FakeElement[] = [];
    if (predicate(this)) result.push(this);
    for (const child of this.children) result.push(...child.findAll(predicate));
    return result;
  }
}

function setupFakeDocument(): FakeElement {
  const body = new FakeElement('body');
  vi.stubGlobal('document', {
    body,
    createElement: (tag: string) => new FakeElement(tag),
  });
  return body;
}

describe('createSleepScreen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('toggles sleep--busy and disables controls while busy', () => {
    setupFakeDocument();
    const screen = createSleepScreen({
      seed: TEST_SEED,
      temperature: 37.2,
      length: 'short',
      noFlash: false,
      onSleep: vi.fn(),
    });
    const root = screen.element as unknown as FakeElement;
    const button = root.findAll((el) => el.tagName === 'button')[0]!;
    const checkbox = root.findAll((el) => el.tagName === 'input' && el.type === 'checkbox')[0]!;
    const radios = root.findAll((el) => el.tagName === 'input' && el.type === 'radio');

    screen.setBusy(true);
    expect(root.classList.contains('sleep--busy')).toBe(true);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe(SLEEP_LOADING);
    expect(checkbox.disabled).toBe(true);
    expect(radios.every((radio) => radio.disabled)).toBe(true);

    screen.setBusy(false);
    expect(root.classList.contains('sleep--busy')).toBe(false);
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe(SLEEP_ACTION);
    expect(checkbox.disabled).toBe(false);
    expect(radios.every((radio) => !radio.disabled)).toBe(true);
  });

  it('clears sleep--busy and re-enables other controls on fail after setBusy(true)', () => {
    setupFakeDocument();
    const onSleep = vi.fn();
    const screen = createSleepScreen({
      seed: TEST_SEED,
      temperature: 37.2,
      length: 'short',
      noFlash: false,
      onSleep,
    });
    const root = screen.element as unknown as FakeElement;
    const button = root.findAll((el) => el.tagName === 'button')[0]!;
    const checkbox = root.findAll((el) => el.tagName === 'input' && el.type === 'checkbox')[0]!;
    const radios = root.findAll((el) => el.tagName === 'input' && el.type === 'radio');
    const status = root.findAll((el) => el.classList.contains('sleep__status'))[0]!;

    screen.setBusy(true);
    screen.fail('Failed to start.');

    expect(root.classList.contains('sleep--busy')).toBe(false);
    expect(checkbox.disabled).toBe(false);
    expect(radios.every((radio) => !radio.disabled)).toBe(true);
    expect(button.hidden).toBe(true);
    expect(button.disabled).toBe(true);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Failed to start.');

    button.click();
    expect(onSleep).not.toHaveBeenCalled();
  });

  it('hides and disables the button without sleep--busy when fail is called while idle', () => {
    setupFakeDocument();
    const onSleep = vi.fn();
    const screen = createSleepScreen({
      seed: TEST_SEED,
      temperature: 37.2,
      length: 'long',
      noFlash: true,
      onSleep,
    });
    const root = screen.element as unknown as FakeElement;
    const button = root.findAll((el) => el.tagName === 'button')[0]!;
    const checkbox = root.findAll((el) => el.tagName === 'input' && el.type === 'checkbox')[0]!;
    const radios = root.findAll((el) => el.tagName === 'input' && el.type === 'radio');
    const status = root.findAll((el) => el.classList.contains('sleep__status'))[0]!;

    screen.fail('Library unavailable.');

    expect(root.classList.contains('sleep--busy')).toBe(false);
    expect(checkbox.disabled).toBe(false);
    expect(radios.every((radio) => !radio.disabled)).toBe(true);
    expect(button.hidden).toBe(true);
    expect(button.disabled).toBe(true);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Library unavailable.');

    button.click();
    expect(onSleep).not.toHaveBeenCalled();
  });
});

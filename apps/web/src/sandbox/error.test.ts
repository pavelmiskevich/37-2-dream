import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSandboxError, runSandbox, showSandboxError } from './error';

class StubElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly children: StubElement[] = [];
  readonly ownerDocument: StubDocument;
  textContent = '';

  constructor(tagName: string, ownerDocument: StubDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: StubElement[]): void {
    this.children.push(...nodes);
  }

  querySelector(selector: string): StubElement | null {
    const match = /^\[([^=\]]+)\]$/.exec(selector);
    const attrName = match?.[1];
    if (!attrName) return null;
    for (const child of this.children) {
      if (child.attributes.has(attrName)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

class StubDocument {
  readonly body: StubElement;

  constructor() {
    this.body = new StubElement('body', this);
  }

  createElement(tagName: string): StubElement {
    return new StubElement(tagName, this);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('formatSandboxError', () => {
  it('formats Error instances with non-empty messages', () => {
    expect(formatSandboxError(new Error('Failed to load library'))).toBe('Ошибка стенда: Failed to load library');
    expect(formatSandboxError(new Error('  404 Not Found  '))).toBe('Ошибка стенда: 404 Not Found');
  });

  it('falls back to String(error) for Error with an empty message', () => {
    expect(formatSandboxError(new Error(''))).toBe('Ошибка стенда: Error');
    expect(formatSandboxError(new Error('   '))).toBe('Ошибка стенда: Error:');
  });

  it('formats strings and arbitrary values', () => {
    expect(formatSandboxError('network down')).toBe('Ошибка стенда: network down');
    expect(formatSandboxError('')).toBe('Ошибка стенда.');
    expect(formatSandboxError(42)).toBe('Ошибка стенда: 42');
    expect(formatSandboxError(null)).toBe('Ошибка стенда: null');
    expect(formatSandboxError({ code: 500 })).toBe('Ошибка стенда: [object Object]');
  });
});

describe('showSandboxError', () => {
  it('logs the error and appends a visible alert element with inline styles', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = new StubDocument();
    const error = new Error('library.json missing');

    const element = showSandboxError(error, doc.body as unknown as HTMLElement);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('Sandbox failed', error);
    expect(doc.body.children).toHaveLength(1);
    expect(doc.body.children[0]).toBe(element);
    expect(element.getAttribute('role')).toBe('alert');
    expect(element.getAttribute('data-sandbox-error')).toBe('');
    expect(element.textContent).toBe('Ошибка стенда: library.json missing');
    expect(element.style.position).toBe('fixed');
    expect(element.style.background).toBeTruthy();
    expect(element.style.color).toBeTruthy();
  });

  it('updates the existing alert element instead of appending duplicates', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = new StubDocument();
    const first = new Error('first failure');
    const second = new Error('second failure');

    const firstEl = showSandboxError(first, doc.body as unknown as HTMLElement);
    const secondEl = showSandboxError(second, doc.body as unknown as HTMLElement);

    expect(consoleError).toHaveBeenCalledTimes(2);
    expect(doc.body.children).toHaveLength(1);
    expect(secondEl).toBe(firstEl);
    expect(secondEl.textContent).toBe('Ошибка стенда: second failure');
  });
});

describe('runSandbox', () => {
  it('catches a rejected promise, reports it, and resolves', async () => {
    const error = new Error('async failure');
    const onError = vi.fn();

    await expect(runSandbox(async () => Promise.reject(error), onError)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it('catches a synchronous throw, reports it, and resolves', async () => {
    const error = new Error('sync failure');
    const onError = vi.fn();

    await expect(
      runSandbox(() => {
        throw error;
      }, onError),
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it('resolves without calling onError when the sandbox succeeds', async () => {
    const onError = vi.fn();

    await expect(runSandbox(async () => {}, onError)).resolves.toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });
});

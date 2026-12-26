/**
 * Formats an unknown sandbox failure into a short Russian message.
 */
export function formatSandboxError(error: unknown): string {
  const raw = error instanceof Error && error.message.trim() ? error.message.trim() : String(error).trim();
  return raw ? `Ошибка стенда: ${raw}` : 'Ошибка стенда.';
}

/**
 * Logs a sandbox failure and displays (or updates) a visible alert overlay.
 */
export function showSandboxError(error: unknown, root: HTMLElement = document.body): HTMLElement {
  console.error('Sandbox failed', error);
  const message = formatSandboxError(error);
  const existing = root.querySelector<HTMLElement>('[data-sandbox-error]');
  if (existing) {
    existing.textContent = message;
    return existing;
  }

  const element = (root.ownerDocument ?? document).createElement('div');
  element.setAttribute('role', 'alert');
  element.setAttribute('data-sandbox-error', '');
  element.textContent = message;
  Object.assign(element.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '9999',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    margin: '0',
    padding: '24px',
    boxSizing: 'border-box',
    background: 'rgba(0, 0, 0, 0.92)',
    color: '#f2e8e8',
    fontFamily: "ui-monospace, 'Cascadia Mono', Consolas, monospace",
    fontSize: '14px',
    lineHeight: '1.5',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    textAlign: 'left',
  });
  root.append(element);
  return element;
}

/**
 * Runs a sandbox entry point and forwards synchronous or async errors to `onError`.
 */
export function runSandbox(
  run: () => Promise<void>,
  onError: (error: unknown) => void = (error) => {
    showSandboxError(error);
  },
): Promise<void> {
  try {
    return Promise.resolve(run()).catch(onError);
  } catch (error: unknown) {
    onError(error);
    return Promise.resolve();
  }
}

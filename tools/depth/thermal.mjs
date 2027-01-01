// Overheat guard and cross-language lock shared with tools/generation (D-025, D-028):
// never run alongside generate.py, never start on a hot machine, watch the
// sensor while working and resting, and stop at abortAt.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LOCK = path.resolve(HERE, '../generation/.generate.lock');

export const EXIT_REFUSED = 2;
export const EXIT_THERMAL_ABORT = 3;

const COUNTER = "(Get-Counter '\\Thermal Zone Information(*)\\Temperature').CounterSamples | % { $_.CookedValue - 273.15 }";
const WMI = String.raw`Get-CimInstance -Namespace root\wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | Select-Object -ExpandProperty CurrentTemperature`;
const PLAUSIBLE_MIN_C = 5.0;
const PLAUSIBLE_MAX_C = 130.0;

const LOCK_RETRIES = 8;
const READ_RETRIES = 5;
const READ_RETRY_MS = 50;
const EMPTY_LOCK_GRACE_MS = 2000;

const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export class LockHeldError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockHeldError';
  }
}

export class SensorUnavailableError extends Error {
  constructor() {
    super('The temperature sensor is not available; refusing to run the model (see --no-thermal-guard)');
    this.name = 'SensorUnavailableError';
  }
}

export class ThermalAbortError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ThermalAbortError';
  }
}

function sleepSync(ms) {
  Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

/**
 * Cross-platform check whether a process with `pid` is currently running.
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error && error.code === 'EPERM') return true;
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'ascii');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1 && stat[rparen + 2] === 'Z') return false;
    } catch {
      return false;
    }
  }
  return true;
}

function readLockRecord(lockPath) {
  const raw = readFileSync(lockPath, 'utf8');
  const ageMs = Math.max(0, Date.now() - statSync(lockPath).mtimeMs);
  let data = null;
  if (raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
    } catch {
      data = null;
    }
  }
  return { raw, data, ageMs };
}

function inspectExistingLock(lockPath) {
  let lastRecord = null;
  for (let attempt = 0; attempt < READ_RETRIES; attempt += 1) {
    let record;
    try {
      record = readLockRecord(lockPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
    lastRecord = record;
    if (record.data !== null || record.ageMs >= EMPTY_LOCK_GRACE_MS) {
      return { ...record, pending: false };
    }
    if (attempt < READ_RETRIES - 1) sleepSync(READ_RETRY_MS);
  }
  return lastRecord === null ? null : { ...lastRecord, pending: true };
}

function recordIsLive(data, checkPid) {
  return data !== null && Number.isInteger(data.pid) && data.pid > 0 && checkPid(data.pid);
}

function tryUnlink(filePath) {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function makeLockPayload(tool, token) {
  return `${JSON.stringify({ pid: process.pid, tool, token, startedAt: new Date().toISOString() })}\n`;
}

/**
 * Write the complete payload to a unique staging file and atomically publish
 * it to `targetPath` via hard link so no peer ever observes a partially
 * written lock file.
 */
function publishLockFile(targetPath, payload, beforePublish) {
  const tmpPath = path.join(
    path.dirname(targetPath),
    `${path.basename(targetPath)}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`,
  );
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', 0o644);
    writeFileSync(fd, payload, 'utf8');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    if (beforePublish) beforePublish();
    try {
      linkSync(tmpPath, targetPath);
      return true;
    } catch (error) {
      if (error && error.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    tryUnlink(tmpPath);
  }
}

function releaseLockFile(filePath, token) {
  try {
    const { data } = readLockRecord(filePath);
    if (data !== null && data.token === token) tryUnlink(filePath);
  } catch {
    // Already removed or unreadable; never unlink someone else's lock.
  }
}

function tryReclaimLock(lockPath, staleRaw, tool, checkPid, depth = 0) {
  if (depth >= LOCK_RETRIES) return false;
  const reclaimPath = path.join(path.dirname(lockPath), `${path.basename(lockPath)}.reclaim`);
  const reclaimToken = randomBytes(16).toString('hex');
  if (!publishLockFile(reclaimPath, makeLockPayload(tool, reclaimToken))) {
    let existing;
    try {
      existing = readLockRecord(reclaimPath);
    } catch (readError) {
      if (readError && readError.code === 'ENOENT') return true;
      return false;
    }
    // A live reclaimer may be suspended between checking and unlinking.
    // Serialize recovery of an abandoned guard just like the primary lock.
    if (recordIsLive(existing.data, checkPid) || (existing.data === null && existing.ageMs < EMPTY_LOCK_GRACE_MS)) {
      sleepSync(READ_RETRY_MS);
      return false;
    }
    return tryReclaimLock(reclaimPath, existing.raw, tool, checkPid, depth + 1);
  }

  try {
    let current;
    try {
      current = readLockRecord(lockPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') return true;
      throw error;
    }
    if (recordIsLive(current.data, checkPid)) return false;
    if (current.data === null && current.ageMs < EMPTY_LOCK_GRACE_MS) return false;
    if (current.raw === staleRaw) tryUnlink(lockPath);
    return true;
  } finally {
    releaseLockFile(reclaimPath, reclaimToken);
  }
}

/**
 * Acquire the cross-language lock file shared with `tools/generation/thermal.py`.
 * Stages a complete JSON `{pid, tool, token, startedAt}` payload and publishes
 * it atomically via hard link (`linkSync`) without overwriting an existing lock.
 * Stale-lock reclamation is coordinated via `<lock>.reclaim`.
 * @param {string} [lockPath]
 * @param {{ tool?: string, isPidAlive?: (pid: number) => boolean, beforePublish?: () => void }} [options]
 * @returns {{ path: string, token: string, release: () => void }}
 */
export function acquireLock(
  lockPath = DEFAULT_LOCK,
  { tool = 'depth', isPidAlive: checkPid = isPidAlive, beforePublish } = {},
) {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = randomBytes(16).toString('hex');
  const payload = makeLockPayload(tool, token);
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt += 1) {
    if (!publishLockFile(lockPath, payload, beforePublish)) {
      const existing = inspectExistingLock(lockPath);
      if (existing === null) continue;
      if (existing.pending) {
        throw new LockHeldError(`another model process is initializing the lock file (${lockPath})`);
      }
      if (recordIsLive(existing.data, checkPid)) {
        const ownerTool = typeof existing.data.tool === 'string' ? existing.data.tool : 'unknown';
        throw new LockHeldError(
          `another model process is already running (lock file ${lockPath}, pid=${existing.data.pid}, tool=${ownerTool})`,
        );
      }
      tryReclaimLock(lockPath, existing.raw, tool, checkPid);
      continue;
    }
    let released = false;
    return {
      path: lockPath,
      token,
      release() {
        if (released) return;
        released = true;
        releaseLockFile(lockPath, token);
      },
    };
  }
  throw new LockHeldError(`another model process is already running (lock file ${lockPath})`);
}

/**
 * Hottest thermal zone in °C, or null when the sensor cannot be read.
 * @returns {Promise<number | null>}
 */
export function readTemperature() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return readWindowsTemperature();
}

export async function readWindowsTemperature(run = execFile, warn = console.warn) {
  const errors = [];
  for (const [source, command, timeout] of [['Get-Counter', COUNTER, 30_000], ['WMI', WMI, 20_000]]) {
    const { error, stdout } = await new Promise((resolve) => {
      run('powershell', ['-NoProfile', '-NonInteractive', '-Command', command],
        { timeout, windowsHide: true }, (error, stdout) => resolve({ error, stdout }));
    });
    if (error) {
      errors.push(error.killed ? `${source} did not respond within ${timeout / 1000} s; retry later` : `${source} unavailable`);
      continue;
    }
    const lines = stdout.trim().split(/\r?\n/).filter((line) => line.trim());
    if (!lines.length) {
      errors.push(`${source} returned no zones`);
      continue;
    }
    const values = lines
      .map((line) => Number(line.trim().replace(',', '.')))
      .map((value) => command === WMI ? value / 10 - 273.15 : value)
      .filter((value) => value >= PLAUSIBLE_MIN_C && value <= PLAUSIBLE_MAX_C);
    if (values.length) return Math.max(...values);
    errors.push(`${source} returned no plausible temperature`);
  }
  warn(`Check Windows thermal counters and WMI access. ${errors.join('; ')}`);
  return null;
}

function defaultHardKill(reason) {
  console.error(`[thermal] work did not stop after emergency stop (${reason}); terminating process`);
  process.exit(EXIT_THERMAL_ABORT);
}

/**
 * Waits while the machine is hot: at `pauseAt` °C or above, until it is
 * below `resumeAt` °C. Aborts at `abortAt` °C or above, after `maxPauseSeconds`,
 * or if the sensor stops answering. Throws when the sensor is unavailable at start.
 * @param {{ pauseAt: number, resumeAt: number, abortAt?: number, pollSeconds?: number, maxPauseSeconds?: number, read?: () => Promise<number | null>, wait?: (ms: number) => Promise<unknown>, now?: () => number, log?: (line: string) => void }} options
 * @returns {Promise<number>} the temperature the work starts at
 */
export async function waitUntilCool({
  pauseAt,
  resumeAt,
  abortAt = 90,
  pollSeconds = 2,
  maxPauseSeconds = 1800,
  read = readTemperature,
  wait = sleep,
  now = () => Date.now() / 1000,
  log = console.log,
}) {
  let temperature = await read();
  if (temperature === null) throw new SensorUnavailableError();
  if (temperature >= abortAt) {
    throw new ThermalAbortError(`${temperature.toFixed(1)} °C >= ${abortAt.toFixed(1)} °C (before work)`);
  }
  if (temperature < pauseAt) return temperature;
  const started = now();
  log(`  ${temperature.toFixed(1)} °C ≥ ${pauseAt} °C: waiting until it is below ${resumeAt} °C`);
  while (temperature >= resumeAt) {
    if (now() - started >= maxPauseSeconds) {
      throw new ThermalAbortError(`still ${temperature.toFixed(1)} °C after ${Math.round(maxPauseSeconds)} s pause; check ventilation`);
    }
    await wait(pollSeconds * 1000);
    temperature = await read();
    if (temperature === null) throw new ThermalAbortError('The temperature sensor stopped answering');
    if (temperature >= abortAt) {
      throw new ThermalAbortError(`${temperature.toFixed(1)} °C >= ${abortAt.toFixed(1)} °C (during pause)`);
    }
  }
  log(`  cooled down to ${temperature.toFixed(1)} °C`);
  return temperature;
}

/**
 * Sleeps `seconds` in `pollSeconds` chunks while checking the sensor and `abortAt`.
 * @param {{ seconds: number, abortAt?: number, pollSeconds?: number, read?: () => Promise<number | null>, wait?: (ms: number) => Promise<unknown>, now?: () => number }} options
 * @returns {Promise<number | null>}
 */
export async function restWithThermalGuard({
  seconds,
  abortAt = 90,
  pollSeconds = 2,
  read = readTemperature,
  wait = sleep,
  now = () => Date.now() / 1000,
}) {
  const deadline = now() + seconds;
  let last = null;
  for (;;) {
    const left = deadline - now();
    if (left <= 0) return last;
    await wait(Math.min(pollSeconds, left) * 1000);
    last = await read();
    if (last === null) throw new ThermalAbortError('The temperature sensor stopped answering during rest');
    if (last >= abortAt) {
      throw new ThermalAbortError(`${last.toFixed(1)} °C >= ${abortAt.toFixed(1)} °C (during rest)`);
    }
  }
}

async function waitAbortable(ms, wait, signal) {
  if (signal.aborted) return false;
  if (wait === sleep) {
    try {
      await sleep(ms, undefined, { signal });
      return true;
    } catch (error) {
      if (error && error.name === 'AbortError') return false;
      throw error;
    }
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(wait(ms)).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(!signal.aborted);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) resolve(false);
        else reject(error);
      },
    );
  });
}

/**
 * Polls the temperature sensor asynchronously while model work runs.
 * Trips at `abortAt` °C or after `maxSensorFailures` consecutive read failures,
 * and calls `onKill` if `stop()` is not called within `killGraceSeconds`.
 */
export class ThermalWatchdog {
  constructor({
    abortAt = 90,
    pollSeconds = 2,
    killGraceSeconds = 30,
    maxSensorFailures = 3,
    read = readTemperature,
    wait = sleep,
    onKill = defaultHardKill,
    log = console.error,
  } = {}) {
    this.abortAt = abortAt;
    this.pollSeconds = pollSeconds;
    this.killGraceSeconds = killGraceSeconds;
    this.maxSensorFailures = maxSensorFailures;
    this.read = read;
    this.wait = wait;
    this.onKill = onKill;
    this.log = log;
    this.peak = null;
    this.tripped = false;
    this.reason = null;
    this._controller = new AbortController();
    this._loopPromise = null;
  }

  note(value) {
    if (Number.isFinite(value)) {
      this.peak = this.peak === null ? value : Math.max(this.peak, value);
    }
  }

  check() {
    if (this.tripped) throw new ThermalAbortError(this.reason || 'watchdog tripped');
  }

  start() {
    if (this._loopPromise === null) this._loopPromise = this._loop();
    return this;
  }

  async stop() {
    this._controller.abort();
    if (this._loopPromise !== null) {
      await this._loopPromise;
      this._loopPromise = null;
    }
  }

  async _trip(reason) {
    this.reason = reason;
    this.tripped = true;
    this.log(`[thermal] EMERGENCY STOP: ${reason}`);
    if (this._controller.signal.aborted) return;
    const graceElapsed = await waitAbortable(this.killGraceSeconds * 1000, this.wait, this._controller.signal);
    if (graceElapsed && !this._controller.signal.aborted) {
      this.onKill(reason);
    }
  }

  async _loop() {
    let failures = 0;
    const { signal } = this._controller;
    while (!signal.aborted) {
      const elapsed = await waitAbortable(this.pollSeconds * 1000, this.wait, signal);
      if (!elapsed || signal.aborted) return;
      let value;
      try {
        value = await this.read();
      } catch {
        value = null;
      }
      // Always finish processing a reading that already started, even if stop()
      // aborted the loop while it was in flight.
      if (value === null) {
        failures += 1;
        if (failures >= this.maxSensorFailures) {
          await this._trip('temperature sensor lost during work');
          return;
        }
        continue;
      }
      failures = 0;
      this.note(value);
      if (value >= this.abortAt) {
        await this._trip(`${value.toFixed(1)} °C >= ${this.abortAt.toFixed(1)} °C during work`);
        return;
      }
    }
  }
}

/**
 * Run model work under waitUntilCool + ThermalWatchdog + post-work check.
 * @template T
 * @param {{ thermalGuard?: boolean, pauseAt: number, resumeAt: number, abortAt?: number, pollSeconds?: number, maxPauseSeconds?: number, killGraceSeconds?: number, maxSensorFailures?: number, read?: () => Promise<number | null>, wait?: (ms: number) => Promise<unknown>, now?: () => number, onKill?: (reason: string) => void, log?: (line: string) => void, errorLog?: (line: string) => void }} options
 * @param {(watchdog: { check: () => void, note: (value: number) => void, peak: number | null, tripped: boolean }) => Promise<T>} work
 * @returns {Promise<{ result: T, before: number, after: number, peak: number }>}
 */
export async function runProtected(options, work) {
  if (options.thermalGuard === false) {
    const result = await work({ check() {}, note() {}, peak: null, tripped: false });
    return { result, before: Number.NaN, after: Number.NaN, peak: Number.NaN };
  }
  const abortAt = options.abortAt ?? 90;
  const pollSeconds = options.pollSeconds ?? 2;
  const read = options.read ?? readTemperature;
  const wait = options.wait ?? sleep;
  const before = await waitUntilCool({
    pauseAt: options.pauseAt,
    resumeAt: options.resumeAt,
    abortAt,
    pollSeconds,
    maxPauseSeconds: options.maxPauseSeconds,
    read,
    wait,
    now: options.now,
    log: options.log,
  });
  const watchdog = new ThermalWatchdog({
    abortAt,
    pollSeconds,
    killGraceSeconds: options.killGraceSeconds,
    maxSensorFailures: options.maxSensorFailures,
    read,
    wait,
    onKill: options.onKill,
    log: options.errorLog,
  });
  watchdog.note(before);
  watchdog.start();
  let result;
  try {
    result = await work(watchdog);
    watchdog.check();
  } finally {
    await watchdog.stop();
  }
  // Re-check after stop() drains any sensor read that was already in flight.
  watchdog.check();
  const after = await read();
  if (after === null) {
    throw new ThermalAbortError('The temperature sensor stopped answering after work');
  }
  watchdog.note(after);
  if (after >= abortAt) {
    throw new ThermalAbortError(`${after.toFixed(1)} °C >= ${abortAt.toFixed(1)} °C (after work)`);
  }
  return {
    result,
    before,
    after,
    peak: Math.max(before, watchdog.peak ?? before, after),
  };
}

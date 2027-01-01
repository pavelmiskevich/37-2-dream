// Run with `node --test` in tools/depth: no model, no network.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { MODEL_ID, MODEL_REVISION, hasValidDepth, parseCli } from './depth.mjs';
import { depthPath, depthSize, setDepthInText } from './manifest.mjs';
import { encodeGreyPng, readPngHeader, readPngText } from './png.mjs';
import {
  LockHeldError,
  SensorUnavailableError,
  ThermalAbortError,
  ThermalWatchdog,
  acquireLock,
  readWindowsTemperature,
  restWithThermalGuard,
  runProtected,
  waitUntilCool,
} from './thermal.mjs';

const asset = (id, extra = {}) => ({ id, kind: 'still', file: `stills/${id}.webp`, width: 1280, height: 720, tags: { motifs: [] }, ...extra });
const text = `${JSON.stringify({ version: 1, assets: [asset('a'), asset('b')] }, null, 2)}\n`;

test('prefers the counter and falls back to the hottest WMI zone on failure', async () => {
  const run = (_file, args, _opts, done) => {
    if (args.at(-1).includes('Get-Counter')) return done(new Error('missing'));
    assert.match(args.at(-1), /MSAcpi_ThermalZoneTemperature/);
    done(null, '3100\r\n3582\r\n');
  };
  assert.ok(Math.abs(await readWindowsTemperature(run) - 85.05) < 0.001);
  assert.equal(await readWindowsTemperature((_file, args, _opts, done) => {
    assert.match(args.at(-1), /Get-Counter/);
    done(null, '42,5\n92,1');
  }), 92.1);
});

test('filters each zone before taking the maximum, then tries WMI if none remain', async () => {
  const read = (counter, wmi) => readWindowsTemperature((_file, args, opts, done) => {
    const primary = args.at(-1).includes('Get-Counter');
    if (!primary) assert.equal(opts.timeout, 20_000);
    done(null, primary ? counter : wmi);
  }, () => {});
  assert.equal(await read('warning\n0\n97,5\n999', '3100'), 97.5);
  assert.ok(Math.abs(await read('warning\n-273,15\n999', 'warning\n0\n3582\n9999') - 85.05) < 0.001);
  assert.equal(await read('', '0'), null);
  assert.equal(await read('bad', 'bad'), null);
});

test('reports both timeouts and refuses startup without a reading', async () => {
  const timeout = Object.assign(new Error(), { killed: true });
  const messages = [];
  const read = () => readWindowsTemperature((_f, _a, _o, done) => done(timeout), (msg) => messages.push(msg));
  assert.equal(await read(), null);
  assert.match(messages[0], /30 s.*WMI.*20 s/);
  await assert.rejects(waitUntilCool({ pauseAt: 80, resumeAt: 70, read }),
    (error) => error instanceof SensorUnavailableError && /--no-thermal-guard/.test(error.message));
});

test('model revision is pinned to an exact commit SHA', () => {
  assert.equal(MODEL_ID, 'onnx-community/depth-anything-v2-small');
  assert.match(MODEL_REVISION, /^[0-9a-f]{40}$/);
});

test('depth maps are half the frame and live in depth/', () => {
  assert.deepEqual(depthSize({ width: 1280, height: 720 }), { width: 640, height: 360 });
  assert.deepEqual(depthSize({ width: 1281, height: 721 }), { width: 641, height: 361 });
  assert.equal(depthPath({ file: 'stills/yard-night.webp' }), 'depth/yard-night.png');
});

test('depth provenance is updated in place, including a change of revision', () => {
  const set = (input, revision) => setDepthInText(input, 'stills/a.webp', 'depth/a.png', {
    depthModel: `${MODEL_ID}@${revision}`, depthLicense: 'Apache-2.0',
  });
  const updated = set(set(text, 'main'), MODEL_REVISION);
  assert.equal(updated, set(text, MODEL_REVISION));
  const spaced = updated.replace(/"(depth|depthModel|depthLicense)": (.*),\n/g, '"$1" \t:  $2 , \t\n');
  assert.notEqual(spaced, updated);
  assert.equal(set(spaced, 'new'), set(text, 'new'));
  assert.equal(JSON.parse(updated).assets[0].depthModel, `${MODEL_ID}@${MODEL_REVISION}`);
});

test('every tracked depth map matches its source, model, revision and license', () => {
  const root = fileURLToPath(new URL('../../apps/web/public/library/', import.meta.url));
  const manifest = JSON.parse(readFileSync(path.join(root, 'library.json'), 'utf8'));
  for (const frame of manifest.assets.filter((item) => item.kind === 'still')) {
    assert.ok(hasValidDepth(root, frame), frame.id);
    assert.equal(hasValidDepth(root, { ...frame, depthModel: MODEL_ID + '@wrong' }), false);
  }
});

test('setDepthInText adds one line and nothing else', () => {
  const result = setDepthInText(text, 'stills/b.webp', 'depth/b.png');
  const added = result.split('\n').filter((line) => !text.split('\n').includes(line));
  assert.deepEqual(added, ['      "depth": "depth/b.png",']);
  assert.equal(result.split('\n').length, text.split('\n').length + 1);
  const parsed = JSON.parse(result);
  assert.equal(parsed.assets[1].depth, 'depth/b.png');
  assert.equal(parsed.assets[0].depth, undefined);
  assert.deepEqual(Object.keys(parsed.assets[1]).slice(0, 4), ['id', 'kind', 'file', 'depth']);
});

test('setDepthInText replaces an existing depth and keeps CRLF', () => {
  const once = setDepthInText(text, 'stills/a.webp', 'depth/old.png');
  const twice = setDepthInText(once, 'stills/a.webp', 'depth/a.png');
  assert.equal(twice.split('\n').length, once.split('\n').length);
  assert.equal(JSON.parse(twice).assets[0].depth, 'depth/a.png');
  const crlf = setDepthInText(text.replaceAll('\n', '\r\n'), 'stills/a.webp', 'depth/a.png');
  assert.ok(!/[^\r]\n/.test(crlf));
});

test('setDepthInText refuses an unknown or ambiguous file', () => {
  assert.throws(() => setDepthInText(text, 'stills/missing.webp', 'depth/x.png'));
  const twin = `${JSON.stringify({ version: 1, assets: [asset('a'), asset('a')] }, null, 2)}\n`;
  assert.throws(() => setDepthInText(twin, 'stills/a.webp', 'depth/a.png'));
});

test('reads a Uint8Array slice and ignores text behind a broken PNG signature', () => {
  const png = encodeGreyPng(Uint8Array.of(1), 1, 1, { Model: 'depth@test' });
  const bytes = new Uint8Array(png.length + 3);
  bytes.set(png, 3);
  const slice = bytes.subarray(3);
  assert.equal(readPngText(slice).Model, 'depth@test');
  slice[0] = 0;
  assert.deepEqual(Object.keys(readPngText(slice)), []);
  assert.deepEqual(Object.keys(readPngText(slice.subarray(0, 2))), []);
});

test('encodeGreyPng writes a readable 8-bit greyscale PNG with its text', () => {
  const pixels = Uint8Array.from({ length: 12 }, (_, i) => i * 20);
  const png = encodeGreyPng(pixels, 4, 3, { Model: 'some/model' });
  assert.deepEqual(readPngHeader(png), { width: 4, height: 3, bitDepth: 8, colourType: 0 });
  assert.ok(png.includes(Buffer.from('Model\0some/model', 'latin1')));
  const idat = png.indexOf('IDAT');
  const raw = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  assert.deepEqual([...raw.subarray(1, 5)], [0, 20, 40, 60]);
  assert.equal(readPngHeader(Buffer.from('not a png at all, just some text')), null);
  assert.throws(() => encodeGreyPng(pixels, 5, 3));
});

test('waitUntilCool waits from the pause threshold down to the resume threshold', async () => {
  const readings = [84, 78, 71, 69];
  let waits = 0;
  const options = { pauseAt: 80, resumeAt: 70, abortAt: 90, read: async () => readings.shift() ?? null, wait: async () => void (waits += 1), log: () => {} };
  assert.equal(await waitUntilCool(options), 69);
  assert.equal(waits, 3);
  assert.equal(await waitUntilCool({ ...options, read: async () => 75 }), 75);
  await assert.rejects(waitUntilCool({ ...options, read: async () => null }));
});

test('waitUntilCool aborts on abortAt, sensor loss during pause, and maxPauseSeconds', async () => {
  await assert.rejects(
    waitUntilCool({ pauseAt: 80, resumeAt: 70, abortAt: 90, read: async () => 90, wait: async () => {}, log: () => {} }),
    ThermalAbortError,
  );
  const rising = [82, 91];
  await assert.rejects(
    waitUntilCool({ pauseAt: 80, resumeAt: 70, abortAt: 90, read: async () => rising.shift() ?? 91, wait: async () => {}, log: () => {} }),
    ThermalAbortError,
  );
  const lost = [82, null];
  await assert.rejects(
    waitUntilCool({ pauseAt: 80, resumeAt: 70, abortAt: 90, read: async () => lost.shift() ?? null, wait: async () => {}, log: () => {} }),
    ThermalAbortError,
  );
  let t = 0;
  await assert.rejects(
    waitUntilCool({
      pauseAt: 80,
      resumeAt: 70,
      abortAt: 90,
      maxPauseSeconds: 10,
      pollSeconds: 5,
      read: async () => 82,
      now: () => t,
      wait: async (ms) => {
        t += ms / 1000;
      },
      log: () => {},
    }),
    ThermalAbortError,
  );
});

test('parseCli enforces --force with --only and thermal flag bounds', () => {
  assert.throws(() => parseCli(['--force']), /--only/);
  const ok = parseCli(['--force', '--only', 'yard-night', '--abort-at', '88', '--poll-interval', '1.5']);
  assert.equal(ok.force, true);
  assert.deepEqual([...ok.only], ['yard-night']);
  assert.equal(ok.abortAt, 88);
  assert.equal(ok.pollInterval, 1.5);
  assert.throws(() => parseCli(['--pause-at', '95', '--abort-at', '90']), /abort-at/);
  assert.throws(() => parseCli(['--poll-interval', '0']), /poll-interval/);
});

test('ThermalWatchdog tracks peak, trips on overheat, and respects killGrace', async () => {
  const readings = [70, 79, 92];
  let killed = false;
  const wd = new ThermalWatchdog({
    abortAt: 90,
    pollSeconds: 0.01,
    killGraceSeconds: 0.05,
    read: async () => readings.shift() ?? 92,
    onKill: () => {
      killed = true;
    },
    log: () => {},
  }).start();

  const deadline = Date.now() + 2000;
  while (!killed && Date.now() < deadline) await sleep(10);
  assert.equal(killed, true);
  assert.equal(wd.tripped, true);
  assert.equal(wd.peak, 92);
  assert.throws(() => wd.check(), ThermalAbortError);
  await wd.stop();

  let killedEarly = false;
  const wd2 = new ThermalWatchdog({
    abortAt: 90,
    pollSeconds: 0.01,
    killGraceSeconds: 1.0,
    read: async () => 95,
    onKill: () => {
      killedEarly = true;
    },
    log: () => {},
  }).start();
  const d2 = Date.now() + 2000;
  while (!wd2.tripped && Date.now() < d2) await sleep(10);
  assert.equal(wd2.tripped, true);
  await wd2.stop();
  assert.equal(killedEarly, false);
});

test('ThermalWatchdog trips after consecutive sensor failures', async () => {
  const wd = new ThermalWatchdog({
    abortAt: 90,
    pollSeconds: 0.01,
    killGraceSeconds: 1.0,
    maxSensorFailures: 3,
    read: async () => null,
    onKill: () => {},
    log: () => {},
  }).start();
  const deadline = Date.now() + 2000;
  while (!wd.tripped && Date.now() < deadline) await sleep(10);
  assert.equal(wd.tripped, true);
  await wd.stop();
});

test('runProtected watches during work and restWithThermalGuard aborts during rest', async () => {
  const readings = [65, 92];
  await assert.rejects(
    runProtected(
      {
        pauseAt: 80,
        resumeAt: 70,
        abortAt: 90,
        pollSeconds: 0.01,
        killGraceSeconds: 1.0,
        read: async () => readings.shift() ?? 92,
        onKill: () => {},
        errorLog: () => {},
      },
      async (watchdog) => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          watchdog.check();
          await sleep(10);
        }
      },
    ),
    ThermalAbortError,
  );

  let now = 0;
  const restReadings = [70, 91];
  await assert.rejects(
    restWithThermalGuard({
      seconds: 10,
      abortAt: 90,
      pollSeconds: 2,
      now: () => now,
      wait: async (ms) => {
        now += ms / 1000;
      },
      read: async () => restReadings.shift() ?? 91,
    }),
    ThermalAbortError,
  );
  assert.ok(now < 10);

  let nowLost = 0;
  await assert.rejects(
    restWithThermalGuard({
      seconds: 10,
      abortAt: 90,
      pollSeconds: 2,
      now: () => nowLost,
      wait: async (ms) => {
        nowLost += ms / 1000;
      },
      read: async () => null,
    }),
    ThermalAbortError,
  );
});

function findPython() {
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (res.status === 0) return bin;
  }
  return null;
}

const GEN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../generation');

test('acquireLock blocks a second acquirer, releases cleanly, and reclaims stale locks', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dream-depth-lock-'));
  try {
    const lockPath = path.join(tmp, '.generate.lock');
    const lock1 = acquireLock(lockPath, { tool: 'depth' });
    assert.throws(() => acquireLock(lockPath, { tool: 'depth' }), LockHeldError);
    lock1.release();
    const lock2 = acquireLock(lockPath, { tool: 'depth' });
    lock2.release();

    // Dead PID stale lock.
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, tool: 'generate', token: 'dead' }) + '\n', 'utf8');
    const lock3 = acquireLock(lockPath, { tool: 'depth', isPidAlive: () => false });
    const record = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(record.pid, process.pid);
    lock3.release();

    // Empty legacy 0-byte lock file.
    writeFileSync(lockPath, '', 'utf8');
    const oldDate = new Date(Date.now() - 10_000);
    utimesSync(lockPath, oldDate, oldDate);
    const lock4 = acquireLock(lockPath, { tool: 'depth' });
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
    lock4.release();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('acquireLock shares the lock with Python FileLock and recovers from a crashed Python process', async (t) => {
  const python = findPython();
  if (!python) {
    t.skip('python is not installed');
    return;
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dream-cross-lock-'));
  try {
    const lockPath = path.join(tmp, '.generate.lock');

    // 1. Python holds the lock -> Node must refuse; after release -> Node succeeds.
    const holdScript = [
      `import sys; sys.path.insert(0, ${JSON.stringify(GEN_DIR)})`,
      'from pathlib import Path',
      'import thermal',
      `lock = thermal.FileLock(Path(${JSON.stringify(lockPath)}))`,
      'lock.acquire()',
      'print("LOCKED", flush=True)',
      'sys.stdin.readline()',
      'lock.release()',
    ].join('; ');
    const holder = spawn(python, ['-c', holdScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      holder.stdout.once('data', resolve);
      holder.once('error', reject);
      holder.once('exit', (code) => reject(new Error(`python exited early: ${code}`)));
    });
    assert.throws(() => acquireLock(lockPath, { tool: 'depth' }), LockHeldError);
    holder.stdin.write('release\n');
    await new Promise((resolve) => holder.once('exit', resolve));
    const afterRelease = acquireLock(lockPath, { tool: 'depth' });

    // 2. Node holds the lock -> Python must refuse with GuardRefused.
    const probeScript = [
      `import sys; sys.path.insert(0, ${JSON.stringify(GEN_DIR)})`,
      'from pathlib import Path',
      'import thermal',
      'try:',
      `  thermal.FileLock(Path(${JSON.stringify(lockPath)})).acquire()`,
      '  sys.exit(0)',
      'except thermal.GuardRefused:',
      '  sys.exit(2)',
    ].join('\n');
    const probe = spawnSync(python, ['-c', probeScript], { encoding: 'utf8' });
    assert.equal(probe.status, 2);
    afterRelease.release();

    // 3. Python acquires and crashes via os._exit(3) -> Node reclaims stale lock.
    const crashScript = [
      `import os, sys; sys.path.insert(0, ${JSON.stringify(GEN_DIR)})`,
      'from pathlib import Path',
      'import thermal',
      `thermal.FileLock(Path(${JSON.stringify(lockPath)})).acquire()`,
      'os._exit(3)',
    ].join('; ');
    const crashed = spawnSync(python, ['-c', crashScript], { encoding: 'utf8' });
    assert.equal(crashed.status, 3);
    const reclaimed = acquireLock(lockPath, { tool: 'depth' });
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
    reclaimed.release();

    // Sanity check: thermal.mjs path resolves as file URL cleanly.
    assert.ok(pathToFileURL(lockPath).href.startsWith('file:'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('runProtected processes an in-flight emergency reading when work finishes before poll resolves', async () => {
  let readCount = 0;
  let markReadStarted;
  const secondReadStarted = new Promise((resolve) => {
    markReadStarted = resolve;
  });
  let resolveSecondRead;
  const secondReadValue = new Promise((resolve) => {
    resolveSecondRead = resolve;
  });

  const runPromise = runProtected(
    {
      pauseAt: 80,
      resumeAt: 70,
      abortAt: 90,
      pollSeconds: 0.01,
      killGraceSeconds: 1.0,
      read: async () => {
        readCount += 1;
        if (readCount === 1) return 70;
        if (readCount === 2) {
          markReadStarted();
          return secondReadValue;
        }
        return 78;
      },
      onKill: () => {},
      log: () => {},
      errorLog: () => {},
    },
    async () => {
      await secondReadStarted;
      // Work finishes right after the second poll started, before it resolves with 92 C.
      setImmediate(() => resolveSecondRead(92));
      return 'should-abort';
    },
  );

  await assert.rejects(runPromise, ThermalAbortError);
  assert.equal(readCount, 2);
});

test('an old live reclaim guard is exclusive, but a dead guard can be recovered', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dream-reclaim-'));
  try {
    const file = path.join(tmp, 'gen.lock');
    const guard = file + '.reclaim';
    const stale = JSON.stringify({ pid: 11 });
    const owner = JSON.stringify({ pid: 22 });
    writeFileSync(file, stale);
    writeFileSync(guard, owner);
    const old = new Date(Date.now() - 60_000);
    utimesSync(guard, old, old);
    assert.throws(() => acquireLock(file, { isPidAlive: (pid) => pid === 22 }), LockHeldError);
    assert.equal(readFileSync(file, 'utf8'), stale);
    assert.equal(readFileSync(guard, 'utf8'), owner);
    const lock = acquireLock(file, { isPidAlive: () => false });
    lock.release();
    assert.deepEqual(readdirSync(tmp), []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('acquireLock refuses a fresh empty lock file instead of reclaiming it prematurely', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dream-fresh-empty-lock-'));
  try {
    const lockPath = path.join(tmp, '.generate.lock');
    writeFileSync(lockPath, '', 'utf8');
    assert.throws(() => acquireLock(lockPath, { tool: 'depth' }), LockHeldError);
    assert.equal(readFileSync(lockPath, 'utf8'), '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('acquireLock prevents double acquisition when a peer wins before publish (Node <-> Python)', (t) => {
  const python = findPython();
  if (!python) {
    t.skip('python is not installed');
    return;
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dream-race-lock-'));
  try {
    const lockPath = path.join(tmp, '.generate.lock');

    // Direction 1: Node stages its lock, pauses before publish, Python wins the lock, Node must fail.
    let pythonPid = null;
    assert.throws(
      () =>
        acquireLock(lockPath, {
          tool: 'depth',
          beforePublish() {
            const winScript = [
              `import json, os, sys; sys.path.insert(0, ${JSON.stringify(GEN_DIR)})`,
              'from pathlib import Path',
              'import thermal',
              `lock = thermal.FileLock(Path(${JSON.stringify(lockPath)}))`,
              'lock.acquire()',
              'print(os.getpid(), flush=True)',
            ].join('; ');
            // Keep the Python winner alive check via a mock alive PID stored in the lock file.
            const res = spawnSync(python, ['-c', winScript], { encoding: 'utf8' });
            assert.equal(res.status, 0, res.stderr);
            pythonPid = Number(res.stdout.trim());
          },
          isPidAlive: (pid) => pid === pythonPid,
        }),
      LockHeldError,
    );
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, pythonPid);
    rmSync(lockPath, { force: true });

    // Direction 2: Python stages its lock, pauses before publish, Node wins the lock, Python must fail.
    const thermalUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'thermal.mjs')).href;
    const raceScript = [
      `import json, subprocess, sys; sys.path.insert(0, ${JSON.stringify(GEN_DIR)})`,
      'from pathlib import Path',
      'import thermal',
      `lock_path = Path(${JSON.stringify(lockPath)})`,
      'winner = {}',
      'def win_node():',
      `    code = "import { acquireLock } from " + json.dumps(${JSON.stringify(thermalUrl)}) + "; const l = acquireLock(" + json.dumps(str(lock_path)) + ", { tool: 'depth' }); console.log(process.pid);"`,
      `    res = subprocess.run([${JSON.stringify(process.execPath)}, "--input-type=module", "-e", code], capture_output=True, text=True, check=True)`,
      '    winner["pid"] = int(res.stdout.strip())',
      'lock = thermal.FileLock(lock_path, before_publish=win_node, is_pid_alive=lambda pid: pid == winner.get("pid"))',
      'try:',
      '    lock.acquire()',
      '    sys.exit(0)',
      'except thermal.GuardRefused:',
      '    data = json.loads(lock_path.read_text(encoding="utf-8"))',
      '    assert data["pid"] == winner["pid"]',
      '    sys.exit(2)',
    ].join('\n');
    const race = spawnSync(python, ['-c', raceScript], { encoding: 'utf8' });
    assert.equal(race.status, 2, race.stderr);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

#!/usr/bin/env node
// Depth maps for the stills of the dream library (#36, D-028).
//
//   node depth.mjs [--library <dir>] [--force --only <id>] [--threads 2]
//                  [--rest 15] [--pause-at 80] [--resume-at 70] [--abort-at 90]
//                  [--poll-interval 2] [--lock <path>] [--no-thermal-guard]
//
// For every still of `library.json` without a valid depth map: runs Depth
// Anything V2 Small on the CPU, writes `depth/<name>.png` (8-bit greyscale,
// half the frame, bright = near) and adds `"depth"` to the asset.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { depthPath, depthSize, setDepthInText } from './manifest.mjs';
import { encodeGreyPng, readPngHeader, readPngText } from './png.mjs';
import {
  DEFAULT_LOCK,
  EXIT_REFUSED,
  EXIT_THERMAL_ABORT,
  LockHeldError,
  SensorUnavailableError,
  ThermalAbortError,
  acquireLock,
  restWithThermalGuard,
  runProtected,
} from './thermal.mjs';

/** ONNX weights of depth-anything/Depth-Anything-V2-Small for transformers.js. */
export const MODEL_ID = 'onnx-community/depth-anything-v2-small';
/** Exact commit SHA on Hugging Face so depth-map regeneration stays reproducible. */
export const MODEL_REVISION = '4472b7362082ad9968fee890ca0f1e5aca36b93d';
export const MODEL_LICENSE = 'Apache-2.0';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LIBRARY = path.resolve(HERE, '../../apps/web/public/library');
const MANIFEST_NAME = 'library.json';

export function parseCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      library: { type: 'string', default: DEFAULT_LIBRARY },
      force: { type: 'boolean', default: false },
      only: { type: 'string', multiple: true, default: [] },
      threads: { type: 'string', default: '2' },
      rest: { type: 'string', default: '15' },
      'pause-at': { type: 'string', default: '80' },
      'resume-at': { type: 'string', default: '70' },
      'abort-at': { type: 'string', default: '90' },
      'poll-interval': { type: 'string', default: '2' },
      lock: { type: 'string', default: DEFAULT_LOCK },
      'no-thermal-guard': { type: 'boolean', default: false },
      revision: { type: 'string', default: MODEL_REVISION },
    },
  });
  const number = (name, min) => {
    const value = Number(values[name]);
    if (!Number.isFinite(value) || value < min) throw new Error(`--${name} must be a number ≥ ${min}`);
    return value;
  };
  const options = {
    library: path.resolve(values.library),
    force: values.force,
    only: new Set(values.only),
    threads: Math.floor(number('threads', 1)),
    rest: number('rest', 0),
    pauseAt: number('pause-at', 1),
    resumeAt: number('resume-at', 1),
    abortAt: number('abort-at', 1),
    pollInterval: number('poll-interval', 0),
    lock: path.resolve(values.lock),
    thermalGuard: !values['no-thermal-guard'],
    revision: values.revision,
  };
  if (options.resumeAt >= options.pauseAt) throw new Error('--resume-at must be below --pause-at');
  if (options.pauseAt > options.abortAt) throw new Error('--pause-at must not exceed --abort-at');
  if (options.pollInterval <= 0) throw new Error('--poll-interval must be > 0');
  if (options.force && options.only.size === 0) {
    throw new Error('--force overwrites existing depth maps and requires --only <id>');
  }
  return options;
}

/** A depth map that is already there and has the right shape. */
export function hasValidDepth(library, asset) {
  if (!asset.depth) return false;
  const file = path.join(library, asset.depth);
  if (!existsSync(file)) return false;
  const bytes = readFileSync(file);
  const header = readPngHeader(bytes);
  const text = readPngText(bytes);
  if (!asset.depthModel?.startsWith(`${MODEL_ID}@`) || asset.depthLicense !== MODEL_LICENSE ||
      text.Model !== asset.depthModel || text.License !== asset.depthLicense || text.Source !== asset.file) return false;
  const size = depthSize(asset);
  return header !== null && header.width === size.width && header.height === size.height;
}

function writeAtomic(file, data) {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, file);
}

async function main() {
  const options = parseCli();
  const manifestPath = path.join(options.library, MANIFEST_NAME);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const stills = manifest.assets.filter((asset) => asset.kind === 'still');
  const todo = stills.filter(
    (asset) => (options.only.size === 0 || options.only.has(asset.id)) && (options.force || !hasValidDepth(options.library, asset)),
  );
  console.log(`${stills.length} stills in ${manifestPath}, ${todo.length} need a depth map`);
  if (todo.length === 0) return;

  if (options.force) {
    const existing = todo.filter((asset) => hasValidDepth(options.library, asset));
    if (existing.length > 0) {
      console.log(`Overwriting ${existing.length} existing depth map(s): ${existing.map((a) => a.id).join(', ')}`);
    }
  }

  // Be a quiet neighbour: other work runs on the same laptop.
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Not fatal: the thread limit still holds.
  }

  const guardOptions = {
    thermalGuard: options.thermalGuard,
    pauseAt: options.pauseAt,
    resumeAt: options.resumeAt,
    abortAt: options.abortAt,
    pollSeconds: options.pollInterval,
  };

  const lock = acquireLock(options.lock, { tool: 'depth' });
  try {
    // Loaded only now, so `--help`-like failures and no-op runs never touch the model.
    const { result: estimator } = await runProtected(guardOptions, async (watchdog) => {
      const { env, pipeline } = await import('@huggingface/transformers');
      watchdog.check();
      env.cacheDir = path.join(HERE, '.cache');
      const loaded = await pipeline('depth-estimation', MODEL_ID, {
        revision: options.revision,
        device: 'cpu',
        dtype: 'fp32',
        session_options: { intraOpNumThreads: options.threads, interOpNumThreads: 1 },
      });
      watchdog.check();
      return loaded;
    });
    const { RawImage } = await import('@huggingface/transformers');
    console.log(`Model ${MODEL_ID}@${options.revision} (${MODEL_LICENSE}), CPU, ${options.threads} threads`);

    mkdirSync(path.join(options.library, 'depth'), { recursive: true });
    let peak = Number.NEGATIVE_INFINITY;
    const started = performance.now();
    for (const [index, asset] of todo.entries()) {
      if (index > 0 && options.rest > 0) {
        if (options.thermalGuard) {
          await restWithThermalGuard({
            seconds: options.rest,
            abortAt: options.abortAt,
            pollSeconds: options.pollInterval,
          });
        } else {
          await sleep(options.rest * 1000);
        }
      }
      const frameStarted = performance.now();
      const size = depthSize(asset);
      const { result: small, before, after, peak: framePeak } = await runProtected(guardOptions, async (watchdog) => {
        const image = await RawImage.read(path.join(options.library, asset.file));
        if (image.width !== asset.width || image.height !== asset.height) {
          throw new Error(`${asset.id}: the file is ${image.width}x${image.height}, the manifest says ${asset.width}x${asset.height}`);
        }
        watchdog.check();
        // `depth` is the prediction resized to the frame and normalised to 0…255.
        const { depth } = await estimator(image);
        watchdog.check();
        const resized = await depth.resize(size.width, size.height);
        if (resized.channels !== 1) throw new Error(`${asset.id}: expected a one-channel depth map, got ${resized.channels}`);
        return resized;
      });

      const relative = depthPath(asset);
      writeAtomic(
        path.join(options.library, relative),
        encodeGreyPng(small.data, size.width, size.height, {
          Software: '37.2 Dream tools/depth',
          Source: asset.file,
          Model: `${MODEL_ID}@${options.revision}`,
          License: MODEL_LICENSE,
        }),
      );
      // Re-read: the manifest may have changed while the model was running.
      writeAtomic(manifestPath, setDepthInText(readFileSync(manifestPath, 'utf8'), asset.file, relative, {
        depthModel: `${MODEL_ID}@${options.revision}`,
        depthLicense: MODEL_LICENSE,
      }));

      if (Number.isFinite(framePeak)) peak = Math.max(peak, framePeak);
      const seconds = (performance.now() - frameStarted) / 1000;
      const temps = Number.isFinite(before) && Number.isFinite(after)
        ? `${before.toFixed(1)} → ${after.toFixed(1)} °C (peak ${framePeak.toFixed(1)} °C)`
        : 'temperature unknown';
      console.log(`[${index + 1}/${todo.length}] ${asset.id} → ${relative} ${size.width}x${size.height}, ${seconds.toFixed(1)} s, ${temps}`);
    }
    const total = (performance.now() - started) / 1000;
    console.log(`Done: ${todo.length} depth maps in ${total.toFixed(0)} s, peak ${Number.isFinite(peak) ? `${peak.toFixed(1)} °C` : 'unknown'}`);
  } finally {
    lock.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    if (error instanceof LockHeldError || error instanceof SensorUnavailableError) process.exitCode = EXIT_REFUSED;
    else if (error instanceof ThermalAbortError) process.exitCode = EXIT_THERMAL_ABORT;
    else process.exitCode = 1;
  });
}

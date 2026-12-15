#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BENCHMARKS, SCENARIOS } from './bench-scenarios.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { scenario: 'all', iterations: 1, seed: 1, json: false, timing: false, metricsFile: undefined, help: false };
  const readValue = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--') || next.trim() === '') throw new UsageError(`${flag} requires a value`);
    return next;
  };
  const nonNegative = (text, flag) => {
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      throw new UsageError(`${flag} must be a non-negative integer`);
    }
    return Number(text);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help': case '-h': options.help = true; break;
      case '--json': options.json = true; break;
      case '--timing': options.timing = true; break;
      case '--scenario': options.scenario = readValue(i, arg); i++; break;
      case '--iterations': {
        const value = nonNegative(readValue(i, arg), arg);
        if (value < 1) throw new UsageError(`${arg} must be a positive integer`);
        options.iterations = value;
        i++;
        break;
      }
      case '--seed': options.seed = nonNegative(readValue(i, arg), arg); i++; break;
      case '--metrics-file': options.metricsFile = readValue(i, arg); i++; break;
      default: throw new UsageError(`unknown option: ${arg}`);
    }
  }
  if (options.scenario !== 'all' && !SCENARIOS.includes(options.scenario)) {
    throw new UsageError(`unknown scenario: ${options.scenario}`);
  }
  return options;
}

function usage() {
  return [
    'Usage: node packages/tui-modes/scripts/bench-hotpaths.mjs [options]',
    'Options:',
    `  --scenario <${SCENARIOS.join('|')}|all>  Scenario to run (default: all)`,
    '  --iterations <N>                Iterations per scenario (default: 1)',
    '  --seed <n>                      Seed for frozen fixtures (default: 1)',
    '  --json                          Emit one deterministic JSON object to stdout',
    '  --metrics-file <path>           Write timing and memory metrics to a JSON file',
    '  --timing                        Write timing lines to stderr',
    '  --help                          Show this help',
  ].join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const names = options.scenario === 'all' ? SCENARIOS : [options.scenario];
  const metrics = { scenario: options.scenario, seed: options.seed, iterations: options.iterations, scenarios: {} };
  const checksums = [];
  let counts;
  for (const name of names) {
    const started = performance.now();
    const result = await BENCHMARKS[name]({ seed: options.seed, iterations: options.iterations });
    const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
    if (options.scenario === 'all') {
      counts ??= {};
      counts[name] = result.counts;
    } else {
      counts = result.counts;
    }
    checksums.push([name, result.checksum]);
    const memory = process.memoryUsage();
    metrics.scenarios[name] = { durationMs, memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed } };
    if (options.timing) process.stderr.write(`[timing] ${name}: ${durationMs.toFixed(3)}ms\n`);
  }
  const checksum = checksums.length === 1 ? checksums[0][1] : sha256(JSON.stringify(checksums));
  const output = { scenario: options.scenario, seed: options.seed, iterations: options.iterations, counts, checksum };
  if (options.metricsFile) {
    mkdirSync(dirname(options.metricsFile), { recursive: true });
    writeFileSync(options.metricsFile, `${JSON.stringify(metrics, null, 2)}\n`);
  }
  if (options.json) process.stdout.write(`${JSON.stringify(output)}\n`);
  else process.stdout.write(`scenario=${output.scenario} seed=${output.seed} iterations=${output.iterations} checksum=${output.checksum}\n`);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`bench-hotpaths: ${message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}

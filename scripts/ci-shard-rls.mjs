import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const USAGE =
  'Usage: node scripts/ci-shard-rls.mjs --shard I/N [--weights W1,W2,...] [--list|--run]';

function fail(message, usage = false) {
  console.error(`ci-shard-rls: ${message}`);
  if (usage) console.error(USAGE);
  process.exit(2);
}

function parseArgs(args) {
  let shard, weights, mode;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--shard': {
        if (shard) fail('duplicate --shard', true);
        const match = /^(\d+)\/(\d+)$/.exec(args[++i] ?? '');
        if (!match) fail('invalid --shard', true);
        shard = match.slice(1).map(Number);
        if (
          !shard.every(Number.isSafeInteger) ||
          shard[0] < 1 || shard[1] < 1 || shard[0] > shard[1]
        ) fail('invalid shard range', true);
        break;
      }
      case '--weights': {
        if (weights) fail('duplicate --weights', true);
        const values = (args[++i] ?? '').split(',');
        weights = values.map(Number);
        if (values.some((v, j) =>
          !v.trim() || !Number.isFinite(weights[j]) || weights[j] <= 0
        )) fail('weights must be positive finite numbers', true);
        break;
      }
      case '--list':
      case '--run':
        if (mode) fail('specify only one mode', true);
        mode = args[i];
        break;
      default:
        fail(`unknown argument: ${args[i]}`, true);
    }
  }

  if (!shard) fail('--shard is required', true);
  if (weights && weights.length !== shard[1]) {
    fail('number of weights must equal shard count', true);
  }
  if (weights && !Number.isFinite(weights.reduce((a, b) => a + b, 0))) {
    fail('total weight must be finite', true);
  }

  return { shard, weights, mode: mode ?? '--list' };
}

const { shard: [index, count], weights, mode } = parseArgs(process.argv.slice(2));

let scripts;
try {
  scripts = JSON.parse(readFileSync('./package.json', 'utf8')).scripts ?? {};
} catch (error) {
  fail(`cannot read package.json: ${error.message}`);
}

function expand(name, stack = []) {
  if (stack.includes(name)) {
    fail(`script cycle: ${[...stack, name].join(' -> ')}`);
  }

  if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== 'string') {
    fail(`unknown script: ${name}`);
  }

  return scripts[name].split('&&').flatMap(raw => {
    const command = raw.trim();
    if (!command) fail(`empty command in script: ${name}`);
    if (/[;|`&"'$<>*?~\\]/.test(command)) {
      fail(`unsupported shell metacharacter in script: ${name}`);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command)) {
      fail(`unsupported leading env assignment in script: ${name}`);
    }

    const nested = /^npm\s+run\s+(\S+)$/.exec(command);
    return nested ? expand(nested[1], [...stack, name]) : [command];
  });
}

const segments = expand('test:rls').map((command, i) => {
  const tokens = command.split(/\s+/);
  const files = tokens.filter(token => /\.test\.[cm]?[jt]sx?$/.test(token)).length;
  return { index: i + 1, command, tokens, files, weight: Math.max(1, files) };
});

if (count > segments.length) {
  fail('cannot create more non-empty shards than segments', true);
}

const shardWeights = weights ?? Array(count).fill(1);
const totalShardWeight = shardWeights.reduce((sum, w) => sum + w, 0);
const totalWeight = segments.reduce((sum, s) => sum + s.weight, 0);
const totalFiles = segments.reduce((sum, s) => sum + s.files, 0);

const slices = [];
let start = 0;
let end = 0;
let cumulativeWeight = 0;
let cumulativeShardWeight = 0;

for (let k = 0; k < count; k++) {
  cumulativeShardWeight += shardWeights[k];
  const target = totalWeight * (cumulativeShardWeight / totalShardWeight);
  const maxEnd = segments.length - (count - k - 1);

  if (k === count - 1) {
    end = segments.length;
  } else {
    // Reserve at least one segment for each remaining shard.
    while (end < maxEnd && (end === start || cumulativeWeight < target)) {
      cumulativeWeight += segments[end++].weight;
    }
  }

  slices.push(segments.slice(start, end));
  start = end;
}

const selected = slices[index - 1];
const files = selected.reduce((sum, s) => sum + s.files, 0);
const summary =
  `shard ${index}/${count}: ${selected.length} segments, ${files} files ` +
  `(of ${segments.length} segments, ${totalFiles} files total)`;

if (mode === '--list') {
  for (const segment of selected) {
    console.log(`${segment.index}: ${segment.command}`);
  }
  console.log(summary);
} else {
  console.log(summary);

  const env = {
    ...process.env,
    PATH: path.join(process.cwd(), 'node_modules', '.bin') +
      path.delimiter + (process.env.PATH ?? ''),
  };

  for (const segment of selected) {
    const [executable, ...args] = segment.tokens;
    let status = 1;

    console.log(`::group::segment ${segment.index}: ${segment.command}`);
    try {
      const result = spawnSync(executable, args, {
        shell: false,
        stdio: 'inherit',
        env,
      });
      if (result.error) {
        console.error(`ci-shard-rls: cannot start ${executable}: ${result.error.code}`);
      }
      status = result.error || result.signal ? 1 : (result.status ?? 1);
    } catch {
      status = 1;
    } finally {
      console.log('::endgroup::');
    }

    if (status !== 0) {
      console.error(`ci-shard-rls: segment ${segment.index} failed`);
      process.exit(status);
    }
  }
}

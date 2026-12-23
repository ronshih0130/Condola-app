import { freshCopy, laneOf, laneSetting, runLanes, runSegment, SLOWER } from './ci-db-lanes.mjs';
import { listSuite } from './run-test-lists.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const USAGE =
  'Usage: node scripts/ci-shard-rls.mjs --shard I/N [--weights W1,W2,... | --other-seconds S1,S2,...] [--list|--run]';

function fail(message, usage = false) {
  console.error(`ci-shard-rls: ${message}`);
  if (usage) console.error(USAGE);
  process.exit(2);
}

function parseArgs(args) {
  let shard, weights, other, mode;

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
      case '--other-seconds': {
        if (other) fail('duplicate --other-seconds', true);
        const values = (args[++i] ?? '').split(',');
        other = values.map(Number);
        if (values.some((v, j) => !/^\d+$/.test(v) || !Number.isSafeInteger(other[j]))) {
          fail('other seconds must be whole numbers', true);
        }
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
  if (other && weights) fail('use --weights or --other-seconds, not both', true);
  if (other && other.length !== shard[1]) fail('number of other seconds must equal shard count', true);
  if (weights && !Number.isFinite(weights.reduce((a, b) => a + b, 0))) {
    fail('total weight must be finite', true);
  }

  return { shard, weights, other, mode: mode ?? '--list' };
}

const { shard: [index, count], weights, other, mode } = parseArgs(process.argv.slice(2));

let lanes, segments;
try {
  lanes = laneSetting(process.env.CI_DB_LANES);
  segments = listSuite('rls').map(({ prefix, files }, i) => {
    const tokens = [...prefix, ...files];
    return { index: i + 1, command: tokens.join(' '), tokens, files: files.length, weight: Math.max(1, files.length), lane: lanes.two ? laneOf(files) : 1 };
  });
} catch (error) {
  fail(error.message);
}

// Balance by measured time. --other-seconds is what each machine spends outside test:rls.
// Many files share one database and depend on its order, so every machine still runs one
// unbroken stretch of the original list. Only the cut points, and which machine takes which
// stretch, depend on the timings. Stale timings cost balance, never coverage.
// With two lanes a machine is done when its longer lane is.
function planByTime(other) {
  const { seconds } = JSON.parse(readFileSync(new URL('../ci/rls-timings.json', import.meta.url), 'utf8'));
  const known = Object.values(seconds);
  if (!known.length || known.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) fail('invalid RLS timings');
  const typical = known.sort((a, b) => a - b)[known.length >> 1];
  const cost = segments.map(s => s.tokens.slice(-s.files).reduce((sum, file) => sum + (seconds[file] ?? typical), 0) * (lanes.two ? SLOWER : 1));

  function fill(order, limit) {
    const ends = [];
    let at = 0;
    for (const machine of order) {
      const load = { 1: other[machine], 2: other[machine] };
      while (at < cost.length && load[segments[at].lane] + cost[at] <= limit) load[segments[at].lane] += cost[at++];
      ends.push(at);
    }
    return at === cost.length ? ends : null;
  }

  // Machines with equal other work are interchangeable, so try each distinct order once.
  const orders = [];
  (function arrange(order, rest) {
    if (!rest.length) return orders.push(order);
    const tried = new Set();
    for (const machine of rest) {
      if (tried.has(other[machine])) continue;
      tried.add(other[machine]);
      arrange([...order, machine], rest.filter(m => m !== machine));
    }
  })([], other.map((_, i) => i));

  let best;
  for (const order of orders) {
    let low = 0;
    let high = Math.ceil(Math.max(...other) + cost.reduce((a, b) => a + b, 0));
    while (low < high) {
      const middle = (low + high) >> 1;
      if (fill(order, middle)) high = middle;
      else low = middle + 1;
    }
    if (!best || high < best.limit) best = { order, limit: high };
  }
  const ends = fill(best.order, best.limit);
  const slices = [];
  best.order.forEach((machine, i) => { slices[machine] = segments.slice(ends[i - 1] ?? 0, ends[i]); });
  const planned = slices.flat().map(s => s.index).sort((a, b) => a - b);
  if (planned.length !== segments.length || planned.some((v, i) => v !== i + 1)) fail('plan does not cover every segment once');
  return slices;
}

if (!other && count > segments.length) {
  fail('cannot create more non-empty shards than segments', true);
}

const shardWeights = weights ?? Array(count).fill(1);
const totalShardWeight = shardWeights.reduce((sum, w) => sum + w, 0);
const totalWeight = segments.reduce((sum, s) => sum + s.weight, 0);
const totalFiles = segments.reduce((sum, s) => sum + s.files, 0);

const slices = other ? planByTime(other) : [];
let start = 0;
let end = 0;
let cumulativeWeight = 0;
let cumulativeShardWeight = 0;

for (let k = 0; !other && k < count; k++) {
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
  `(of ${segments.length} segments, ${totalFiles} files total)` +
  (lanes.two ? `, ${selected.filter(s => s.lane === 2).length} segments in lane 2` : '');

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

  if (lanes.two) {
    if (!process.env.CI_LANE2_DATABASE_URL) fail('two lanes need CI_LANE2_DATABASE_URL');
    const { default: { Client } } = await import('pg');
    // Not process.exit(): that would cut off output still waiting for a slow log reader.
    process.exitCode = await runLanes(selected, {
      reverse: lanes.reverse,
      run: (segment, url) => runSegment(segment, url ? { ...env, DATABASE_URL: url } : env),
      copy: freshCopy(Client, process.env.CI_LANE2_DATABASE_URL),
    });
  }

  for (const segment of lanes.two ? [] : selected) {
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

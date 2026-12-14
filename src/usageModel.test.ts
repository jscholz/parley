import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  axis, cacheHitRate, compact, dollars, fillDays, hasCost, labelDays, layoutChart, percent, processed, share,
} from './usageModel.ts';

const day = (d: string, input = 0, output = 0, cache = 0, cost = 0) => ({
  day: d, input_tokens: input, output_tokens: output, cache_read_tokens: cache, estimated_cost: cost, actual_cost: 0, sessions: 1, api_calls: 1,
});
const totals = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 900, estimated_cost: 0, actual_cost: 0, sessions: 3, api_calls: 7 };

describe('usage numbers', () => {
  it('processed is input plus output; the hit rate is over all input', () => {
    assert.equal(processed(totals), 110);
    assert.equal(cacheHitRate(totals), 0.9);
    assert.equal(cacheHitRate({ input_tokens: 0, cache_read_tokens: 0 }), 0);
    assert.equal(share({ input_tokens: 50, output_tokens: 5 }, totals), 0.5);
    assert.equal(share({ input_tokens: 50 }, { input_tokens: 0, output_tokens: 0 }), 0);
  });

  it('formats like the native app', () => {
    assert.deepEqual([55_307_936, 9_812, 12_345, 999, 2_100_000_000].map(compact), ['55.3M', '9.8k', '12k', '999', '2.1B']);
    assert.equal(percent(0.896), '90%');
    assert.equal(dollars(3.456), '$3.46');
    assert.equal(dollars(1234.5), '$1235');
  });

  it('knows when there is no cost to show', () => {
    const report = { period_days: 7, daily: [day('2026-12-13', 1, 1)], by_model: [], totals };
    assert.equal(hasCost(report), false);
    assert.equal(hasCost({ ...report, daily: [day('2026-12-13', 1, 1, 0, 0.02)] }), true);
    assert.equal(hasCost({ ...report, totals: { ...totals, actual_cost: 1 } }), true);
  });
});

describe('fillDays', () => {
  const today = new Date(2026, 11, 14);
  it('gives every day of the period a slot, oldest first', () => {
    const days = fillDays([day('2026-12-12', 5), day('2026-12-14', 7)], 7, today);
    assert.deepEqual(days.map((d) => d.day), ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14']);
    assert.deepEqual(days.map((d) => d.input_tokens), [0, 0, 0, 0, 5, 0, 7]);
  });
  it('keeps a bucket that falls just outside the window (the agent cuts by hours, not days)', () => {
    assert.deepEqual(fillDays([day('2026-12-13', 5), day('2026-12-14', 7)], 1, today).map((d) => d.day), ['2026-12-13', '2026-12-14']);
    assert.deepEqual(fillDays([], 1, today).map((d) => d.day), ['2026-12-14']);
  });
  it('crosses a month boundary', () => {
    assert.equal(fillDays([], 30, today)[0].day, '2026-11-15');
    assert.equal(fillDays([], 30, today).length, 30);
  });
});

describe('chart geometry', () => {
  it('picks a round ceiling', () => {
    assert.deepEqual(axis(0), { top: 1, ticks: [0, 1] });
    assert.deepEqual(axis(87).ticks, [0, 25, 50, 75, 100]);
    assert.deepEqual(axis(1_010_000).ticks, [0, 500_000, 1_000_000, 1_500_000]);
    assert.equal(axis(4).top, 4);
    assert.ok(axis(0.37).top >= 0.37);
  });

  it('stacks input, cache read, output from the baseline up, inside the plot', () => {
    const chart = layoutChart([day('2026-12-13', 100, 50, 250), day('2026-12-14')], 'tokens', 200, 100);
    assert.equal(chart.top, 400);
    const [bar, empty] = chart.bars;
    assert.deepEqual(bar.segments.map((s) => s.key), ['input_tokens', 'cache_read_tokens', 'output_tokens']);
    assert.equal(bar.total, 400);
    assert.equal(bar.segments[0].y + bar.segments[0].height, 100, 'the first segment sits on the baseline');
    assert.equal(bar.segments[2].y, 0, 'a bar at the ceiling reaches the top');
    for (let i = 1; i < bar.segments.length; i += 1) {
      const below = bar.segments[i - 1]; const seg = bar.segments[i];
      assert.equal(below.y - (seg.y + seg.height), 2, 'a 2px gap separates stacked segments');
    }
    assert.deepEqual(empty.segments, []);
    assert.ok(bar.x >= 0 && bar.x + bar.width <= 100 && empty.x >= 100);
    assert.deepEqual(chart.ticks.map((t) => t.y), [100, 75, 50, 25, 0]);
  });

  it('draws one bar per day in cost mode', () => {
    const chart = layoutChart([day('2026-12-14', 1, 1, 1, 2.5)], 'cost', 100, 100);
    assert.deepEqual(chart.bars[0].segments.map((s) => [s.key, s.value]), [['cost', 2.5]]);
  });

  it('keeps 90 bars inside a phone-width plot', () => {
    const days = Array.from({ length: 90 }, (_, i) => day(`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, 10));
    const chart = layoutChart(days, 'tokens', 280, 160);
    for (const b of chart.bars) assert.ok(b.width >= 1 && b.x >= 0 && b.x + b.width <= 280.001, `${b.x}+${b.width}`);
  });

  it('labels a handful of days, always the last', () => {
    assert.deepEqual(labelDays(7, 7), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(labelDays(30, 5), [5, 11, 17, 23, 29]);
    assert.deepEqual(labelDays(0, 5), []);
  });
});

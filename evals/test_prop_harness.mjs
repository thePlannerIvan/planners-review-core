import assert from 'node:assert/strict';
import test from 'node:test';

import { createPrng, forAll, forAllAsync, gen, resolveSeed } from './lib/prop.mjs';

test('PRNG is deterministic for the same seed and diverges across seeds', () => {
  const a = createPrng(123456);
  const b = createPrng(123456);
  const c = createPrng(654321);
  const seqA = Array.from({ length: 20 }, () => a.nextUint32());
  const seqB = Array.from({ length: 20 }, () => b.nextUint32());
  const seqC = Array.from({ length: 20 }, () => c.nextUint32());
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
});

test('resolveSeed honors explicit seed, PROP_SEED env var, and deterministic fallback', () => {
  const prev = process.env.PROP_SEED;
  try {
    delete process.env.PROP_SEED;
    const def1 = resolveSeed(undefined, 'suite-a');
    const def2 = resolveSeed(undefined, 'suite-a');
    const defOther = resolveSeed(undefined, 'suite-b');
    assert.equal(def1, def2);
    assert.notEqual(def1, defOther);

    process.env.PROP_SEED = '987654321';
    assert.equal(resolveSeed(undefined, 'suite-a'), 987654321);
    assert.equal(resolveSeed(42, 'suite-a'), 42);

    process.env.PROP_SEED = 'repro-tag';
    assert.equal(resolveSeed(undefined, 'suite-a'), resolveSeed(undefined, 'suite-b'));
  } finally {
    if (prev === undefined) delete process.env.PROP_SEED;
    else process.env.PROP_SEED = prev;
  }
});

test('forAll shrinks failing integers, arrays, strings, and records to minimal counterexamples and reports PROP_SEED', () => {
  let caught = null;
  try {
    forAll(gen.integer(0, 10000), (n) => {
      assert.ok(n < 17, `too large: ${n}`);
    }, { runs: 200, seed: 20261209, name: 'int-threshold' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected property to fail');
  assert.match(caught.message, /PROP_SEED=20261209/);
  assert.equal(caught.counterexample, 17, 'integer should shrink exactly to minimal threshold 17');

  // Array shrinking: smallest array containing an element >= 50 is [50]
  let arrErr = null;
  try {
    forAll(gen.array(gen.integer(0, 200), { minLength: 0, maxLength: 16 }), (arr) => {
      assert.equal(arr.some((x) => x >= 50), false);
    }, { runs: 200, seed: 777, name: 'array-shrink' });
  } catch (err) {
    arrErr = err;
  }
  assert.ok(arrErr);
  assert.deepEqual(arrErr.counterexample, [50]);

  // String shrinking: smallest string containing '!' is "!"
  let strErr = null;
  try {
    forAll(gen.string({ minLength: 0, maxLength: 24, alphabet: 'abc!xyz' }), (s) => {
      assert.equal(s.includes('!'), false);
    }, { runs: 200, seed: 1337, name: 'string-shrink' });
  } catch (err) {
    strErr = err;
  }
  assert.ok(strErr);
  assert.equal(strErr.counterexample, '!');

  // Record shrinking: shrinks both fields independently
  let recErr = null;
  try {
    forAll(
      gen.record({
        count: gen.integer(0, 100),
        flag: gen.boolean(),
        items: gen.array(gen.oneOf(['ok', 'bad']), { minLength: 0, maxLength: 8 }),
      }),
      (v) => {
        assert.equal(v.flag && v.items.includes('bad'), false);
      },
      { runs: 300, seed: 4242, name: 'record-shrink' },
    );
  } catch (err) {
    recErr = err;
  }
  assert.ok(recErr);
  assert.deepEqual(recErr.counterexample, { count: 0, flag: true, items: ['bad'] });
});

test('PROP_SEED reproduces exact failing counterexample sequence', () => {
  const prev = process.env.PROP_SEED;
  try {
    process.env.PROP_SEED = '314159';
    const seen1 = [];
    forAll(gen.tuple(gen.integer(-50, 50), gen.string({ maxLength: 8 })), (v) => {
      seen1.push(v);
    }, { runs: 25, name: 'repro' });

    const seen2 = [];
    forAll(gen.tuple(gen.integer(-50, 50), gen.string({ maxLength: 8 })), (v) => {
      seen2.push(v);
    }, { runs: 25, name: 'repro' });

    assert.deepEqual(seen1, seen2);
  } finally {
    if (prev === undefined) delete process.env.PROP_SEED;
    else process.env.PROP_SEED = prev;
  }
});

test('forAll rejects async predicates synchronously, while forAllAsync supports async predicates and shrinking', async () => {
  assert.throws(
    () => forAll(gen.integer(0, 10), async () => {}, { runs: 5, seed: 1 }),
    /forAllAsync/,
  );

  let caught = null;
  try {
    await forAllAsync(
      gen.operations(gen.oneOf(['noop', 'inc', 'boom']), { minLength: 0, maxLength: 12 }),
      async (ops) => {
        await Promise.resolve();
        assert.equal(ops.includes('boom'), false);
      },
      { runs: 150, seed: 99, name: 'async-ops' },
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.match(caught.message, /PROP_SEED=99/);
  assert.deepEqual(caught.counterexample, ['boom']);
});

test('path generators emit valid relative paths and adversarial traversal/null-byte paths when enabled', () => {
  const safePaths = [];
  forAll(gen.relativePath({ minDepth: 1, maxDepth: 4, allowTraversal: false, allowNull: false }), (p) => {
    assert.equal(typeof p, 'string');
    assert.ok(p.length > 0);
    assert.equal(p.includes('\0'), false);
    assert.equal(p.split('/').includes('..'), false);
    safePaths.push(p);
  }, { runs: 80, seed: 101 });
  assert.ok(safePaths.some((p) => p.includes('/')));

  let sawTraversal = false;
  let sawNull = false;
  forAll(gen.relativePath({ minDepth: 1, maxDepth: 4, allowTraversal: true, allowNull: true }), (p) => {
    if (p.split('/').includes('..')) sawTraversal = true;
    if (p.includes('\0')) sawNull = true;
  }, { runs: 120, seed: 202 });
  assert.equal(sawTraversal, true);
  assert.equal(sawNull, true);
});

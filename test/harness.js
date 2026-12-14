'use strict';
/** Tiny zero-dependency test harness. */
function createHarness(name) {
  let passed = 0;
  const failures = [];
  const check = (label, cond) => {
    if (cond) { passed++; console.log(`  ok — ${label}`); }
    else { failures.push(label); console.error(`  FAIL — ${label}`); }
  };
  const eq = (label, actual, expected) =>
    check(`${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`, actual === expected);
  const approx = (label, actual, expected, tol = 0.011) =>
    check(`${label} (got ${actual}, want ~${expected})`, typeof actual === 'number' && Math.abs(actual - expected) <= tol);
  const throws = async (label, fn, code) => {
    try { await fn(); check(`${label} (nothing thrown)`, false); }
    catch (err) { check(`${label} (threw ${err.code || err.message})`, !code || err.code === code); }
  };
  const done = () => {
    console.log(`${name}: ${passed} passed, ${failures.length} failed`);
    return { passed, failed: failures.length };
  };
  return { check, eq, approx, throws, done };
}

module.exports = { createHarness };

'use strict';
/** Runs the whole suite: node test/run-all.js  (or: npm test) */
const suites = [
  require('./auth.test'),
  require('./trades.test'),
  require('./trade-races.test'),
  require('./detectors.test'),
  require('./grade.test'),
  require('./privy.test'),
  require('./privy-wallet.test'),
  require('./proof-recovery.test'),
  require('./market-chain.test'),
  require('./universe.test'),
  require('./wallet-data.test'),
  require('./safety.test'),
  require('./trade-modal.test'),
  require('./stations.test'),
  require('./backups.test'),
  require('./admin-repair.test'),
  require('./restructure.test'),
  require('./restructure-ui.test'),
  require('./static.test'),
  require('./access-gate.test'),
  require('./access-ratelimit.test'),
  require('./audit53.test'),
  require('./audit54.test'),
  require('./surface.test'),
  require('./orders.test'),
  require('./alerts.test'),
  require('./diligence.test'),
  require('./speedpack.test'),
  require('./baseline-ui.test'),
  require('./lanes.test'),
  require('./price-index.test'),
  require('./preseason-creation.test'),
  require('./newswire.test'),
  require('./sizing.test'),
  require('./taxsummary.test'),
  require('./approvals.test'),
  require('./journal.test'),
  require('./screener.test'),
  require('./portfolio.test'),
  require('./deadmarket-alerts.test'),
  require('./holders.test'),
  require('./pwa.test'),
  require('./cycles.test'),
  require('./divisions.test'),
  require('./leaderboard.test'),
  require('./academy.test'),
  require('./shadow.test'),
  require('./p03-e2e.test'),
];

(async () => {
  let passed = 0;
  let failed = 0;
  for (const suite of suites) {
    const r = await suite.run();
    passed += r.passed;
    failed += r.failed;
  }
  console.log(`\nTOTAL: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})().catch((err) => { console.error(err); process.exit(1); });

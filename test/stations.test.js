'use strict';
/**
 * Two-station structure (ruled 2026-12-13: "work at the table,
 * verdict at the console"). The desk is one system in two stations:
 * the working surface — sign-in, markets, trades, positions, wallet,
 * the live notebook — lives ONLY in the INtUrNvIeW panel on ThE
 * fLOoR, and standing / finalize / grade reveal / re-sit live ONLY
 * in RemBo's Console panel in MoMs BaCemINt. No surface in two
 * places: the finalize action exists nowhere but the console.
 *
 * These checks read the real public/index.html and public/app.js and
 * pin that split, plus the invariant the whole desk relies on: every
 * id in the document exists exactly once.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHarness } = require('./harness');

/** A tabpage's slice: from its own marker to the next tabpage's. */
function sectionOf(html, tab) {
  const start = html.indexOf(`data-tabpage="${tab}"`);
  if (start < 0) return '';
  const next = html.indexOf('data-tabpage="', start + 1);
  return html.slice(start, next < 0 ? html.length : next);
}

async function run() {
  const h = createHarness('stations');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  // every id in the document, exactly once
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  h.eq('document ids are all unique', dupes.length, 0);
  h.check('the document carries its ids', ids.length > 40);

  const floor = sectionOf(html, 'interview');
  const basement = sectionOf(html, 'rembo');
  h.check('the INtUrNvIeW panel exists', floor.length > 0);
  h.check("RemBo's Console panel exists", basement.length > 0);

  const atTable = ['desk', 'auth-box', 'auth-status', 'connect-btn', 'privy-btn', 'logout-btn',
    'privy-box', 'privy-email', 'privy-send', 'privy-code-row', 'privy-code', 'privy-login',
    'account-panel', 'account-summary', 'positions', 'wallet-panel',
    'market-search', 'market-count', 'markets', 'notebook-panel', 'notebook'];
  const atConsole = ['verdict', 'verdict-locked', 'verdict-panel', 'standing',
    'finalize-btn', 'reenroll-btn', 'grade-box'];

  for (const id of atTable) {
    h.check(`#${id} is at the working table`, floor.includes(`id="${id}"`));
    h.check(`#${id} is NOT at the console`, !basement.includes(`id="${id}"`));
  }
  for (const id of atConsole) {
    h.check(`#${id} is at the verdict console`, basement.includes(`id="${id}"`));
    h.check(`#${id} is NOT at the table`, !floor.includes(`id="${id}"`));
  }

  // the finalize action exists nowhere else — grading only at the console
  h.eq('finalize-btn appears exactly once in the document',
    (html.match(/id="finalize-btn"/g) || []).length, 1);
  h.eq('the finalize endpoint is wired exactly once in app.js',
    (appJs.match(/\/api\/internship\/finalize/g) || []).length, 1);

  // Audit52 P1-13: finalize asks before it spends the attempt,
  // and a refused re-sit is surfaced, never swallowed.
  const finalizeHandler = appJs.slice(
    appJs.indexOf("$('finalize-btn').addEventListener"),
    appJs.indexOf("$('reenroll-btn').addEventListener"));
  h.check('the finalize click confirms first (P1-13)',
    finalizeHandler.includes('window.confirm(')
    && finalizeHandler.indexOf('window.confirm(') < finalizeHandler.indexOf('/api/internship/finalize'));
  const reenrollHandler = appJs.slice(appJs.indexOf("$('reenroll-btn').addEventListener"));
  h.check('the re-sit click surfaces its errors (P1-13)',
    /reenroll[\s\S]{0,400} catch \(e\) \{ alert\(e\.message\)/.test(reenrollHandler));

  // the trade ticket stays body-level (position:fixed cannot live in a panel)
  h.check('the trade modal exists', html.includes('id="trade-modal"'));
  h.check('the trade modal sits outside both panels',
    !floor.includes('id="trade-modal"') && !basement.includes('id="trade-modal"'));

  return h.done();
}

module.exports = { run };
if (require.main === module) run();

# INtuRnShIP — the TradINTime paper-league desk

Milestone 1: the server-side foundation and the grade engine. Paper trading
only — no real money, no real trade execution, no buy calls anywhere, ever.
The desk watches how an intern trades, writes it down where the intern can't
edit it, and at the end produces the grade that routes them: **WuRkFoRsE** on
a pass, **TrAdAhOLiCs AnOnNoMuS** and a re-sit on a fail.

Built as a zero-dependency Node service: wallet sign-message proof for
Phantom, email sign-in with an embedded wallet through Privy, a
market-data chain anchored by CoinGecko, and a detector set defined by the
league's own judging spec. A standalone build in its own repository.

---

## For the Long Tail hackathon (Superteam Earn, Consumer track)

**Live app:** https://tradintime-internship.onrender.com — sign in with
Phantom or with email (Privy creates an embedded Solana wallet for you)
and trade the desk. It is running now; nothing below describes a mock-up.

TradINTime is a trading league where promotion is earned with habits, not
luck. The INtuRnShIP is its entry point: a paper-trading internship whose
end grade — five habit inputs × 20 points, pass at 60, no input at zero,
P&L displayed and never scored — routes the player to **WuRkFoRsE** (the
league's working tier) or back to **TrAdAhOLiCs AnOnNoMuS** (the academy)
for a re-sit. Beyond the internship: a 14-rung promotion ladder
(GuARdOoR → FoUnDoOr), 28-day cycles, and founding-cohort placement for
Paper Cycle 1 (opens Jan 4, 2027), to be decided by a placement read — a
read-only review of a wallet's last 30 days of trading, scored on the
five habit inputs.

### Setup

```bash
git clone https://github.com/Loy1DA/tradintime-internship
cd tradintime-internship
cp .env.example .env        # every value is optional — the desk runs keyless
npm start                   # → http://localhost:3100
npm test                    # 1969 checks, all must pass, no live API key needed
```

Zero runtime dependencies; Node ≥ 18. `.env.example` lists every variable
with placeholders only — **no real keys are committed anywhere in this
repo** (all secrets are `sync: false` host-side values in `render.yaml`).
The only variable a full local run wants is `PRIVY_APP_SECRET` (from your
own Privy app) to complete email sign-in's wallet lookup; without it,
email sign-in fails closed and Phantom sign-in works untouched.

### How CoinGecko API is used

- `/coins/markets` carries the top 250 by market cap inside the desk's
  ~2,600-token universe, behind a 10-minute list cache sized to the Demo plan's 10,000
  calls/month budget; 24h change and 7-day sparklines feed the frozen
  trade snapshots (position in the 7-day range, volatility).
- CoinGecko is one lane of the three-lane price chain
  (Jupiter → DexScreener → CoinGecko) — the chain's breadth anchor
  and failover floor. First healthy answer wins; every served row is
  labeled with the lane that priced it. (A fourth lane, Pyth, is
  parked — see the market-data section below.)
- CoinGecko data is attributed wherever it is shown, per the CoinGecko
  attribution guide. The API key stays server-side.

### How Solana is used

- **Sign-in:** Phantom sign-message proof (ed25519 signature over a
  single-use challenge — the signature is the login; no transaction,
  nothing moves), or email via Privy with an embedded Solana wallet
  resolved server-side from the verified access token.
- **On-chain wallet reads:** `GET /api/wallet/overview` serves the
  session-proven address's own SOL balance, token holdings, and recent
  activity, capped at 30 days / 300 signatures. On the live app these
  reads walk a Helius → QuickNode → Alchemy → Solana public RPC
  failover (first healthy answer wins), with Helius DAS holdings when
  Helius serves the read. All four lanes are configured in production.
  Helius is proven live — exercised on 15 Dec 2026 by a real signed-in
  wallet overview. QuickNode and Alchemy remain configured but
  unexercised: they are failover lanes, only called when Helius is
  unhealthy.
  The address comes from the
  proof, never from the request — a session can only read its own wallet.
- **Token risk:** RugCheck reports are resolved per Solana mint and
  attached only through a verified mint (the Jupiter token index plus an
  identity gate) — never by ticker symbol alone. The badge is
  information only; it never blocks a trade. GoPlus is a second,
  independent safety voice on the same terms: its Solana
  token-security signal (mint/freeze authority, metadata mutability,
  holder concentration) rides the same rows under its own label, and
  the two lanes disagreeing about a token is surfaced as information,
  not averaged away.
- **Prices:** Jupiter's Solana token index (the verified list plus the
  category lists — thousands of tokens, no liquidity floor) and price
  APIs and DexScreener DEX pair prices are the chain's Solana-native
  lanes. The tradable
  universe is every Solana token with a live price: the served list
  is its liquid core, and desk search (`/api/markets/search`) reaches
  the full Jupiter index and DexScreener's pairs by name, ticker, or
  mint address. GeckoTerminal (CoinGecko's on-chain API) is the
  history lane beside the chain: it fills the 7-day hourly sparkline
  of mint-resolved rows whose pricing lane carries none, labeled
  `sparklineSource`, so trade snapshots measure volatility on
  long-tail tokens too.

### Built from 1 Dec 2026 onwards

TradINTime the league was designed before the hackathon; everything in
this repo was built inside the 1–15 Dec window:

- The INtuRnShIP desk, server-side state, and the five-input grade
  engine with its live notebook (early Dec)
- Privy embedded-wallet email sign-in beside the Phantom proof (Dec 7)
- The price chain — Jupiter / DexScreener / CoinGecko, with Pyth built
  then parked — with per-row source labels and identity gating against
  same-ticker namesakes (Dec 13)
- The Helius wallet lane: proof-gated on-chain balance, holdings, and
  activity (Dec 13)
- The RugCheck badge lane: per-mint risk bands on the market rows and in
  the trade ticket (Dec 13)
- Pyth parked (it paywalled Hermes behind Pyth Pro and never answered
  in production), the GeckoTerminal history lane for long-tail
  sparklines, and GoPlus as a second safety voice beside RugCheck
  (Dec 14)
- The grade suite's scripted players run through the grade engine —
  the disciplined player scoring 100 and passing, the FOMO player
  scoring 80 and failing on one zero input (Dec 13)
- Deployment to Render and live verification of every lane (Dec 13)
- The Tier 0 baseline (Dec 15): the already-fetched data surfaced
  (real OHLCV candles off the history lane's existing fetch, the
  full report's depth and complete flag list), a real candle chart
  with the intern's own trades marked on it, the plan-execution
  engine, watchlist + poller-based alerts, the launch board's
  lifecycle states, the token due-diligence panel, the speed &
  honesty pack (paper-fill slippage, journal + CSV/JSON export,
  Fear & Greed meter, unrealised PnL), and the env-gated Solana
  Tracker and Birdeye lanes — wired key-ready, absent without keys

### Screenshots

Captures from the live app, per
[`docs/screenshots/shot-list.md`](docs/screenshots/shot-list.md):

![The front door: MeMeMaRt the store itself — entering the app means entering the store](docs/screenshots/01-store-entry.png)
![The working table: the INtUrNvIeW panel on ThE fLOoR, signed in — markets, account, positions, and the live notebook where the intern works](docs/screenshots/02-interview-table.png)
![The trade ticket: plan fields (size, target, stop) filled before entry, with the token's RugCheck risk badge and its top flags shown before Confirm](docs/screenshots/03-trade-ticket.png)
![The verdict at RemBo's Console in MoMs BaCemINt: the finalized grade — total out of 100, the five input bars, the reasons, and the routing line — this real session scored 80 and was routed to TrAdAhOLiCs AnOnNoMuS for a re-sit](docs/screenshots/04-grade-reveal.png)

---

Governing documents:

- `paper-bot-scoping-brief-2026-12-02.md` (adopted 2026-12-03) — web app
  first, server-side state, Privy embedded wallets.
- `trader-judging-spec-DRAFT-2026-12-04.md` (ADOPTED 2026-12-07) — the five
  inputs, the sensors under each, risk-per-trade banding, plan fidelity
  scored under Input 5, the 10+ open minimum.
- `intern-grade-design-note-2026-11-27.md` — the ruled end grade: five
  inputs × 20 = 100, pass at 60, no single input at zero, best-of-first-three
  window, mechanical bars as the objective floor, live notebook, grade at
  the end, fail → TA + re-sit, pass → WuRkFoRsE.

## Run it

```bash
node server.js            # or: npm start   → http://localhost:3100
MARKET_DATA=fixture node server.js          # scriptable in-memory market, no network
```

Open the page and sign in — Phantom (sign the challenge message; it
authorises nothing, read-only proof of wallet ownership) or email via
Privy (see the Privy section) — and trade paper. State is persisted to
`./data/state.json` (override with `INTERNSHIP_DATA_FILE`).

Env: `PORT` (default 3100) · `COINGECKO_API_KEY` / `COINGECKO_API_PLAN`
(optional — keyless public access otherwise) · `MARKET_DATA=fixture` ·
`WALLET_PROVIDERS=phantom` · `INTERNSHIP_DATA_FILE` ·
`PRIVY_APP_ID` (defaults to Eric's real app id; set empty to disable
Privy) · `PRIVY_APP_SECRET` (see the Privy section — Eric sets it, it is
never in code) · `PRICE_PROVIDERS` (the price chain's order/membership;
default `jupiter,dexscreener,coingecko,defillama` — `pyth` stays a valid name
but is parked, out of the default; `defillama` rides last as the
keyless coins.llama.fi price backup) · `JUPITER_API_KEY`
(optional — the Jupiter lane runs keyless without it) ·
`HELIUS_API_KEY` / `QUICKNODE_RPC_URL` / `ALCHEMY_API_KEY` /
`SOLANA_RPC_URL` (all optional — the wallet lane's RPC chain; the
first three are set in production — Helius proven live, QuickNode
and Alchemy configured failover lanes, not yet exercised — and with
none set, wallet reads run on the Solana public RPC alone) ·
`RUGCHECK_API_KEY` (optional — the badge lane runs keyless without it) ·
`GOPLUS_API_KEY` (optional — the GoPlus lane runs keyless on the open
Solana beta endpoint without it; when set, it rides as a Bearer token) ·
`SOLANA_TRACKER_API_KEY` / `BIRDEYE_API_KEY` (optional — the env-gated
diligence/candle lanes of the Tier 0 baseline; the Birdeye key is set
in production as of 2026-12-17, Solana Tracker is pending its signup,
and an unconfigured lane is never called) ·
`SOLSNIFFER_API_KEY` / `CIELO_API_KEY` (optional — env-gated diligence
lanes added 2026-12-17: SolSniffer's Snifscore + audit counts, Cielo's
recent token activity; neither is set in production yet) ·
`TELEGRAM_BOT_TOKEN` (optional — direct Telegram alert delivery, only
when a trader also sets their chat id) · `BINANCE_LANE` (WS2 —
`on` enables the Binance evaluation lane: a health-visible read
of the data-only vision hosts for the SOL/BTC/ETH tape and book,
funding attempted and reported honestly — fapi refuses US
egress with HTTP 451. It feeds no route, no chain, and no page;
default off, pending Eric's commercial-display terms call).

### The dry-run clock (SEASON_CYCLE_DAYS)

Canon is a 28-day cycle, and Cycle 1 opens Jan 4, 2027, 00:00
America/New_York. `SEASON_CYCLE_DAYS` exists for exactly one
job: rehearsing a full season — cycle boundaries, finalize,
the Academy lock — inside the Dec 21–27 dry-run week. Set it
to a small number of days (e.g. `1`) and the season gate runs
on that compressed clock. Two isolation rules make the
rehearsal safe (Audit54):

- **Its own state file.** A compressed clock never reads or
  writes production state. The app resolves its state file to
  `INTERNSHIP_DRY_RUN_DATA_FILE` when that is set, otherwise to
  `INTERNSHIP_DATA_FILE` with `.dryrun.json` appended. An
  explicit data-file argument (tests, tooling) still wins.
  Canon clocks — the variable unset, set to `28`, or set to
  anything unparseable — resolve to `INTERNSHIP_DATA_FILE`
  exactly as before.
- **Its own attempts.** Ledger attempts are stamped with the
  run key of the clock that wrote them (`opensAt:cycleDays`),
  and an Academy lock counts only attempts stamped with the
  asking clock's own key. Dry-run fails cannot lock a player
  out of Cycle 1. (Entries written before Audit54 carry no
  stamp; they count for the canon clock only.)

**After the dry run, reset in this order:**

1. Delete `SEASON_CYCLE_DAYS` from the service's environment
   (Render dashboard → Environment) — or set it back to `28`.
2. Redeploy / restart the service. The canon clock resumes
   and the app opens the production state file again,
   untouched by anything the dry run wrote.
3. The dry-run state file (`*.dryrun.json`, or whatever
   `INTERNSHIP_DRY_RUN_DATA_FILE` named) is now inert —
   delete it at leisure; nothing reads it under a canon clock.

Market data is a provider chain (Workstream B, step 1): Jupiter →
DexScreener → CoinGecko, first healthy answer wins, and every
row the desk serves is labeled with the lane that priced it
(`source`). DefiLlama rides last (WS2, 2026-12-17): keyless —
coins.llama.fi prices a mint only when no earlier lane could
(a low-confidence quote is not served), and the same lane
serves the market-conditions board at `/api/markets/conditions`
(total + Solana TVL, stablecoin supply, DEX volume; hourly
cache, stale labeled stale). Phoenix rides beside the chain,
not in it (WS2): the keyless SOL-PERP read — orderbook, mark,
funding — at `/api/markets/perp`, a venue snapshot labeled as
Phoenix's, cached a gentle 60 s (its rate limits are
unpublished). The publisher wire (WS2) polls CoinDesk,
Cointelegraph, Decrypt, and The Block every ten minutes and
serves headlines + links only at `/api/news/wire` — the parser
never extracts a description or body, and every item carries
its publisher's name. Pyth is parked (2026-12-14): Pyth paywalled its Hermes
API behind Pyth Pro on 2026-08-26 — restoring it is $500/month for
three majors the chain already prices elsewhere — and the lane
never once succeeded in production, so it is out of the default
chain and out of `/api/health`; the code stays, and naming `pyth`
in `PRICE_PROVIDERS` is the deliberate opt-in that revives it.
Beside the chain, the GeckoTerminal lane fills 7-day hourly
history (labeled `sparklineSource`) for mint-resolved rows that
have none. CoinGecko serves the top 250 by market cap behind a
10-minute list cache (sized to the Demo key's 10,000 calls/month);
Jupiter adds its whole Solana token index — the verified tag list
merged with the category lists, thousands of tokens. There is no
liquidity floor on the tradable universe (Eric's ruling, 2026-12-14:
all coins are tradable); `JUPITER_MIN_LIQUIDITY_USD` survives as the
thin-liquidity advisory threshold — rows under it are flagged and
the trade ticket warns, but nothing is excluded and nothing is
blocked. A lane may only price a coin it can prove
is the same asset — symbol matches are gated by name and market-cap
band, so a same-ticker namesake never prices the real coin.
`/api/health` reports each lane's status under `sources`.

Wallet data is a read lane beside the sign-in providers (Workstream
B, step 2): `GET /api/wallet/overview` serves the session-proven
address's own SOL balance, token holdings, and recent transactions —
the address comes from the proof, never from the request, so a
session can only ever read its own wallet. Reads walk an RPC
failover chain (Helius → QuickNode → Alchemy → Solana public RPC,
first healthy answer wins); holdings come from Helius DAS when it is
configured and degrade to plain token-account reads when it is not.
History is capped at 30 days / 300 signatures, whichever comes first,
and every section of the response names
the lane that served it (`sources`). The desk's account panel shows
the same read in a compact wallet panel.

Token-risk badges ride the markets payload (Workstream B, step 3):
`lib/safety/rugcheck.js` looks up RugCheck's per-mint report and
attaches a band (Good / Caution / Danger, on RugCheck's own
`score_normalised`) plus the top risk flags to the rows it can prove
a Solana mint for — the row is a Jupiter-index token, or exactly one
indexed token passes the identity gate for it. Unknown or ambiguous
mint → no badge, never a badge by ticker symbol alone. The trade
ticket shows the badge before confirm; the badge is information,
never a gate, and a RugCheck outage simply removes badges (reports
are cached for six hours; a stale badge is served marked stale,
never as fresh). `RUGCHECK_API_KEY` is optional — the public
endpoint works keyless. The ticket also carries RugCheck's
insider-network facts from the FULL report — how many linked-wallet
networks (trade and transfer) were detected on a token, and how
many wallets they link — fetched only when a ticket opens for that
token, on the same six-hour cache, advisory like everything else
on the ticket. (The report's per-network holding figure is NOT a
share of supply — an outside audit proved it can exceed the whole
supply — so no still-held percentage is computed or shown; counts
only.)

## The Tier 0 baseline (2026-12-15)

The desk's working tools, all built on lanes the app already ran:

- **A real chart.** The token view renders candles (the vendored
  Lightweight Charts 4.2.3 — a static file, still zero npm
  dependencies) from the history lane's per-pool OHLCV — the fetch
  the desk already made for sparklines — with the intern's own
  opens and closes marked on it from the ledger. Candles derived
  rather than read are labeled derived.
- **The plan executes.** Take-profit and stop-loss closes fire when
  the current price crosses the frozen plan, stamped with their
  trigger; trailing stops ride the position's observed peak less
  the plan's give-back; limit orders rest until the price reaches
  them; DCA schedules buy on their interval. Every engine fill goes
  through the desk's own serialized trade paths — same snapshot,
  same detectors, same append-only ledger. Order and schedule
  creation is season-gated like any open; plan exits are closes,
  and closes are never gated, so an operator's exits execute
  pre-season while a regular user's orders simply keep resting.
- **Watchlist + alerts.** A star list on the account, and a
  poller-based alert engine sampling the prices the market provider
  already serves: price-move and price-cross rules, plus
  wallet-activity on the trader's own proven wallet (a signature
  cursor read through the wallet lane). Delivery is in-app always;
  a webhook fires only when the trader sets a URL (the payload
  carries a `telegram: { text }` field a bot relay can forward);
  direct Telegram only when the server carries TELEGRAM_BOT_TOKEN
  and the trader sets a chat id. Each feed item records how it was
  delivered (`deliveredVia`). No Helius webhooks: wallet events are
  polled, and the code says so.
- **The launch board's lifecycle.** New-launch rows carry a
  lifecycle state read off the pair itself — new / almost-bonded /
  graduated — each with its basis stated on the row, and the board
  filters on it; pairless rows stay view-only.
- **The due-diligence panel.** One composed read per token:
  GoPlus holder concentration and its full flag list, RugCheck's
  LP lock and full risk list, the insider-network facts, and dev
  history — the mint authority and the other tokens it created,
  read through the wallet lane's DAS (or the renounced fact
  instead). Every section degrades to null on its own; nothing is
  guessed, and the panel names each number's source. Solana
  Tracker's labelled classes join the panel when its key is
  configured.
- **The speed & honesty pack.** Paper fills carry a
  liquidity-based slippage haircut, recorded on the trade as
  `slippagePct` and shown in the journal; the player's ledger is
  downloadable as CSV or JSON, built from the same records the
  journal shows; the keyless Fear & Greed index rides the desk
  labeled with its own classification (a stale read is marked as
  the last good read); open positions show unrealised PnL;
  preset-size buys and hotkeys round out the ticket.
- **Four env-gated lanes, key-ready.** `SOLANA_TRACKER_API_KEY`
  arms the Solana Tracker lane (labelled wallet classes for the
  diligence panel); `BIRDEYE_API_KEY` arms the Birdeye candle lane
  (OHLCV when GeckoTerminal has none) and is set in production;
  `SOLSNIFFER_API_KEY` arms the SolSniffer lane (Snifscore + audit
  counts, diligence reads only — 100 free calls a month) and
  `CIELO_API_KEY` arms the Cielo lane (recent token activity off
  the free plan's feed). Solana Tracker, SolSniffer and Cielo are
  not configured in production yet; unconfigured, a lane is never
  called and its absence stays absence — health names each lane's
  state.

## Tests

```bash
npm test                  # 1969 checks, all must pass, NO live API key needed
```

Thirty-three suites (plain Node, zero dependencies, every check
named): `auth` (challenge/verify/session, every failure code, replay and
expiry, the unconfigured-Privy stub), `trades` (execution and cash math, frozen
snapshots, append-only records, persistence, the HTTP wiring end to end),
`trade-races` (two money-moving requests in flight together: a doubled
sell-all settles exactly once and the duplicate is refused with a human
reason, concurrent partial + full sales settle only what is held, a
post-sale retry is refused, concurrent oversize opens cannot overdraw,
and distinct concurrent sales all land — the regression for the live
double-sell of 2026-12-15, where a $7,500 position was credited twice
before the desk serialized money moves per account),
`detectors` (every detector family firing and staying silent, graded
severity, the risk bands, plan fidelity), `grade` (scripted players: the
disciplined intern passes; the reckless intern fails by total; the FOMO
intern fails on a single zero input with the total above the line; 9 opens
fails by minimum sample and the re-sit passes; perfect habits with an unmet
mechanical bar still fail; a bad first window is rescued by the best-of
rule; ten honored stop-losses grade 100 — outcomes are never scored), and
`privy` (JWKS token verification against a mocked Privy: valid, wrong-app,
expired, wrong-key, unknown-key; wallet resolution picking the embedded
Solana wallet out of the linked accounts; missing secret fails closed;
and the full HTTP path — Privy sign-in → intern account → paper trade),
`privy-wallet` (the email flow's embedded-wallet ensure step against
stub Privy clients: a returning user creates nothing, a first-timer
creates exactly one Solana wallet, an embedded Ethereum account is
handed to the creation call, and a failed creation surfaces as a
human sign-in message),
`proof-recovery` (a server restart wipes the in-memory proofs
mid-page: the desk re-proves once from the live Privy session and
the trade lands exactly once; a re-proof that resolves a different
wallet is never traded on; a Phantom session is not silently
renewed; and proof failures carry human reasons, never the raw
code),
and `market-chain` (the provider chain against mocked lanes: walk
order, failover on error and on timeout, provenance labels, the
thin-liquidity advisory flag, identity gating against same-ticker
namesakes, cache
and stale behavior, per-lane health), `universe` (the all-coins
universe: lane search surfaces, chain search past the served list,
mint-direct pricing and lookup, the HTTP search route, and a
long-tail paper trade reconciling to the cent), and `wallet-data` (the wallet
lane against mocked RPC endpoints: failover order across the RPC
lanes, DAS holdings parsing and the token-account degradation, the
30-day / 300-signature lookback cap at both boundaries, per-lane
health honesty for configured and unconfigured lanes, and the proof
gate on `/api/wallet/overview` — no session gets nothing, and a
session can only ever read its own proven address), and `safety`
(the RugCheck lane against mocked reports: the band mapping on
`score_normalised`, mint resolution hit/miss/ambiguous — the
namesake regression, where a fake "Bitcoin" is never even asked
about — the six-hour cache and its stale marking, the 404 absence,
the per-pass lookup cap, and the outage proof over HTTP: badges
absent, the trade still executes), `trade-modal` (the trade-ticket
reset: the ticket clears size/target/stop on every open, so a second
buy never inherits the previous ticket's plan), `stations` (the
two-station structure: the working surface — sign-in, markets,
trades, positions, wallet, notebook — lives only in the INtUrNvIeW
panel, and standing, finalize, grade reveal and re-sit live only in
RemBo's Console — no surface in two places), `backups` (state
snapshots: atomic copies of valid state only, bounded rotation per
kind, the hourly/daily scheduler, a corrupt file still refusing to
boot, and the token-gated state-export route), `admin-repair` (the
operator repair route: absent without BACKUP_TOKEN and gated with it,
repairs exactly the duplicate-close signature onto the caller's
expected cash figure, refuses everything else without touching state,
snapshots before it mutates, and can never run twice — the route that
voided the one phantom record the pre-fix double-sell race left in
Eric's live attempt), `restructure` (the 2026-12-15 restructure: the
approved big-sign copy with the name lore removed, the Apply panel's
three-beat orientation and its one button to the table, the desk's
single home, the pre-season gate — a regular user refused with a
human sentence, an operator exempt, a close never gated, the gate
lifting at the Cycle 1 instant — the pre-buy flags firing in
preview and writing nothing, the sell fractions 25/33/75/100
reconciling to the cent, the close's reads running concurrently,
the DexScreener launch wire priced and view-only, search reaching
the launches, the What's Cooking feed and its freshness labels,
and the Wallet Mirror read — real activity stats, ticket-model
placement, and the grade honestly unavailable rather than faked),
`restructure-ui` (the desk's client behaviors in a vm: a placed buy
closes the ticket, the backdrop dismisses it, the token detail's
back button, closed positions rendering from the ledger, pre-buy
flags on the ticket, and the What's Cooking / New launches toggles),
`static` (static
file serving: the store's .webp plates go out as image/webp, checked
against the content-type the real server actually sends), and
`access-gate` (the site access gate: unset, it does not exist and
every route behaves as before; set, pages and static files answer
with the closed-store page, API routes refuse with a human error,
health and the token-gated operator routes stay exempt under their
own checks, a wrong code is refused with a human sentence, and the
right code sets the 30-day cookie the real site then serves),
`surface` (the surfacing pass: the history lane's OHLCV read as real
candles with derived candles labeled derived, the full-report read
carrying depth and the complete flag list, launch rows carrying
their lifecycle with its basis stated, pairless rows staying
view-only), `orders` (the plan-execution engine: take-profit /
stop-loss closes stamped with their trigger, trailing stops off
the observed peak, limit fills at or under the limit, DCA runs on
schedule; creation refused pre-season for regular users while plan
exits still execute; every engine fill a ledger trade through the
desk's serialized paths), `alerts` (the poller-based alert engine:
price-move and price-cross rules firing off the sample series,
wallet-activity off the proven wallet's signature cursor, and
deliveredVia honesty — in-app always, webhook only when set,
telegram only when token and chat id both exist), `diligence`
(the composed token read: GoPlus concentration and full flags,
RugCheck LP lock and full risk list, insider facts, dev history
through DAS, each section degrading to null rather than a guess,
mint resolution through the verified index only), `speedpack`
(paper-fill slippage by liquidity recorded on the trade, the
journal and its CSV/JSON export carrying the same records, the
Fear & Greed lane's caching and stale honesty), `baseline-ui`
(the baseline's desk behaviors in a vm: the chart and its markers
from the ledger, the watchlist and alert surfaces, the launch
board's lifecycle labels), `lanes` (the env-gated Solana
Tracker, Birdeye, SolSniffer and Cielo lanes: no key → not
configured and never called, a field the payload does not carry
stays null and is never derived, Birdeye candles answering when
GeckoTerminal has none, health naming each lane's state), and `preseason-creation`
(the creation half of the pre-season gate: a fresh sign-in —
Phantom or Privy — opens no account pre-season, the email flow's
precheck stops the wallet-creation call before it is made, the
proof stands and the Wallet Mirror still runs without an account,
existing accounts and operators walk straight in, and creation
resumes for everyone at the Cycle 1 instant), and `audit54`
(the fourth hostile re-audit's fix batch: a position still open
at finalize is judged at its mark, so holding a −95% loser fails
exactly like closing it — Grok's eleven-winners repro pinned
number for number; attempts are namespaced by the clock that
wrote them and a dry-run clock runs on its own state file, so
the December dry run cannot Academy-lock anyone on Jan 4; the
client identity prefers CF-Connecting-IP and the access door
answers global pressure with escalating delay on wrong codes
while a correct code is never refused; a coin that vanishes
from every lane is declared dead only on sustained absence and
a lone zero tick settles nothing; the SSRF classifier is
completed against the full IANA special-use registries; and
the housekeeping set — terminal automation history capped,
negative trailing stops refused rather than flipped,
non-string inputs refused as client errors, and the re-sit
wipe leaving its record).

## Architecture

```
server.js                  HTTP: static desk + /api (proof-gated below /api/auth)
lib/
  wallet/proof.js          ed25519 sign-message proof: challenge (5 min,
                           single-use nonce) → session token (24 h)
  wallet/providers.js      the wallet-provider interface. phantom =
                           sign-message proof. privy = email sign-in:
                           enabled whenever a Privy app id is configured
  wallet/privy.js          Privy verification, zero dependencies: the
                           access token (ES256 JWT) is verified against
                           Privy's JWKS with Node crypto; the embedded
                           Solana wallet is resolved from Privy's API
                           (the one call that needs PRIVY_APP_SECRET)
  wallet/helius.js         the wallet data lane: balance, holdings
                           (Helius DAS, degrading to token accounts),
                           and capped transaction history for the
                           proven address — read-only, always
  wallet/mirror.js         the Wallet Mirror: the placement read —
                           real signature-level activity stats and
                           ticket-model placement; the habit grade
                           is reported unavailable, never faked
  season.js                the pre-season gate: trading, fresh
                           attempts, and account/wallet creation
                           refuse with a human sentence until Paper
                           Cycle 1 opens (Jan 4, 2027, 00:00
                           America/New_York); the creation refusal is
                           wired into the store's one create branch,
                           so no route can mint an account early;
                           PRESEASON_OPERATORS exempts Eric's test
                           accounts by address
  access.js                the site access gate: with SITE_ACCESS_CODE
                           set, the whole site runs behind the code
                           pre-launch (closed-store page, one 30-day
                           cookie; health and the operator routes stay
                           exempt); unset, the gate does not exist
  wallet/rpc.js            the RPC failover client behind it: Helius
                           → QuickNode → Alchemy → Solana public RPC,
                           per-lane health, every lane env-gated
  store.js                 server-side state. Accounts, cash, positions —
                           and the append-only trade log. No player-facing
                           function edits or deletes a trade record; the
                           single exception is the token-gated operator
                           repair route in server.js. JSON file, atomic
                           write-through
  marketdata.js            the provider layer: the price chain
                           (Jupiter → DexScreener → CoinGecko →
                           DefiLlama as the mint-price backup,
                           first healthy answer wins, per-row source
                           labels, BTC benchmark on every payload, stub
                           on total failure), the CoinGecko provider
                           (top-250, hard cache), and a scriptable
                           fixture provider for tests/dev
  market/                  one file per lane: jupiter.js (Tokens v2
                           universe + full-index search, Price v3),
                           dexscreener.js (DEX pair prices
                           + pair search), geckoterminal.js (the
                           history lane: per-pool hourly OHLCV filling
                           long-tail sparklines and the token chart's
                           candles, labeled
                           sparklineSource), solanatracker.js
                           (labelled wallet classes for the diligence
                           panel — env-gated, off without its key),
                           birdeye.js (OHLCV when GeckoTerminal has
                           none — env-gated, off without its key),
                           pyth.js (Hermes oracle
                           prices for the majors — PARKED, out of the
                           default chain since the Pyth Pro paywall),
                           lane.js (timeout fetch + per-lane health)
  safety/rugcheck.js       the RugCheck badge lane: by-mint risk
                           reports behind a six-hour cache, attached
                           only through a verified mint (the Jupiter
                           index + the identity gate); information
                           only — it can remove a badge, never a trade
  safety/goplus.js         the GoPlus lane: a second, independent
                           safety voice — mint/freeze authority,
                           metadata mutability, holder concentration
                           per verified mint, on the same cache and
                           budget discipline; information only, and
                           its disagreement with RugCheck is surfaced,
                           never averaged away
  orders.js                the plan-execution engine: take-profit /
                           stop-loss and trailing-stop closes, limit
                           orders, DCA schedules — fills through the
                           desk's own serialized trade paths,
                           season-gated creation, exits never gated
  alerts.js                the watchlist and the poller-based alert
                           engine (price-move, price-cross,
                           wallet-activity on the proven wallet);
                           in-app delivery always, webhook/Telegram
                           only where actually configured
  diligence.js             the token due-diligence read: GoPlus
                           concentration + full flags, RugCheck LP
                           lock + full risk list + insider facts, dev
                           history via DAS, Solana Tracker classes,
                           SolSniffer score and Cielo activity when
                           keyed — sections degrade to null,
                           never guesses
  feargreed.js             the keyless Fear & Greed lane (cached;
                           a stale read is served marked as the last
                           good read)
  snapshot.js              the frozen context captured at execution: price,
                           position in the 7-day range, volatility from the
                           HOURLY points in the 7-day sparkline (average
                           hourly swing, biggest hourly drop), BTC's 24h
                           move, trending rank, account size, plan as entered
  desk.js                  paper execution: price → snapshot → detectors →
                           money → record. Also observes plan events on open
                           positions (stop-breached / target-reached) whenever
                           a token is priced, which is what makes "held past
                           your stop" and "gave the target back" knowable
  internship.js            the flow: live notebook, finalize (the grade +
                           routing), re-sit
  engine/detectors.js      the per-trade sensors, each firing with evidence
  engine/patterns.js       aggregate patterns (disposition, tilt, martingale,
                           pace), each pointed at the grade inputs
  engine/scoring.js        windows and input scores
  engine/grade.js          the end grade: bars gate + habit gate + routing
public/                    the desk page (thin: all real state is server-side)
test/                      the suite above
```

### The judging, in one paragraph

Grade the decision at the moment it was made, never the outcome. Five inputs
× 20 points — (1) sizing vs. plan, (2) FOMO entries, (3) panic exits,
(4) revenge trading, (5) profit-taking — each fed by detectors that fire
with their evidence numbers attached. Risk per trade = size × stop distance
as a share of the account, banded ≤1% disciplined / 1–2% stretched / >2%
reckless (adopted 2026-12-07). Severity is graded, not cliff-edged, where
the spec calls for it (a revenge rebuy at 9 minutes counts more than at 11,
more than at 25). Plan fidelity is scored under Input 5. P&L is displayed
in full and scored **never** — it appears only inside the mechanical bars,
which are a pass *gate* (the objective floor), not a score.

### Design decisions the documents didn't settle (Dev's calls, flagged)

1. **"Best-of-first-three window"** is implemented as consecutive,
   non-overlapping windows of 10 opens (the ruled minimum sample) over the
   attempt; a window owns its opens plus the closes inside its span; the
   grade reads the best of the first three complete windows.
2. **Detector point values** are a v1 calibration (each input starts at 20
   and loses its findings' points, floored at 0; patterns deduct once per
   window). The spec names calibration as a standing job; the
   scripted-player suite is where these numbers are tuned.
3. **A stop first observed crossed at the exit price itself** is the
   trader honoring the stop, not blowing through it; blown-through counts
   only breaches observed at an earlier pricing. A gap far past the stop
   is caught by plan fidelity's "through stop" verdict instead.
4. **Round-tripping** deducts under both Input 5 (the win wasn't banked)
   and Input 3 (exit discipline), mirroring the spec's own dual-feeding
   of averaging down into Inputs 1 and 4.
5. **Persistence is a JSON document**, not a database — right-sized for
   milestone 1; the store module is the only thing that would change.

## Privy — wired (2026-12-07)

The adopted scoping chose **Privy** for embedded wallets (email sign-in,
invisible Solana wallet) because the internship can't require a Phantom
install before trade one. Eric created the app — **"TradINTime
INtuRnShIP"**, app id `cmxdokc0100980gld9ueyt2jd` — on 2026-12-07, with
email login and external wallets on. The provider is fully wired behind
the same interface as Phantom; sessions, accounts, and grading only ever
see a proven Solana address, whichever door the intern came through.

How it works:

- The app id is a **public** identifier. It is baked into `server.js`
  as the default (`PRIVY_APP_ID` env overrides it; set `PRIVY_APP_ID=`
  empty to disable Privy entirely). Privy is enabled whenever an app id
  is configured, and `/api/health` exposes it as `privyAppId` so the
  desk page can run Privy's client flow. The desk loads Privy's
  vanilla-JS core SDK (`@privy-io/js-sdk-core`) on demand from a CDN —
  a browser-side runtime load, not a build or server dependency.
- The browser runs the email code flow and posts the **access token**
  to `/api/auth/verify`. The server verifies it in `lib/wallet/privy.js`
  with **zero added dependencies**: ES256 JWT signature checked against
  Privy's JWKS (`auth.privy.io/api/v1/apps/<app-id>/jwks.json`, cached
  10 min) via Node's crypto, plus `iss`, `aud` (= the app id) and `exp`.
  JWKS keys are public — **no secret is involved in token verification**.
- The token names the user (DID), not the wallet, and the browser is
  never trusted to name its own address — so the embedded Solana wallet
  is resolved server-side from Privy's REST API
  (`GET https://api.privy.io/v1/users/<did>` → `linked_accounts`,
  embedded Solana wallet preferred). That one call needs the app
  secret as Basic auth (plus the `privy-app-id` header); if Privy
  answers non-OK, the error Eric sees names Privy's HTTP status.

**What Eric still must do — at deploy time only:** set
`PRIVY_APP_SECRET` in the server environment (the host's env settings,
or the `./.env` file the server already loads). The secret is never in
code, never in chat, never logged. **Without it, Privy sign-in fails
closed** with `PROVIDER_NOT_CONFIGURED` at the wallet-lookup step,
while Phantom sign-in keeps working untouched. Nothing else is owed:
no dashboard changes are needed for the server side.

Running the Privy path locally:

```bash
PRIVY_APP_SECRET=<the secret, from the Privy dashboard> node server.js
# → providers: phantom, privy — "Sign in with email" appears on the desk
```

Without the secret the desk still boots with both providers listed;
only the final step of an email sign-in refuses. The full flow is
covered by mocked tests (`test/privy.test.js`) — no live Privy calls in
the suite. The browser-side flow was click-tested live on 15 Dec 2026,
end to end: the email code was accepted, the embedded Solana wallet
was created on first login, and Eric signed in at the desk — the same
live pass that first exercised the Helius wallet lane.

Session proofs live in server memory, so a restart (every deploy is
one) ends them — later that same morning, a paperwork deploy did
exactly that between Eric's sign-in and his first trade, and the
trade died with a raw NOT_PROVEN. The desk now recovers in-page: a
proof-gated call that meets a dead proof re-verifies once from the
live Privy session (the server re-checks the Privy token and
re-resolves the wallet before minting the fresh proof, and the
retry proceeds only when that proof names the address the session
already held), and any proof failure that still surfaces reads as
a human sentence, never the raw code. Covered by
`test/proof-recovery.test.js` and the restart case in
`test/privy.test.js`.

## What remains for later milestones

- **Detector calibration against the grade suite's scripted-player
  results** — the scripted players' planted-habit outcomes are the
  calibration input for the point values in decision 2. The grade
  engine and routing they exercise are built and tested here.
- **The 14-day volatility fetch decision** — deferred to the dry run by
  the adopted spec (only if quiet-week distortion shows up).
- **League furniture** — the 28-day cycle clock (00:00 America/New_York,
  Cycle 1 opens Mon Jan 4, 2027), leaderboards, the four divisions.
- **The store layer** — stores, hiring from the WuRkFoRsE, StOoRcLoSeD.
- **RemBo market-maker v1** (Verdict Batch #5) — depth-based fills;
  the desk's paper fills already carry a liquidity-based slippage
  haircut (Tier 0 baseline), but fills do not yet walk a book.
- **The Mirror's swap-level grade** — the placement read reports real
  signature-level activity and places every wallet that takes it, but
  the habit grade (and the division sort, and the 10+ opens floor)
  needs parsed swap history, which the wallet lane does not read yet.
  Until it does, the Mirror says so on its face rather than dressing
  signature counts up as a grade.
- **A real database** behind `lib/store.js`, if the league outgrows a
  JSON document.

# Xanpad — a REAL GRC20 memecoin launchpad on Gno.land

**Status: LIVE on Onyx (v2 registry) — 6 tokens launched (XAN, K, KOMODO,
CENDRA, KNJ, BEAR), website live with 50 features + Explorer, demo video on
YouTube, DoraHacks BUIDL submitted.**
The v2 registry (`xanpad_registry_v2`, creation fee **15 GNOT**) is deployed
and enabled; all six tokens are live on it with real GRC20 tokens and pools.
Per the organizers' 11 Dec 2026 rules update, mainnet deployment
(`gnoland-1`) is required for judging — the deployer is mainnet-ready and
deployment will run as soon as the organizers' GNOT batch arrives.
The v1 registry (`xanpad_registry`, 0.01 GNOT fee) and its XAN/K realms are
**abandoned** — still on-chain (deployed realms cannot be deleted), but no
longer used by the website. See [Live deployment](#live-deployment).

Xanpad is the v3 rebuild of the Erase Launchpad line. v1/v2 kept tokens
in an internal ledger, so launched tokens could not be added to Adena.
v3 launches **real GRC20 tokens**: every launched token is its own
deployed token realm plus its own bonding-curve pool realm, so it has a
real `Name` / `Symbol` / `Decimals` / `TotalSupply` / `BalanceOf`, real
`Transfer` / `Approve` / `TransferFrom`, and can be added to Adena via
its realm path.

## Why three realms (and an off-chain deployer)

A Gno realm **cannot deploy another realm**. So a launch is a two-step
flow, and the design is honest about it:

1. The creator files an on-chain launch request — `RequestLaunch(name,
   symbol, description, imageURL)` on the registry, costing exactly
   15 GNOT. The request is public and refundable (`CancelRequest`)
   until it is fulfilled. (The v2 fee is 15 GNOT, not the v1 0.01 GNOT.)
2. The deployer (keeper) runs `deploy/deploy-xanpad.py launch SYMBOL`
   off-chain: it renders the token + pool realms from the request,
   deploys both, then calls `RegisterToken`. The pool self-registers as
   the trade pusher for its symbol at its own init (`RegisterPool`);
   the keeper can override a squatted pool registration with `SetPool`.

The website's launch form explains this plainly — it does **not** fake
a one-click on-chain launch.

## Realms

All under `realm/`, all paths under the deployer
`g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r`:

| Realm | Path | Role |
|---|---|---|
| `xanpad_registry_v2` | `gno.land/r/…/xanpad_registry_v2` | Launch requests, token registry, live stats, trade feed |
| `xanpad_token` (template) | `gno.land/r/…/xanpad_token` | GRC20 token template; rendered per launch as `xanpad_token_v2_<sym>` |
| `xanpad_pool_v2` (template) | `gno.land/r/…/xanpad_pool_v2` | Bonding-curve pool template; rendered per launch as `xanpad_pool_v2_<sym>` |

### Registry — `xanpad_registry_v2`

- `RequestLaunch(cur, name, symbol, description, imageURL) string` —
  15 GNOT creation fee, refundable via `CancelRequest(cur, symbol)`.
  `GetRequest(symbol)` returns 7 pipe fields
  (`symbol|name|description|creator|height|status|imageURL`);
  `ListRequests()` lists pending requests, newest first.
- `RegisterPool(cur, symbol)` — code caller only, first-come (the pool
  calls it at its own init). `SetPool(cur, symbol, poolPath)` —
  keeper-only override.
- `RegisterToken(cur, symbol, tokenPath, poolPath) string` —
  keeper-only; verifies the pool path matches the self-registered pool;
  counts the 15 GNOT creation fee as platform fees only at this
  point (a cancelled request is refunded in full).
- `RecordTrade(cur, symbol, side, trader, gnotAmount, tokenAmount,
  priceMicro, creatorFee, platformFee, poolGnot, tokenReserve)` —
  caller must be the registered pool; creates the token's stats entry
  lazily on the first push.
- `SetImage` / `ClearImage` — creator-only; imageURL validation is
  https, ≤500 chars, image extension or Vercel Blob URL (same rules
  as the v2 launchpad).
- `ClaimPlatformFees(cur) int64` — keeper-only.
- Getters: `Keeper()`, `PlatformFees()`, `TokenCount()`,
  `RequestCount()`, `PoolAddress(symbol)`, `CreatorOf(symbol)`,
  `Stats() (tokens, trades, volumeGnot, fees)`, `GetToken(symbol)`
  (17 pipe fields: `symbol|name|description|creator|createdHeight|
  poolGnot|tokenReserve|priceMicro|marketCapUgnot|trades|volumeGnot|
  traders|creatorFees|priceHistoryCSV|imageURL|tokenPath|poolPath`),
  `ListTokens()` (newest first), `RecentTrades()` (7 pipe fields:
  `trader|symbol|side|gnotAmount|tokenAmount|priceMicro|height`,
  newest first, last 100), `Render`.
- Constants: creationFee 15000000, feeBps 100, maxHistory 50,
  maxTrades 100, maxImageURLLen 500, totalSupply 1e9 whole,
  initialPrice 30000. Market cap = `priceMicro * 1000` ugnot.
- `traders` counts unique trading addresses. Holders need an indexer —
  the token is a real GRC20, so Adena or any GRC20 indexer can show
  balances.

### Token template — `xanpad_token`

Modelled on Tavern Finance's `ale_token` (CallerTeller pattern — no
function takes an explicit origin address, so nobody can spend someone
else's tokens).

- `grc20.NewToken` on `gno.land/p/nt/grc20/v0`, 6 decimals, fixed
  supply 1e9 whole = 1e15 base units, all minted at init to the pool
  realm. No faucet, no further minting.
- **`grc20reg.Register(cross(cur), Token, "")` in init is load-bearing:**
  the pool resolves the token via `grc20reg.MustGet(TokenKey)`, and
  without the registration every Buy/Sell panics. (Found by the local
  e2e on 2026-12-08; covered by the `TestRegisteredInGRC20Reg` unit
  test so it can never regress silently again.)
- `Name/Symbol/Decimals/TotalSupply/TotalMinted/BalanceOf/Allowance/
  Owner/PoolAddress/Transfer/Approve/TransferFrom/Render`.
- The deployer substitutes three exact lines per launch: the `NewToken`
  name/symbol, the `TokenKey` const, the `poolPath` const, plus the
  `gnomod.toml` module and the `package` clause
  (`xanpad_token` → `xanpad_token_v2_<sym>` — the package name must match
  the realm path's last element or `gno lint` fails).

### Pool template — `xanpad_pool_v2`

- Curve: virtual reserves 30 GNOT + 1,000,000,000 whole tokens,
  constant-product, identical math to the v2 launchpad. 1% trade fee,
  split 50/50 creator/platform. `Buy` / `Sell` with `minOut`
  slippage guard; `QuoteBuy` / `QuoteSell`; price history (cap 50);
  creator-fee claim; platform fee forwarded to the registry on every
  trade via banker SendCoins.
- Curve accounting is in **whole tokens**; the GRC20 boundary converts
  whole ↔ base units (×1,000,000). Sells must be whole-token amounts
  (base units divisible by 1e6). `QuoteSell` / `Sell` take **base
  units**; `Buy` returns whole tokens.
- `Buy(cur, minOut) int64` (whole tokens out),
  `Sell(cur, amountInBase, minOut) int64` (net ugnot out),
  `ClaimCreatorFees(cur) int64` (caller must equal `creatorAddr`,
  substituted by the deployer from the launch request),
  `QuoteBuy(amountIn) (tokensOut, fee)`,
  `QuoteSell(amountInBase) (grossOut, fee, netOut)`,
  `PoolInfo() (priceMicro, marketCap, poolGnot, tokenReserve, trades,
  volumeGnot, creatorFees)`, `TokenBalance(cur)`, `Price()`,
  `MarketCap()`, `Keeper()`, `Creator()`, `Symbol()`, `TokenKey()`,
  `PoolGnot()`, `TokenReserve()`, `CreatorFees()`, `Trades()`,
  `VolumeGnot()`, `Render`.
- `MarketCap()` is defined as `Price() * 1000` so pool and registry
  agree exactly by one definition (a v2-style direct computation
  differed by rounding dust).
- The pool trades the real GRC20 via TransferFrom (same pattern
  TavernSwap uses with ALE/GNS — pull approved funds, never import
  the token realm). It resolves the token through `grc20reg` by key.

## Verification (all green, 2026-12-08)

- `gno fmt` clean, `gno lint` 0, `gno test`:
  - registry **11/11**, token **7/7** (incl. `TestRegisteredInGRC20Reg`),
    pool **10/10** — **28/28 total**.
- Local gnodev e2e (`e2e/run-e2e.py`): **98/98 PASS, run twice with
  identical results** — deployer `setup` + `RequestLaunch` + deployer
  `launch XAN` against a bare local gnodev, then:
  - GRC20: `Name`/`Symbol`/`Decimals`/`TotalSupply`/`BalanceOf`
    readable; pool holds the full 1e15 base-unit supply; a real
    `Transfer` moves base units between wallets.
  - Buy 1 GNOT → **31,945,788** whole tokens (31,945,788,000,000 base
    units); sell half (15,972,894 whole) → net **498,004**; round trip
    net 980,100 (exactly the two 1% fees).
  - Fee split exact: creator fees 7,515 claimed from the pool,
    platform fees 17,515 claimed from the registry (incl. the 10,000
    creation fee); registry Stats final `[1, 2, 1503034, 25030]`;
    `RecentTrades` newest-first with exact amounts and price 30981
    after the sell.
- The v2 registry was verified the same way (`e2e/run-e2e-v2.py`):
  **98/98 PASS** — setup → `RequestLaunch` with 15 GNOT (fee sits in
  the registry balance; `PlatformFees()` still 0 before register) →
  launch XAN → buy 1 GNOT → 31,945,788 → sell half → net 498,004 →
  creator fees 7,515 claimed, platform fees **15,007,515** claimed
  exactly (15,000,000 creation fee + 7,515 trade fees); registry Stats
  final `[1, 2, 1503034, 15015030]`.
  - No live-chain transaction anywhere in the run (chain id `dev`).

### Measured gas (local gnodev, exact)

| Operation | Gas used |
|---|---|
| addpkg registry | 60,952,730 |
| addpkg token | 18,139,935 |
| addpkg pool | 33,589,681 |
| RegisterToken | 3,620,051 |
| RequestLaunch | 5,408,401 |
| Buy (1 GNOT) | 12,741,194 |
| Approve | 5,653,653 |
| Sell (half) | 13,197,980 |
| Transfer | 6,635,027 |
| ClaimCreatorFees | 4,214,638 |
| ClaimPlatformFees | 2,616,907 |

Frontend budgets (from these numbers): buy/sell need **20,000,000**
gas-wanted (measured ~13M; the old 15M budget is too tight),
create/approve/claim **15,000,000**, `RequestLaunch` **30,000,000**.
addpkg gas-wanted in the deployer is **100,000,000** — the registry
needs 60.9M, so the 60M default that sufficed for the v2 launchpad is
NOT enough here.

## Deploy

The v2 deployer is `deploy/deploy-xanpad-v2.py` (the v1 script
`deploy/deploy-xanpad.py` is kept untouched for the abandoned v1
registry). It is resumable (logs in `deploy/deploy-log-*-v2*.json`,
`dump_log()` after every step) and never auto-deploys; it only runs
when invoked. The v2 registry setup and both v2 launches have already
run on Onyx — see [Live deployment](#live-deployment).

```sh
# 1. Registry (once). Deploys xanpad_registry_v2, waits for the gpao
#    oracle to enable it, verifies TokenCount 0 / Stats zero.
python3 deploy/deploy-xanpad-v2.py setup

# 2. A launch request must exist on-chain first (filed by the creator
#    via the website, or: python3 deploy/file-request-v2.py SYMBOL
#    NAME DESCRIPTION IMAGEURL — files it from the hunting wallet).
#    Then the deployer renders + deploys the token + pool realms and
#    registers the token:
python3 deploy/deploy-xanpad-v2.py launch XAN

# Render only (no chain writes, no broadcast) — verifies the template
# substitution for a symbol:
python3 deploy/deploy-xanpad-v2.py render XAN
```

Environment (defaults are the Onyx/tavern values):

```sh
export XANPAD_RPC=https://rpc.latest.testnets.gno.land:443
export XANPAD_GNOWEB=https://latest.testnets.gno.land
export XANPAD_ADDR=g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r   # path owner
export XANPAD_KEY=tavern
export XANPAD_CHAINID=onyx-1
export XANPAD_ACCOUNT_NUMBER=3536
export XANPAD_PASS_FILE=~/.config/gno/tavern-key.password
```

The deployer uses the proven offline flow (`gnokey maketx
-broadcast=false` → sign in place → amino-encode → broadcast once via
curl POST, re-query tx + sequence-advance fallback, browser
User-Agent for gnoweb polling, gpao enablement wait). It handles the
public RPC's empty-`tx_result` quirk and the local gnodev
`check_tx`/`deliver_tx` response shape.

### Lessons baked into the deployer (proven, do not "simplify" away)

- **addpkg gas-wanted 100M.** The registry needs 60,952,730 gas;
  60M fails with `gas used exceeds tx's gas wanted … DepthSet`.
- **Sequence is read AFTER `maketx`, right before signing.** A local
  gnodev reloads when it first sees a new import path (e.g. grc20)
  and the reload regresses the account sequence, so a sequence read
  before `maketx` is stale by sign time and the broadcast is rejected
  with `signature verification failed`. The deployer also retries a
  signature rejection once with a freshly re-queried sequence.
- **`read_request` must unwrap the qeval string return**
  `("…" string)` — a bare `startswith("(")` check wrongly rejects
  every successful string return.
- **The token template must `grc20reg.Register` in init** (see above).
- **The rendered package clause must match the realm path's last
  element** (`package xanpad_token_xan`), or `gno lint` fails with
  `gnoPackageNameMismatchError`.
- **`QuoteSell` / `Sell` take base units** (1,000 whole tokens =
  1,000,000,000 base units); `Buy` returns whole tokens.
- **The creation fee is in the registry's BALANCE after
  `RequestLaunch`, but `PlatformFees()` only counts it at
  `RegisterToken`.** Do not assert `PlatformFees() == 15000000` right
  after a request.

## Frontend

`frontend/` — Xanpad website, rebuilt to match the real Caramel
Figma system: near-black background with a mint glow top-center and a
periwinkle glow bottom-left, no sidebar, centered column, top bar with
the X logo + bracket monospace links + real activity ticker pills +
"Connect Wallet" blue→magenta gradient pill, condensed display
headings, blue→magenta gradient primary buttons, dark token cards
with thin white borders, "Top 4" section, "SEE ALL COINS" dashed
line. Launches feed from the registry, token detail modal with chart
+ live Buy/Sell quotes (Adena `doContract` against the pool realm),
Activity as the real `RecentTrades` feed, launch form (name / symbol
/ description / image with Vercel Blob upload) that honestly explains
launches deploy automatically, FAQ, How-it-works, deep links
(`?token=<symbol>` — v3 tokens are keyed by SYMBOL, not numeric IDs),
OG tags, deployer-only platform-fee claim. The launch fee shown
everywhere is **15 GNOT**. Logo: `frontend/assets/logo.png`
(512×512), `frontend/assets/logo-source-1600.png` (1600×1600),
`frontend/favicon.png` (64×64) — flat geometric X mark, mint→
periwinkle gradient on dark, no text, transparent background.

### What the site has (50 features + Explorer)

Beyond the base launch/trade flow, the site now ships: search,
watchlist, Token of the Day, Top Traders / Top Creators, Hot Now,
milestones, whale watch, new-launches feed, recently viewed, per-token
trade history, My Holdings (live `BalanceOf` values), My Launches
tracker (pending → live status of your requests), creator earnings
dashboard (claimable fees per token), slippage selector + quick-buy
presets + bonding-curve visualizer + gas estimate, price alerts,
trade notifications, safety badge, creator/trader pages, compare
tokens, supply distribution, volume chart, per-token comments,
CSV export, share cards, OG preview (`/api/og?token=X`), API docs
(`docs.html`), Guides (`guides.html`), Analytics (`?view=analytics`),
Changelog (`changelog.html`), network status in the header, PWA
manifest, and an embeddable price widget (`embed.html`).
Plus a built-in **Explorer** (`?view=explorer`): look up any token,
address, tx hash, or block height against the live chain, with
"View on gnoweb" and Gnoscan links for every realm, tx, block, and
address. Later rounds added a public **Pending Launches** section
(requests still deploying, refreshed every 30s), **USD estimates**
beside GNOT values (CoinGecko `gno-land`, clearly labelled estimates —
testnet GNOT itself is worth $0), USD on the Analytics page, and a
**Claim all** button in the creator earnings dashboard. No mock data
anywhere — every number is a live qeval/RPC read. Feature backlog:
`docs/website-features-backlog.md` (items 1–50, all live).

## Live deployment

- **Website:** https://xanpad-xenon231techs-projects.vercel.app/
  (Vercel project `xanpad`, latest deployment
  `dpl_BdyfRYsNKtKanv9mscAoWJ3WbUq6` (round 10, 9 Dec ~19:21 WIB),
  READY, SSO off; earlier deploys: batch 6 `dpl_CBbmPnneoPuHmbk7GXfRoncHjxfM`,
  batch 2 `dpl_CLMzse38CEFJWMf65izH763t2nbL`, Explorer
  `dpl_Dx7qpkoXqMRVey3XBw3sb4ebUxo5`, round 8
  `dpl_DrrUtBFYrV59KtFHbonnipiDJ2tQ`, round 9 Pending Launches
  `dpl_DKcrkiQTbCw7tAAGFKJ13xQYb3hx` + USD estimates
  `dpl_13mtfwuGrgq424uSdYXBwjNwiLR7`, Gnoscan links
  `dpl_94LXV37emx7LALWov3EgGLmiGGP9`).
- **v2 registry (Onyx):**
  `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2`
  — https://latest.testnets.gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2
  — addpkg `veRnpghCo7x/5UsS8Jc1aDJ0U1vwakiCsK8d8GwXbic=`, height
  1702512, code 0, cost 3.8973 GNOT. Verified: TokenCount 0,
  RequestCount 0, Stats zeros, RecentTrades empty, Keeper = hunting
  wallet.
- **XAN (v2):** token `xanpad_token_v2_xan`, pool `xanpad_pool_v2_xan`
  (pool `g1347vygkd0l5mcp9lhpqgrpxmk20qyxey9m25dq`). Request tx
  `20/k14fu2dRORReQreJAy45JMbnBH9MJ9LxPiY6b+/U=` height 1702566,
  gas 6,756,484, code 0 (cost 15.2272 GNOT incl. the 15 GNOT fee).
  Token addpkg: broadcast dropped, sequence 50→51 proves inclusion,
  hash/height unknown. Pool addpkg
  `kFv+qdSpNE8bwi2jjzkjrgdSczpm8LBhFyFwEiM0Wj0=` height 1702588,
  code 0. RegisterToken: broadcast dropped, sequence 52→53 proves
  inclusion, hash/height unknown; created height 1702617. Launch
  cost 6.4138 GNOT. Pool holds the full 1e15 base units.
- **K (v2):** token `xanpad_token_v2_k`, pool `xanpad_pool_v2_k`
  (pool `g18q84hls7rysf95e02chkz8uvm2k6tppw524esg`). Request tx
  `nDEh4rXsgT8W65+iPCGLcAWQ1Ma7A7jA+bDyKljQxmY=` height 1702689,
  gas 5,179,738, code 0 (cost 15.1841 GNOT incl. the 15 GNOT fee).
  Token addpkg `tNxthNy0BENeE41a3GxpgBq7P3hjiAiNLn8RwgwGcLo=` height
  1702696, code 0. Pool addpkg
  `KMjltre5rlpr8tfyYnhfhXt0/H2j+7HPFBsjm86FZIU=` height 1702726,
  code 0. RegisterToken `gr30JGbKU+GDSgByrfH8B9q/rsN7pNhiRFXAXI8DjmE=`
  height 1702755, gas 3,745,706, code 0. Launch cost 6.3218 GNOT.
  Pool holds the full 1e15 base units.
- **KOMODO (v2):** token `xanpad_token_v2_komodo`, pool `xanpad_pool_v2_komodo`
  (pool `g18gmt8nqdsr85y90jmjck5thggwc3aqgm9vx2uz`). Request tx
  `ReNLld9U6Gx4gfZGr1jLRocr+DhMP5LZOkFkVa5whSw=` height 1708281
  (cost 15.1958 GNOT incl. the 15 GNOT fee). Token addpkg
  `A9vdh2FgtjUy6OrnY9yQlI/fgSOJGjXaN6H0rtXRAkk=` height 1708289,
  code 0. Pool addpkg `yYpTxxAMdicXoFYT6m5ahgYEJ2JuBzzY1Z7tJ1wFCjY=`
  height 1708319, code 0. RegisterToken
  `GD7vnyIQg17w+56AS872NnizO3a8MODbeMzDpwTRuBk=` height 1708353,
  gas 3,782,884, code 0. Launch cost 6.4477 GNOT (total KOMODO
  21.6435 GNOT). "The last dragon on Earth. A 3-meter lizard from
  Indonesia that eats deer for breakfast — now a memecoin on
  Gno.land." TokenCount 3 after launch; pool holds the full 1e15
  base units.
- **KNJ (v2):** token `xanpad_token_v2_knj`, pool `xanpad_pool_v2_knj`
  (pool `g1dl2k7pwvsdkv7nny2fz4hlvf0j2ksc9hzts5qr`). Requested by the
  user's Adena wallet (height 1720098, "Always KNJ") and launched
  automatically by the auto-launcher 9 Dec 2026 ~04:12 WIB (token
  addpkg height 1720143, pool addpkg 1720185, RegisterToken 1720221;
  deployer cost 6.3701 GNOT). Traded immediately after launch.
- **BEAR (v2):** token `xanpad_token_v2_bear`, pool `xanpad_pool_v2_bear`.
  Requested by the user's Adena wallet ("Market Bearish") and launched
  automatically by the auto-launcher 9 Dec 2026 ~19:18 WIB (token
  addpkg height 1734465, pool addpkg 1734476, RegisterToken 1734488;
  deployer cost 6.3939 GNOT).
- **Verified live (13 Dec 2026):** TokenCount 6, RequestCount 0,
  Stats `(6, 9, 644576068, 96445759)` — 6 tokens, 9 trades,
  644.576068 GNOT volume, 96.445759 GNOT fees (90,000,000 ugnot of
  creation fees + 6,445,759 ugnot of trade fees);
  `PlatformFees() == 93222880` ugnot claimable by the keeper.
- **CENDRA (v2):** token `xanpad_token_v2_cendra`, pool `xanpad_pool_v2_cendra`
  (pool `g12699pk67957sjmvh8k2yk6gpcl87qlnrq42q8r`). Request tx
  `msJNqMAAG0q6bIoFSwYyi/vl3WGV7Qn2p4He/D78F8w=` height 1712802
  (cost 15.1964 GNOT incl. the 15 GNOT fee). Token addpkg
  `YPLnqNbwGurytCjg8/cO71qbPGoNk0vvNEMnqiGUrpU=` height 1712811,
  code 0. Pool addpkg `/vVmriK88NDEGN2JnM7t02lnCXJso3oX3b1XV+B3uj8=`
  height 1712845, code 0. RegisterToken
  `w4xgSNwcfC8NTyorb0aKijedUarDZsQIVaL5sk7tmQY=` height 1712877,
  gas 3,814,305, code 0. Launch cost 6.4482 GNOT (total CENDRA
  21.6446 GNOT). "The bird of paradise from Papua — feathers so
  bright they look painted by the sky itself. Now a memecoin on
  Gno.land." TokenCount 4 after launch; pool holds the full 1e15
  base units.
- **Creator note:** XAN, K, KOMODO and CENDRA were filed by the
  **hunting wallet** `g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r` (the
  only wallet this environment can sign with), so their creator fees
  accrue there and are claimable via gnokey. KNJ and BEAR were filed
  by the user's own Adena wallet
  `g15mwenezpmxx0ahcclmwn60p38sx7wvk6a7mge0` through the website and
  launched by the auto-launcher with no human in the loop — their
  creator fees accrue to the Adena and are claimable from the site
  (including Claim all). The 15 GNOT request fee per token goes to
  the registry and becomes claimable platform fees after registration
  — it is not burned.
- **Total v2 spend (deployer):** registry 3.8973 + XAN/K requests and
  launches + KOMODO 21.6435 + CENDRA 21.6446 + KNJ launch 6.3701 +
  BEAR launch 6.3939 GNOT; hunting wallet balance **273.976060 GNOT**
  after the BEAR launch (9 Dec 2026 ~19:18 WIB; 300 GNOT faucet
  claimed 8 Dec ~09:49 WIB). KNJ/BEAR creation fees were paid by the
  user's Adena, not the deployer.
- GitHub: https://github.com/xenon231tech/xanpad — source synced
  13 Dec 2026 (text files; binaries such as the logo and demo video
  are hosted on the Vercel site).
- Demo video: **built 8 Dec 2026** — 93.0s, 1920×1080, English Piper
  narration, real live v2 screenshots + a real 1-GNOT XAN buy on Onyx
  (tx `+FrlmTYsF8FhnZEVwnOaVqrpFhVbyUnla8ytj9cEBvM=`, height 1703271,
  1 GNOT → 31,945,788 XAN). Hosted at
  https://xanpad-xenon231techs-projects.vercel.app/demo-video.mp4
  (SHA-256 verified identical to `docs/demo-video.mp4`); on YouTube at
  https://youtu.be/1ydFgoBez64 (uploaded by the user 8 Dec 2026).

## Honest limits

- A launch is two steps (request + off-chain deployer), because a Gno
  realm cannot deploy another realm. The website says so; it never
  claims a one-click on-chain launch. New requests are picked up
  automatically by the auto-launcher (every 5 min), so no human
  approval wait is needed.
- The v1 registry + its XAN/K realms are abandoned on-chain (they can
  never be deleted); only the v2 registry is live on the website.
- Trade history is capped at the last 100 trades (registry ring
  buffer); price history at 50 points per token.
- Sells must be whole-token amounts (base units divisible by 1e6).
- Testnet play money only.

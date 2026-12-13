# Xanpad — DoraHacks submission draft

**Status: LIVE on Onyx (v2 registry) — 6 tokens launched (XAN, K, KOMODO,
CENDRA, KNJ, BEAR), website live with 50 features + Explorer, DoraHacks
BUIDL submitted (confirmed by user 13 Dec 2026).** TokenCount 6, Stats
(6, 9, 644576068, 96445759), `PlatformFees()` 93,222,880 ugnot (verified
13 Dec 2026). All realms green (`gno test` 28/28) and the local gnodev
e2e passes 98/98 (v1 twice, v2 once). The v2 registry is deployed
(creation fee **15 GNOT**); KNJ and BEAR were requested by the user's
own Adena wallet through the website and launched by the auto-launcher
with no human in the loop. Per the organizers' 11 Dec 2026 rules
update, mainnet deployment (`gnoland-1`) is required for judging: the
deployer is mainnet-ready (same address-namespace realm paths) and
deployment will run as soon as the organizers' GNOT batch arrives;
mainnet balances checked 13 Dec 2026 were still empty (batch 2 sends
by 16 Dec 20:00 WIB). Deadline 18 Dec 2026 08:00 WIB. The v1 registry
(0.01 GNOT fee) and its XAN/K realms are abandoned on-chain — still
there, cannot be deleted, no longer used.

Xanpad is the v3 rebuild of the Erase Launchpad line. v1/v2 kept tokens
in an internal ledger, so launched tokens could not be added to Adena.
v3 launches **real GRC20 tokens** — every launched token is its own
deployed token realm plus its own bonding-curve pool realm. A Gno realm
cannot deploy another realm, so a launch is a two-step flow (on-chain
request + off-chain deployer); the website explains this honestly and
never fakes a one-click on-chain launch.

## Form values

- **Name:** Xanpad
- **Brief:** A real-GRC20 memecoin launchpad on Gno.land with a built-in explorer, analytics and guides. Launch a token for 15 GNOT and trade it instantly on a bonding curve. Every token is its own GRC20 realm, addable to Adena. 6 tokens live. (230 chars — DoraHacks brief field caps at 256; updated 13 Dec 2026 for the mainnet rules change + 6 live tokens.)
- **Website:** https://xanpad-xenon231techs-projects.vercel.app/ (Vercel project `xanpad`, deployment `dpl_FCTdPurhrFzjXssEiYiNikstWdap`, READY, SSO off)
- **GitHub:** https://github.com/xenon231tech/xanpad (source synced 13 Dec 2026 — realms, deployer, full frontend incl. Explorer/rounds 8–10, backlog, README/SUBMISSION; text files only, binaries hosted on the Vercel site)
- **Video:** https://youtu.be/1ydFgoBez64 (YouTube, uploaded by user 8 Dec 2026; also hosted at https://xanpad-xenon231techs-projects.vercel.app/demo-video.mp4 — 93.0s, 1920×1080, English narration, real live v2 site + real 1-GNOT XAN buy on Onyx, tx `+FrlmTYsF8FhnZEVwnOaVqrpFhVbyUnla8ytj9cEBvM=` height 1703271)
- **Logo:** `frontend/assets/logo.png` (flat geometric X mark, mint→periwinkle gradient on dark, no text)
- **Tags:** main Crypto / Web3, sub-category DeFi, L1 Gno.land, L2/Appchains/Other empty
- **Team Info:** Solo builder — Mohamad Ikhsan (Xann). Built the Gno realms (registry, GRC20 token template, bonding-curve pool template, off-chain deployer), frontend, and demo video.
- **Contact Info:** user's DoraHacks email (unknown — do not guess)

## Long description (paste into the form)

```markdown
# Xanpad — launch a real GRC20 token in two steps

Xanpad is a memecoin launchpad on Gno.land (Onyx testnet), in the
spirit of pump.fun — with one difference that matters: every launched
token is a REAL GRC20 token. Each token gets its own deployed token
realm plus its own bonding-curve pool realm, so it has a real Name,
Symbol, Decimals, TotalSupply and BalanceOf, real Transfer / Approve /
TransferFrom, and it can be added to Adena via its realm path. No
internal ledger, no fake balances.

## How it works

- **Launch** — the creator files `RequestLaunch(name, symbol,
  description, imageURL)` on the registry for exactly 15 GNOT
  (refundable until fulfilled), then the deployer deploys the token +
  pool realms and calls `RegisterToken`. A Gno realm cannot deploy
  another realm, so the launch is two steps — and the website says
  so plainly instead of faking a one-click on-chain launch. New
  requests are picked up automatically by the auto-launcher (every
  5 min), so no human approval wait is needed, the creator can
  track the request live in My Launches, and everyone can see it in
  the public Pending Launches section while it deploys. KNJ and BEAR
  were launched exactly this way — requested from a normal Adena
  wallet through the website, deployed by the auto-launcher with no
  human in the loop. Every token starts at
  the same launch price (0.03 ugnot) and the same initial market cap
  (30 GNOT). Creators can attach an image (upload or URL), changeable
  later by the creator only.
- **Trade** — `Buy(minOut)` and `Sell(amountInBase, minOut)` on the
  token's pool realm price every trade on a constant-product bonding
  curve with virtual reserves (30 GNOT + 1,000,000,000 tokens), with
  a 1% slippage guard (`minOut`) shown live in the buy/sell box and
  a slippage selector (0.5% / 1% / 2% / custom). Sells are whole-token
  amounts (base units divisible by 1e6). Quick-buy presets, a
  bonding-curve visualizer, and a gas estimate sit in the same box.
- **Fees** — 1% on every trade, split 50/50: half to the token creator
  (claimable from the pool — the creator earnings dashboard shows the
  claimable amount per token, with a Claim all button), half to the
  platform keeper (claimable from the registry). The fee is taken off the top, so a full round
  trip returns the input minus exactly the two 1% fees.
- **Discover** — a launches feed from the registry with price, market
  cap, trades, token images, and a sparkline from on-chain price
  history; search, watchlist, Token of the Day, Top Traders / Top
  Creators, Hot Now, milestones, whale watch, and per-token trade
  history; an Activity view showing the real on-chain trade feed
  (`RecentTrades`, newest first, filterable by buy/sell/token);
  token detail with price stats, a price chart with tooltip, your
  GRC20 balance and holdings value, and live buy/sell quotes. USD
  estimates (CoinGecko GNOT price, clearly labelled as estimates)
  sit beside GNOT values across the site.
- **Explore** — a built-in explorer: look up any token, address, tx
  hash, or block height against the live chain, with gnoweb and
  Gnoscan links for every realm, tx, block, and address. An Analytics
  page shows total volume, fees, traders, and launches with USD
  estimates (labelled honestly where the chain only keeps the last
  100 trades). A Guides page walks through buying, launching,
  claiming fees, and adding a token to Adena.

## What is real

- Three Gno realms: a registry (requests, token metadata, live stats,
  trade feed), a GRC20 token template, and a bonding-curve pool
  template. The pool trades the real GRC20 via TransferFrom and
  pushes every trade to the registry cross-realm.
- `gno test` 28/28 pass (registry 11, token 7, pool 10); local e2e
  98/98 pass against a local gnodev through the real deployer script
  (setup + request + launch), with exact balances and fees (buy 1 GNOT
  → 31,945,788 tokens; sell half → net 498,004; creator fees 7,515
  and platform fees 15,007,515 claimed exactly under the v2 15 GNOT
  creation fee), plus a real GRC20 Transfer between wallets.
- Live on Onyx (v2 registry): 6 tokens — XAN, K, KOMODO, CENDRA
  (8 Dec 2026, creator = deployer wallet) and KNJ, BEAR (9 Dec 2026,
  creator = the builder's own Adena wallet, launched by the
  auto-launcher from website requests) — each a real GRC20 token +
  bonding-curve pool realm; TokenCount 6, Stats (6 tokens, 9 trades,
  644.576068 GNOT volume, 96.445759 GNOT fees), `PlatformFees()`
  93,222,880 ugnot claimable (verified 13 Dec 2026).
- The frontend reads the chain directly (qeval) and writes through
  Adena — no mock data anywhere. Token images upload to a public
  Vercel Blob store and are stored on-chain per token. The site also
  ships a no-wallet bonding-curve simulator, per-token comments, CSV
  export, share cards, an API docs page, and an embeddable price
  widget — all on the same live data.

## Honest limits

- A launch is two steps (request + off-chain deployer), because a Gno
  realm cannot deploy another realm.
- Trade history is capped at the last 100 trades; price history is
  capped at 50 points per token.
- Sells must be whole-token amounts.
- Currently live on Onyx testnet (play money). Per the organizers'
  11 Dec rules update, mainnet deployment is required for judging —
  the deployer is mainnet-ready (same address-namespace paths on
  gnoland-1) and deployment will run as soon as the organizers'
  GNOT batch arrives.
```

## Organizer fields

- **Deployment link:** https://latest.testnets.gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2
- **Realm paths:**
  - Registry: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2`
  - Token template: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token`
    (rendered per launch as `xanpad_token_v2_<sym>`)
  - Pool template: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_v2`
    (rendered per launch as `xanpad_pool_v2_<sym>`)
  - XAN token: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token_v2_xan`
  - XAN pool: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_v2_xan`
  - K token: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token_v2_k`
  - K pool: `gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_v2_k`
  - KOMODO token/pool: `…/xanpad_token_v2_komodo`, `…/xanpad_pool_v2_komodo`
  - CENDRA token/pool: `…/xanpad_token_v2_cendra`, `…/xanpad_pool_v2_cendra`
  - KNJ token/pool: `…/xanpad_token_v2_knj`, `…/xanpad_pool_v2_knj` (creator: user's Adena)
  - BEAR token/pool: `…/xanpad_token_v2_bear`, `…/xanpad_pool_v2_bear` (creator: user's Adena)
- **Is this a new project?** This is a new project, built entirely during Gnome Tavern.
- **Payout wallet:** `g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r`
- **How did you hear about this hackathon?** DoraHacks
- **Country:** Indonesia
- **Contact:** `@moneygoldbitcoin`
- **KYC:** Yes
- **Teammates:** No

## Deployment checklist (before submitting)

- [x] Realms built + verified: `gno fmt` clean, `gno lint` 0, `gno test` 28/28 (8 Dec 2026)
- [x] Local e2e 98/98 pass, run twice (8 Dec 2026)
- [x] README.md + this file written with real facts (no TBD left except live links)
- [x] Onyx deploy: `python3 deploy/deploy-xanpad-v2.py setup` — registry v2 live 8 Dec 2026 (addpkg `veRnpghCo7x/5UsS8Jc1aDJ0U1vwakiCsK8d8GwXbic=`, height 1702512, cost 3.8973 GNOT)
- [x] First launches on Onyx: XAN + K requested (15 GNOT each) + `deploy-xanpad-v2.py launch` — both live 8 Dec 2026 (TokenCount 2, PlatformFees 30,000,000 ugnot)
- [x] KOMODO launched 8 Dec 2026 ~15:37 WIB (request `ReNLld9U6Gx4gfZGr1jLRocr+DhMP5LZOkFkVa5whSw=`, height 1708281; RegisterToken `GD7vnyIQg17w+56AS872NnizO3a8MODbeMzDpwTRuBk=`, height 1708353; cost 21.6435 GNOT total) — TokenCount 3, PlatformFees 45,000,000 ugnot
- [x] Website batch 6 (6 features) live 8 Dec ~17:08 WIB, deployment `dpl_CBbmPnneoPuHmbk7GXfRoncHjxfM`
- [x] Website batch 2 (38 features) live 8 Dec ~19:17 WIB, deployment `dpl_CLMzse38CEFJWMf65izH763t2nbL`
- [x] Explorer page live 8 Dec ~19:45 WIB, deployment `dpl_Dx7qpkoXqMRVey3XBw3sb4ebUxo5`
- [x] Website round 8 (6 features) live 8 Dec ~20:15 WIB, deployment `dpl_DrrUtBFYrV59KtFHbonnipiDJ2tQ`
- [x] CENDRA (Cendrawasih) launched 8 Dec 2026 ~20:26 WIB (request `msJNqMAAG0q6bIoFSwYyi/vl3WGV7Qn2p4He/D78F8w=`, height 1712802; token addpkg `YPLnqNbwGurytCjg8/cO71qbPGoNk0vvNEMnqiGUrpU=`, height 1712811; pool addpkg `/vVmriK88NDEGN2JnM7t02lnCXJso3oX3b1XV+B3uj8=`, height 1712845; RegisterToken `w4xgSNwcfC8NTyorb0aKijedUarDZsQIVaL5sk7tmQY=`, height 1712877; pool `g12699pk67957sjmvh8k2yk6gpcl87qlnrq42q8r`; cost 21.6446 GNOT total) — TokenCount 4, Stats (4,1,1000000,60010000), PlatformFees 60,005,000 ugnot (60,000,000 creation fees + 5,000 platform share of the demo trade fee — SUBMISSION.md + form paragraph corrected 8 Des ~20:32 WIB after the push agent spotted the 5,000 gap), balance 286.740060 GNOT, sequence 66
- [x] KNJ launched by auto-launcher 9 Dec 2026 ~04:12 WIB (creator Adena; RegisterToken height 1720221; deployer cost 6.3701 GNOT) — TokenCount 5
- [x] Website round 9 (Pending Launches + USD estimates) live 9 Dec ~04:27 WIB; Gnoscan links live 9 Dec ~04:46 WIB
- [x] BEAR launched by auto-launcher 9 Dec 2026 ~19:18 WIB (creator Adena; RegisterToken height 1734488; deployer cost 6.3939 GNOT) — TokenCount 6, Stats (6,9,644576068,96445759)
- [x] Website round 10 (Analytics USD + Claim all creator fees) live 9 Dec ~19:21 WIB, deployment `dpl_BdyfRYsNKtKanv9mscAoWJ3WbUq6` — backlog items 1–50 all live
- [x] DoraHacks BUIDL submitted — confirmed by user 13 Dec 2026 (all builds in My BUIDLs)
- [ ] Mainnet deployment (gnoland-1) — waiting for organizers' GNOT batch (batch 2 by 16 Dec 20:00 WIB); then deploy + user edits BUIDL with mainnet link/path lines before 18 Dec 08:00 WIB
- [x] GitHub sync push 13 Dec 2026 (user-approved, one batched push, text files)
- [x] Vercel deploy: https://xanpad-xenon231techs-projects.vercel.app/ — production URL 200, SSO off, deployment `dpl_FCTdPurhrFzjXssEiYiNikstWdap`
- [x] Demo video: 93.0s, 1920×1080, English Piper narration, real live v2 screenshots + real 1-GNOT XAN buy (tx `+FrlmTYsF8FhnZEVwnOaVqrpFhVbyUnla8ytj9cEBvM=`, height 1703271); hosted at https://xanpad-xenon231techs-projects.vercel.app/demo-video.mp4 (SHA-256 verified); user uploads to YouTube
- [x] GitHub repo created by user; text files pushed (one batched push, commit `5e20716`); repo description set
- [x] README.md + this file updated with real links (no TBD left)

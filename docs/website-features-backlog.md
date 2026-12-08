# Xanpad website — feature backlog (pending build)

User: "cari lagi nanti sekalian bangun" (8 Des 2026 ~17:14 WIB) — collect more
ideas first, then build them ALL in one batch when he says so. All items are
frontend-only unless noted. No realm changes. No mock data.

## Round 2 — proposed 8 Des ~17:13 WIB, not built yet

1. Search token — search by name/symbol. Data: ListTokens (already fetched).
2. Watchlist / favorites — star tokens, saved in localStorage, Favorites filter.
3. Token of the Day — top gainer of the day featured big in the hero.
   Data: % change from priceHistoryCSV.
4. Top Traders leaderboard — biggest/most active traders from RecentTrades.
5. Activity filters — filter feed by buy only / sell only / per token.
6. Share card — generate an image (token + price + MC) to share to X/Telegram.
   Canvas-based, client-side.

## Round 3 — proposed 8 Des ~17:14 WIB, not built yet

7. Template safety badge — every token card shows "Fixed supply • No mint •
   No owner controls". Honest: all Xanpad tokens use the same GRC20 template
   (grc20.NewToken, fixed 1e9 supply, no mint/pause/owner functions).
8. Creator pages — click a creator address, see all tokens they created +
   their total volume. Data: ListTokens (creator field already there).
9. Trader profiles — click a trader in Activity, see their recent trades.
   Data: RecentTrades (trader field already there, last 100).
10. NEW badge — tokens launched <24h ago get a "NEW" badge. Data: createdHeight
    vs current height (registry has no clock; use block height age, ~5s/block
    is an approximation — label honestly or compute from createdHeight only).
11. New-trade notifications — toast + optional sound when a new trade lands in
    RecentTrades. Off by default, toggle in UI.
12. Price alerts — user sets a target price/MC per token; browser Notification
    fires when crossed (polling while page is open). Needs Notification
    permission; nothing stored on-chain.
13. Chart tooltip — hover on the token price chart shows price + point index/time
    for that point. Data: priceHistoryCSV already rendered.
14. Onboarding (3 steps) — first-visit interactive tutorial: 1) connect wallet,
    2) buy your first tokens, 3) launch your own coin. Dismissable, shown once.

## Round 4 — proposed 8 Des ~17:15 WIB, not built yet

15. Slippage selector — 0.5% / 1% / 2% / custom in the buy/sell box, wired to
    the existing minOut guard. Data: QuoteBuy/QuoteSell already live.
16. Sell all / Buy max — "Sell all" sells the full BalanceOf; "Buy max" fills
    the buy amount with the wallet's whole GNOT balance (minus a gas buffer).
17. Faucet button + GNOT balance in header — "Get test GNOT" linking to
    https://faucet.gno.land/ plus the connected wallet's live GNOT balance
    (bank balances query) shown next to the address.
18. Milestones feed — auto-generated events from chain data: "XAN crossed
    50 GNOT MC", "KOMODO first trade", "Token #10 launched". Computed from
    GetToken/Stats/RecentTrades; no new on-chain data.
19. Top Creators leaderboard — creators ranked by total volume of tokens they
    created. Data: ListTokens (creator + volumeGnot already there).
20. Bonding-curve visualizer — interactive slider: pick a buy size, see tokens
    out + price impact using the real QuoteBuy (qeval) — educational, no trade
    executed until the user confirms Buy.
21. Supply distribution panel — per token: % of supply in pool vs held by
    creator vs others, from real BalanceOf calls (pool address from
    PoolAddress, creator from GetToken). Honest trust signal.
22. API docs page — static docs showing how to read the registry (qeval
    examples for Stats/ListTokens/GetToken/RecentTrades) so others can build
    on Xanpad. Supports the hackathon's ecosystem-contribution criterion.

## Round 5 — proposed 8 Des ~17:16 WIB, not built yet

23. New launches live feed — dedicated panel of just-launched tokens, newest
    first with time-ago from createdHeight. Distinct from the NEW badge (item
    10) — this is a whole feed section.
24. Token comments — a comment thread inside the token modal, stored as public
    JSON in Vercel Blob (one file per token, appended via the existing upload
    API pattern). Caveat: no moderation — spam risk, keep it simple.
25. OG preview per token — dynamic meta tags for ?token=X links so sharing on
    X/Telegram shows a rich card (token image, price, MC). Needs a Vercel
    edge function / rewrite; medium effort.
26. Compare tokens — pick 2-3 tokens, side-by-side stats + overlaid price
    lines from priceHistoryCSV. Medium.
27. No-wallet simulator — interactive demo: 100 fake GNOT, buy/sell a demo
    token with the real bonding-curve math (QuoteBuy/QuoteSell via qeval),
    no wallet needed. Great for first-time visitors and judges.
28. Creator airdrop tool — on a token's page, the creator can send tokens to
    many addresses at once (one GRC20 Transfer per address via Adena, queued
    in the UI). Frontend-only; no realm change.
29. Whale watch — biggest single buy/sell from RecentTrades, highlighted in
    Activity. Distinct from Top Traders (item 4, cumulative volume).
30. Recently viewed + CSV export — a row of last-opened tokens (localStorage)
    plus a button to download trade history / holdings as CSV.

## Round 6 — proposed 8 Des ~17:18 WIB, not built yet

31. My Trades — a section/tab listing only the connected wallet's own trades,
    filtered from RecentTrades by trader address. Distinct from My Holdings
    (balances) — this is history.
32. Hot Now — tokens ranked by trade count in the last 100 trades
    (RecentTrades), i.e. most active right now. Distinct from Top Gainers
    (price %) and Most traded (all-time volume).
33. Holders count on cards — show the holders number from GetToken on each
    token card, plus a "Most holders" sort option.
34. Gas estimate in buy box — show estimated gas cost before confirm
    ("~0.014 GNOT"), from measured values (Buy ~13.8M gas, 1 ugnot/1000 gas).
    Label it as an estimate.
35. Share your trade — after a successful buy/sell, a button to share a trade
    receipt card/text to X/Telegram. Distinct from the token share card (item
    6) — this shares the trade itself.
36. Volume chart in modal — bar chart of trade volume bucketed from
    RecentTrades (last 100 trades, grouped by block height).
37. Prolific creator badge — creators with 3+ launched tokens get a badge on
    their tokens / creator page. Computed from ListTokens.
38. PWA install + embed widget — web-app manifest + "Install app" prompt for
    phones, and a copy-paste iframe snippet so other sites can embed a token's
    live price.

## Round 7 — proposed 8 Des ~19:28 WIB, user: "iya gitu biar lengkap"

39. Explorer page — Xanpad's own block/token explorer (Gno.land testnet has
    no Etherscan-style explorer; gnoweb realm pages are the official view).
    One page/section, reachable from the top nav, deep-linkable:
    - Token lookup by symbol (GetToken + link to gnoweb token/pool realm pages).
    - Address lookup (g1...): GNOT balance via bank/balances, tokens created
      (ListTokens filtered by creator), trades (RecentTrades filtered by trader).
    - Tx lookup by hash (Tendermint RPC `tx`, hash as base64 URL-encoded —
      verify live; convert base64→hex client-side if the RPC wants hex).
    - Block lookup by height (hash, time, tx count, proposer via RPC).
    - "View on gnoweb" links everywhere: registry + each token/pool realm
      at https://latest.testnets.gno.land/r/<full-path>.
    - Recent blocks / latest height strip from RPC status.
    No mock data; honest empty states when a hash/height/address is not found.

## Round 8 — proposed 8 Des ~19:57 WIB (user: "tambahin apalagi yg penting")

40. My Launches tracker — after submitting a launch request, the user can
    track its live status (pending → deploying → live) from ListRequests
    filtered by the connected wallet's address, with a link to the token
    once it is live. REAL GAP: today the form says "deploying automatically"
    but the user cannot see the request's status anywhere on the site.
41. Creator earnings dashboard — per token, the claimable creator fees right
    now (from GetToken's creatorFees field) for the connected wallet, with a
    claim button per token. The site has a claim button; this makes the
    pending amounts visible first.
42. Guides / Help page — step-by-step guides: how to buy, how to launch a
    token, how to claim creator fees, how to add a token to Adena. Static
    content + live links; helps new users and the hackathon docs criterion.
43. Network status in header — green/red dot + latest block height, showing
    whether the RPC is responsive right now. Data: RPC /status (already used
    by the Explorer chain strip).
44. Analytics page — full stats: total volume, total fees, total traders,
    launches per day, from on-chain data (Stats/ListTokens/RecentTrades).
    Honest limit: trade history is bounded to the last 100 trades, so
    per-day charts only cover what the chain still returns.
45. Changelog + bug-report button — a "What's new" page listing shipped
    features with dates, plus a "Report a bug" link to
    github.com/xenon231tech/xanpad/issues.
    ✅ LIVE 8 Des ~20:20 WIB, deploy dpl_DrrUtBFYrV59KtFHbonnipiDJ2tQ —
    items 40–45 all verified live vs production by
    /tmp/check-xanpad-round8.mjs: RESULT ALL CHECKS PASSED. My Launches
    (ListRequests + ListTokens, "0 pending · 3 live" for the deployer),
    Creator earnings (live total 5,000 ugnot, XAN 5,000 / K 0 / KOMODO 0,
    Claim enabled only where fees > 0), Guides + Changelog static pages
    (real faucet/registry links, real dates), header net status (green
    dot + live block height), Analytics (?view=analytics, values match
    live Stats 3/1/1 GNOT/45.01 GNOT, launches-by-day labelled "(est.)",
    100-trade-cap note). Bug fixed in this round: 390px home with wallet
    connected overflowed to 472px (topbar-actions flex: 0 0 auto would
    not shrink — pre-existing since batch 2 header); fixed with a ≤560px
    rule (.topbar-actions flex: 1 1 100%, min-width: 0), re-verified
    sw=390/iw=390. Also fixed in the check script: context.newPage()
    ignores a viewport option, so the first run's 390px checks silently
    measured at 1280px — viewport now set on the context, re-run measures
    genuinely at 390px. Caveat: no pending launch request exists on-chain
    (ListRequests empty, 0 pending), so the pending-row state is covered
    by code + empty states only — it cannot be fabricated without spending
    15 GNOT. Changelog "Round 8" entry has no precise time; update it on
    the next deploy if desired.
    ✅ LIVE 8 Des ~19:45 WIB, deploy dpl_Dx7qpkoXqMRVey3XBw3sb4ebUxo5 —
    in-app view (?view=explorer, ?explore=<q>), [explorer] nav link +
    footer link, chain strip (latest height/time, chain, token count),
    auto-detect lookup (token/address/tx/block/latest), tx normalized to
    0x-hex (bare hex is misread by the RPC — verified live), block tx
    hashes via SHA-256, recent blocks (8, newest-first as the RPC
    returns), token directory with gnoweb links. Verified live:
    /tmp/check-xanpad-explorer.mjs (also docs/check-xanpad-explorer.mjs)
    ALL CHECKS PASSED vs production — known tx +FrlmTYs… (height
    1703271, gas used 13,801,904), deployer balance 308.38466 GNOT,
    390px no overflow, 0 console errors. Caveat: bracket nav links are
    hidden ≤560px by existing design, so on phones the Explorer is
    reached via the footer link or ?view=explorer.

## NOT frontend-only — needs a new registry/realm version (do NOT put in the
## website build batch; separate protocol work, tokens would need relaunch)

- Social links per token (X / Telegram / website) — registry has no fields
  for them; needs a v3 registry + new token template.
- Graduation to a real AMM pool (e.g. at 100 GNOT MC) — needs a new pool
  realm + liquidity migration logic.
- Limit orders / DCA — needs a new orders realm; the bonding curve is
  instant-only today.

## Already live (do NOT rebuild)

- Original: ticker pills, Top 4, Live Launches grid, token modal + chart +
  quotes, Buy/Sell via Adena, Activity feed, launch form + image upload,
  How-it-works, FAQ, deep links ?token=, copy link/path, creator-fee claim,
  keeper platform-fee line, token images.
- Batch 1 (8 Des ~17:08 WIB, dpl_CBbmPnneoPuHmbk7GXfRoncHjxfM): stats strip,
  trending/sort + % change, My Holdings, quick-buy presets, MC progress +
  MOON badge, per-token trade history in modal.

## Notes for the build batch

- Design: Caramel system (near-black, mint #73E0A9, periwinkle #5B68DF,
  blue→magenta gradient buttons, condensed uppercase display, monospace small
  text). Mobile 390px: zero horizontal overflow (scrollWidth == innerWidth).
- Data rules: full realm path for qeval; TextDecoder UTF-8 for qeval results;
  bech32 extraction /g1[0-9a-z]+/; Adena send "" for no send; never name a
  helper `adena`; wallet restore polls for late injection.
- Deploy with deploy/deploy-vercel.py; verify live with /tmp/check-xanpad.mjs
  (extend it with checks for the new features) — 24/24 pattern from batch 1.

package xanpad_pool_v2

import (
	"strings"
	"testing"

	"chain"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/uassert/v0"
	registry "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2"
	"gno.land/r/tests/vm/test20"
)

// test20 TST stands in for the launched GRC20 in these tests: the
// pool resolves its token through grc20reg by key, exactly as on
// chain. The pool's curve math is in whole tokens; the GRC20
// boundary converts whole <-> base units (x1,000,000).
//
// NOTE: never read the pool's GRC20 balance via TokenBalance(cur)
// in these tests. TokenBalance is a crossing function, and calling
// it without cross() after a helper's SetRealm substitutes the
// SetRealm (buyer) realm for cur, so it returns the BUYER's balance
// instead of the pool's. Read the ledger directly with
// test20.Token.BalanceOf(poolAddr()) (realm-independent).
const testTokenKey = "gno.land/r/tests/vm/test20.TST"

const poolPath = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_v2"

func poolAddr() address {
	return chain.PackageAddress(poolPath)
}

var (
	poolTestSetupDone bool
	poolAlice         address
)

// setupOnce funds the pool exactly once per test run: the full
// test20 supply (1e15 base units, as the token realm mints to the
// pool at deploy) and seed GNOT for sells. It does NOT register a
// token in the registry: the registry's keeper is the empty address
// in this test VM (its init sees an empty Previous realm), so
// RegisterToken cannot be called cross-package here. That path is
// covered by the registry's own suite (11/11) and by the e2e run
// against a real gnodev. The pool's init already self-registered as
// the trade pusher for TEST, and RecordTrade creates the token's
// stats entry lazily on the first push, so the push integration is
// fully exercised here via Stats() + RecentTrades().
func setupOnce(cur realm) {
	if poolTestSetupDone {
		return
	}
	poolTestSetupDone = true
	poolAlice = testutils.TestAddress("pool-alice")

	// Fund the pool with the full test20 supply, as the token realm
	// does at deploy (mint to the pool).
	if err := test20.PrivateLedger.Mint(poolAddr(), 1_000_000_000_000_000); err != nil {
		panic(err.Error())
	}
	// Seed GNOT so sells always have backing to draw on.
	testing.IssueCoins(poolAddr(), chain.Coins{{Denom: "ugnot", Amount: 100_000_000}})
}

// resetState resets the pool's own curve state per test. It does NOT
// reset the registry (which accumulates across tests) or the pool's
// test20/GNOT balances (which also accumulate — the pool keeps what
// buys bring in). Registry assertions are therefore delta-based.
func resetState() {
	tokenKey = testTokenKey
	creatorAddr = poolAlice
	poolGnot = 0
	tokenReserve = virtualTokens
	creatorFees = 0
	trades = 0
	volumeGnot = 0
	traders = make(map[address]bool)
}

func buyAs(cur realm, user address, amount, minOut int64) int64 {
	testing.IssueCoins(poolAddr(), chain.Coins{{Denom: "ugnot", Amount: amount}})
	testing.SetRealm(testing.NewUserRealm(user))
	testing.SetOriginSend(chain.Coins{{Denom: "ugnot", Amount: amount}})
	return Buy(cross(cur), minOut)
}

func approveTST(cur realm, user address, amount int64) {
	testing.SetRealm(testing.NewUserRealm(user))
	teller := test20.Token.RealmTeller(0, cur)
	if err := teller.Approve(0, cur, poolAddr(), amount); err != nil {
		panic(err.Error())
	}
}

func sellAs(cur realm, user address, amountInBase, minOut int64) int64 {
	testing.SetRealm(testing.NewUserRealm(user))
	testing.SetOriginSend(chain.Coins{})
	return Sell(cross(cur), amountInBase, minOut)
}

func claimCreatorAs(cur realm, user address) int64 {
	testing.SetRealm(testing.NewUserRealm(user))
	testing.SetOriginSend(chain.Coins{})
	return ClaimCreatorFees(cross(cur))
}

func TestBuy(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob")

	// Buy 1 GNOT: the proven v2 numbers.
	poolBalanceBefore := test20.Token.BalanceOf(poolAddr())
	tokensOut := buyAs(cur, bob, 1_000_000, 0)
	uassert.Equal(t, int64(31945788), tokensOut)
	// The buyer holds the tokens as real GRC20 base units.
	uassert.Equal(t, int64(31945788000000), test20.Token.BalanceOf(bob))
	uassert.Equal(t, int64(990000), PoolGnot())
	uassert.Equal(t, int64(968054212), TokenReserve())
	uassert.Equal(t, int64(32012), Price())
	uassert.Equal(t, int64(32012000), MarketCap())
	uassert.Equal(t, int64(5000), CreatorFees())
	uassert.Equal(t, int64(1), Trades())
	uassert.Equal(t, int64(1000000), VolumeGnot())
	// The pool paid out exactly the bought tokens from its supply.
	uassert.Equal(t, poolBalanceBefore-31945788000000, test20.Token.BalanceOf(poolAddr()))
}

func TestSell(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob2")

	buyAs(cur, bob, 1_000_000, 0)
	// Sell half the bought tokens (15,972,894 whole).
	approveTST(cur, bob, 15972894000000)
	netOut := sellAs(cur, bob, 15972894000000, 0)
	uassert.Equal(t, int64(498004), netOut)
	uassert.Equal(t, int64(15972894000000), test20.Token.BalanceOf(bob))
	uassert.Equal(t, int64(486966), PoolGnot())
	uassert.Equal(t, int64(984027106), TokenReserve())
	uassert.Equal(t, int64(30981), Price())
	uassert.Equal(t, int64(7515), CreatorFees())
	uassert.Equal(t, int64(2), Trades())
	// Volume counts the gross sell (503,034) on top of the buy.
	uassert.Equal(t, int64(1503034), VolumeGnot())
}

func TestRoundTrip(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob3")

	tokensOut := buyAs(cur, bob, 1_000_000, 0)
	approveTST(cur, bob, tokensOut*unit)
	netOut := sellAs(cur, bob, tokensOut*unit, 0)
	// The round trip costs exactly the two 1% fees: 1,000,000 -
	// 10,000 (buy fee) - 9,900 (sell fee on 989,999 gross) = 980,100.
	uassert.Equal(t, int64(980100), netOut)
	uassert.Equal(t, int64(0), test20.Token.BalanceOf(bob))
	// One ugnot of rounding dust stays in the pool (989,999 gross
	// out of 990,000 backing); the token reserve is whole again.
	uassert.Equal(t, int64(1), PoolGnot())
	uassert.Equal(t, int64(1000000000), TokenReserve())
}

func TestQuotes(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()

	tokensOut, fee := QuoteBuy(1_000_000)
	uassert.Equal(t, int64(31945788), tokensOut)
	uassert.Equal(t, int64(10000), fee)

	// QuoteSell before any trade: 1,000 whole tokens.
	gross, sfee, net := QuoteSell(1000 * unit)
	uassert.Equal(t, int64(29), gross)
	uassert.Equal(t, int64(0), sfee)
	uassert.Equal(t, int64(29), net)

	// QuoteSell after a 1 GNOT buy: selling half.
	bob := testutils.TestAddress("pool-bob4")
	buyAs(cur, bob, 1_000_000, 0)
	gross, sfee, net = QuoteSell(15972894 * unit)
	uassert.Equal(t, int64(503034), gross)
	uassert.Equal(t, int64(5030), sfee)
	uassert.Equal(t, int64(498004), net)
}

func TestBuyValidation(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob5")

	// Below the minimum buy.
	testing.IssueCoins(poolAddr(), chain.Coins{{Denom: "ugnot", Amount: 999}})
	testing.SetRealm(testing.NewUserRealm(bob))
	testing.SetOriginSend(chain.Coins{{Denom: "ugnot", Amount: 999}})
	uassert.AbortsWithMessage(t, cur, "buy between 1000 and 1000000000 ugnot (0.001-1000 GNOT)", func() {
		Buy(cross(cur), 0)
	})

	// No GNOT sent at all.
	testing.SetRealm(testing.NewUserRealm(bob))
	testing.SetOriginSend(chain.Coins{})
	uassert.AbortsWithMessage(t, cur, "send only ugnot", func() {
		Buy(cross(cur), 0)
	})

	// Slippage: minOut above the curve output.
	uassert.AbortsWithMessage(t, cur, "slippage: output below minOut", func() {
		buyAs(cur, bob, 1_000_000, 31945789)
	})
}

func TestSellValidation(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob6")

	buyAs(cur, bob, 1_000_000, 0)

	// Non-whole-token amount (1 base unit) is rejected.
	uassert.AbortsWithMessage(t, cur, "sell a whole-token amount (base units divisible by 1000000)", func() {
		sellAs(cur, bob, 1, 0)
	})

	// No approval: TransferFrom fails. (1,000,000 whole tokens is
	// within the pool backing, so the failure is the allowance.)
	uassert.AbortsWithMessage(t, cur, "insufficient allowance", func() {
		sellAs(cur, bob, 1000000000000, 0)
	})

	// Approval below the sell amount fails too.
	approveTST(cur, bob, 500000000000)
	uassert.AbortsWithMessage(t, cur, "insufficient allowance", func() {
		sellAs(cur, bob, 1000000000000, 0)
	})

	// A user with no tokens cannot sell even with an approval: the
	// balance check fires before the allowance check.
	carl := testutils.TestAddress("pool-carl6")
	approveTST(cur, carl, 1000000000000)
	uassert.AbortsWithMessage(t, cur, "insufficient balance", func() {
		sellAs(cur, carl, 1000000000000, 0)
	})
}

func TestClaimCreatorFees(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob7")

	buyAs(cur, bob, 1_000_000, 0)
	uassert.Equal(t, int64(5000), CreatorFees())

	// Non-creator cannot claim.
	uassert.AbortsWithMessage(t, cur, "only the token creator can claim creator fees", func() {
		claimCreatorAs(cur, bob)
	})

	// Creator claims exactly the accrued fees.
	claimed := claimCreatorAs(cur, poolAlice)
	uassert.Equal(t, int64(5000), claimed)
	uassert.Equal(t, int64(0), CreatorFees())

	// Second claim aborts (nothing left).
	uassert.AbortsWithMessage(t, cur, "no creator fees to claim", func() {
		claimCreatorAs(cur, poolAlice)
	})
}

func TestRegistryPush(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob8")

	// Capture the registry's accumulated state before this test's trades.
	tokensBefore, tradesBefore, volumeBefore, feesBefore := registry.Stats()
	platformBefore := registry.PlatformFees()

	buyAs(cur, bob, 1_000_000, 0)
	approveTST(cur, bob, 15972894000000)
	sellAs(cur, bob, 15972894000000, 0)

	// Registry totals moved by exactly this test's two trades.
	// (tokens stays 0: no token was registered via RegisterToken
	// in this test VM — see setupOnce. The stats entry for TEST is
	// created lazily by the first push.)
	tokensAfter, tradesAfter, volumeAfter, feesAfter := registry.Stats()
	uassert.Equal(t, tokensBefore, tokensAfter)
	uassert.Equal(t, tradesBefore+2, tradesAfter)
	uassert.Equal(t, volumeBefore+1503034, volumeAfter)
	uassert.Equal(t, feesBefore+15030, feesAfter) // 10,000 buy + 5,030 sell
	uassert.Equal(t, platformBefore+7515, registry.PlatformFees())

	// RecentTrades (newest first) starts with this test's sell.
	lines := strings.Split(registry.RecentTrades(), "\n")
	uassert.True(t, len(lines) >= 2, "trade feed must hold this test's trades")
	sell := strings.Split(lines[0], "|")
	uassert.Equal(t, 7, len(sell))
	uassert.Equal(t, bob.String(), sell[0])
	uassert.Equal(t, "TEST", sell[1])
	uassert.Equal(t, "sell", sell[2])
	uassert.Equal(t, "503034", sell[3])
	uassert.Equal(t, "15972894", sell[4])
	buy := strings.Split(lines[1], "|")
	uassert.Equal(t, "buy", buy[2])
	uassert.Equal(t, "1000000", buy[3])
	uassert.Equal(t, "31945788", buy[4])
}

func TestPoolInfo(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	bob := testutils.TestAddress("pool-bob9")

	price, mcap, pg, tr, trd, vol, cf := PoolInfo()
	uassert.Equal(t, int64(30000), price)
	uassert.Equal(t, int64(30000000), mcap)
	uassert.Equal(t, int64(0), pg)
	uassert.Equal(t, int64(1000000000), tr)
	uassert.Equal(t, int64(0), trd)
	uassert.Equal(t, int64(0), vol)
	uassert.Equal(t, int64(0), cf)

	buyAs(cur, bob, 1_000_000, 0)
	price, mcap, pg, tr, trd, vol, cf = PoolInfo()
	uassert.Equal(t, int64(32012), price)
	uassert.Equal(t, int64(32012000), mcap)
	uassert.Equal(t, int64(990000), pg)
	uassert.Equal(t, int64(968054212), tr)
	uassert.Equal(t, int64(1), trd)
	uassert.Equal(t, int64(1000000), vol)
	uassert.Equal(t, int64(5000), cf)

	uassert.Equal(t, "TEST", Symbol())
	uassert.Equal(t, testTokenKey, TokenKey())
	uassert.Equal(t, poolAlice, Creator())
	uassert.True(t, test20.Token.BalanceOf(poolAddr()) > 0, "pool must hold GRC20 supply")
}

func TestRender(cur realm, t *testing.T) {
	setupOnce(cur)
	resetState()
	out := Render("")
	uassert.True(t, strings.Contains(out, "Xanpad Pool — TEST"), "render names the pool")
	uassert.True(t, strings.Contains(out, "Price: 30000"), "render shows the launch price")
	uassert.True(t, strings.Contains(out, "Buy(minOut)"), "render documents Buy")
}

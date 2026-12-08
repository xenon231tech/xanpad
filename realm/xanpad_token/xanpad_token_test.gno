package xanpad_token

import (
	"strings"
	"testing"

	"chain"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/uassert/v0"
	"gno.land/r/nt/grc20reg/v0"
)

// The template's own defaults describe a test token (TEST) whose
// full supply is minted to the template pool path at deploy. The
// deployer substitutes the three marked lines per launch; these
// tests assert the template mechanics against the defaults.
func tokenAddr() address {
	return chain.PackageAddress("gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token")
}

func poolAddr() address {
	return chain.PackageAddress(poolPath)
}

func TestTokenMeta(cur realm, t *testing.T) {
	uassert.Equal(t, "Xanpad Test Token", Name())
	uassert.Equal(t, "TEST", Symbol())
	uassert.Equal(t, 6, Decimals())
	uassert.Equal(t, int64(1000000000000000), TotalSupply()) // 1e9 whole * 1e6
	uassert.Equal(t, int64(1000000000000000), TotalMinted())
	uassert.Equal(t, "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token.TEST", TokenKey)
	uassert.Equal(t, poolAddr(), PoolAddress())
}

func TestMintToPool(cur realm, t *testing.T) {
	// init minted the entire supply to the pool realm, so the pool
	// can sell it on the bonding curve.
	uassert.Equal(t, int64(1000000000000000), BalanceOf(poolAddr()))
	uassert.Equal(t, int64(0), BalanceOf(tokenAddr()))
	uassert.Equal(t, int64(0), BalanceOf(testutils.TestAddress("token-nobody")))
}

func TestTransfer(cur realm, t *testing.T) {
	alice := testutils.TestAddress("token-alice")
	bob := testutils.TestAddress("token-bob")

	// The pool sends 1,000,000 base units to alice (as the pool does
	// on a Buy, via the token's RealmTeller).
	testing.SetRealm(testing.NewUserRealm(poolAddr()))
	teller := Token.RealmTeller(0, cur)
	if err := teller.Transfer(0, cur, alice, 1_000_000); err != nil {
		panic(err.Error())
	}
	uassert.Equal(t, int64(1_000_000), BalanceOf(alice))
	uassert.Equal(t, int64(1000000000000000-1_000_000), BalanceOf(poolAddr()))

	// Alice transfers to bob via the public Transfer.
	testing.SetRealm(testing.NewUserRealm(alice))
	Transfer(cross(cur), bob, 400_000)
	uassert.Equal(t, int64(400_000), BalanceOf(bob))
	uassert.Equal(t, int64(600_000), BalanceOf(alice))

	// Overspend panics.
	uassert.AbortsWithMessage(t, cur, "insufficient balance", func() {
		Transfer(cross(cur), bob, 600_001)
	})
}

func TestApproveAndTransferFrom(cur realm, t *testing.T) {
	alice := testutils.TestAddress("token-alice2")
	bob := testutils.TestAddress("token-bob2")

	testing.SetRealm(testing.NewUserRealm(poolAddr()))
	teller := Token.RealmTeller(0, cur)
	if err := teller.Transfer(0, cur, alice, 1_000_000); err != nil {
		panic(err.Error())
	}

	// Alice approves bob (standing in for the pool) for 250,000.
	testing.SetRealm(testing.NewUserRealm(alice))
	Approve(cross(cur), bob, 250_000)
	uassert.Equal(t, int64(250_000), Allowance(alice, bob))

	// Bob pulls 250,000 from alice.
	testing.SetRealm(testing.NewUserRealm(bob))
	TransferFrom(cross(cur), alice, bob, 250_000)
	uassert.Equal(t, int64(250_000), BalanceOf(bob))
	uassert.Equal(t, int64(750_000), BalanceOf(alice))
	uassert.Equal(t, int64(0), Allowance(alice, bob))

	// No allowance left: further TransferFrom panics.
	uassert.AbortsWithMessage(t, cur, "insufficient allowance", func() {
		TransferFrom(cross(cur), alice, bob, 1)
	})
}

func TestNoFurtherMinting(cur realm, t *testing.T) {
	// The template has no mint entry point beyond init, so the
	// supply can never grow. Asserted here by the supply staying
	// fixed across a transfer.
	before := TotalSupply()
	alice := testutils.TestAddress("token-alice3")
	bob := testutils.TestAddress("token-bob3")
	testing.SetRealm(testing.NewUserRealm(poolAddr()))
	teller := Token.RealmTeller(0, cur)
	if err := teller.Transfer(0, cur, alice, 1_000_000); err != nil {
		panic(err.Error())
	}
	testing.SetRealm(testing.NewUserRealm(alice))
	Transfer(cross(cur), bob, 500_000)
	uassert.Equal(t, before, TotalSupply())
	uassert.Equal(t, int64(1000000000000000), TotalMinted())
}

func TestRegisteredInGRC20Reg(cur realm, t *testing.T) {
	// Regression test: the token MUST be registered in grc20reg at
	// deploy (init), because the pool realm resolves it via
	// grc20reg.MustGet(TokenKey). A template that forgets the
	// Register call passes every other test here yet makes every
	// Buy/Sell panic on-chain (proven in the local e2e, 2026-12-08).
	uassert.True(t, grc20reg.Get(TokenKey) != nil, "token is registered in grc20reg")
	got := grc20reg.MustGet(TokenKey)
	uassert.Equal(t, "TEST", got.GetSymbol())
	uassert.Equal(t, "Xanpad Test Token", got.GetName())
}

func TestRender(cur realm, t *testing.T) {
	out := Render("")
	uassert.True(t, strings.Contains(out, "Xanpad Test Token"), "render names the token")
	uassert.True(t, strings.Contains(out, "TEST"), "render shows the symbol")
	uassert.True(t, strings.Contains(out, "1,000,000,000"), "render shows the whole-token supply")
	uassert.True(t, !strings.Contains(out, "1000000000000000"), "render must not show raw base units")
}

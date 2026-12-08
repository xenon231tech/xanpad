#!/usr/bin/env python3
"""Xanpad v2 registry — local gnodev e2e (15 GNOT launch fee).

Same flow as the v3 e2e, against the v2 registry + v2 pool template:
setup (xanpad_registry_v2) -> RequestLaunch (15 GNOT) -> launch XAN
(xanpad_token_v2_xan + xanpad_pool_v2_xan) -> buy/sell -> claims.

Full launch flow through the real deployer script, against a bare
local gnodev (no realm pre-deployed):

  1. deployer `setup`  — addpkg xanpad_registry (signed by the
     premined local seller key; registry keeper = seller), verify
     TokenCount 0 / Stats zero / RecentTrades empty.
  2. RequestLaunch as the seller (15 GNOT creation fee).
  3. deployer `launch XAN` — renders the token+pool realms from the
     request, addpkg both, verifies the pool self-registration,
     RegisterToken, verifies TokenCount 1 and the full 1e15 base-unit
     supply in the pool.
  4. GRC20 checks on the token realm: Name/Symbol/Decimals/
     TotalSupply/BalanceOf readable, and a real Transfer moves base
     units between wallets.
  5. Buy 1 GNOT -> exactly 31,945,788 whole tokens; sell half ->
     net 498,004; the 1% fee split (5,000 creator / 5,000 platform
     on the buy, 2,515 / 2,515 on the sell) is verified via
     ClaimCreatorFees (7,515) and ClaimPlatformFees (15,007,515,
     including the 15,000,000 creation fee).
  6. Registry Stats / GetToken / RecentTrades verified against the
     exact expected numbers; gas per call measured.

No live-chain transaction anywhere: everything runs against the
local gnodev started by this script (chain id "dev").

Usage:
  1. Keys must exist (once):
       printf 'test1234\\ntest1234\\n' | gnokey add mkt-e2e-seller \\
         --insecure-password-stdin --nobackup
       printf 'test1234\\ntest1234\\n' | gnokey add mkt-e2e-buyer \\
         --insecure-password-stdin --nobackup
  2. Run from ~/workspace/gnome-tavern-xanpad:
       python3 e2e/run-e2e.py
  It starts gnodev itself (premining both e2e keys with 1,000,000
  GNOT), runs the deployer + calls, prints PASS/FAIL per check,
  and stops gnodev at the end.
"""
import base64
import importlib.util
import json
import os
import re
import subprocess
import time
import urllib.parse
import urllib.request

# The deployer's pkg_address (bech32 of sha256('pkgPath:'+path)[:20])
# is the one source of truth for a realm's address from its path.
_spec = importlib.util.spec_from_file_location(
    "deploy_xanpad_v2", f"{os.path.dirname(os.path.abspath(__file__))}/../deploy/deploy-xanpad-v2.py")
_deployer = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_deployer)
pkg_address = _deployer.pkg_address

WS = "/home/hatch/workspace/gnome-tavern-xanpad"
SELLER_KEY = "mkt-e2e-seller"
SELLER_ADDR = "g12flcwunuc2epwg6377esdamvj756wlgeu038nw"
BUYER_KEY = "mkt-e2e-buyer"
BUYER_ADDR = "g1vwsumkn0ztg2t7kuxhwu2vy38ce2k0fznn5xm3"
KEY_PASS = "test1234"
PASS_FILE = "/tmp/xanpad-e2e-pass"
RPC = "http://127.0.0.1:26657"
BASE = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r"
REGISTRY = f"{BASE}/xanpad_registry_v2"
SYM = "XAN"
TOKEN = f"{BASE}/xanpad_token_v2_xan"
POOL = f"{BASE}/xanpad_pool_v2_xan"
NAME = "Xanpad Coin"
DESC = "The first token on Xanpad."
IMAGE = "https://example.com/xan.png"

# Exact curve expectations (same math as the v2 launchpad, re-verified
# in the pool unit tests): buy 1 GNOT -> 31,945,788 whole tokens;
# sell half -> gross 503,034, fee 5,030, net 498,004.
BUY_IN = 1_000_000
BUY_OUT = 31_945_788
SELL_HALF_WHOLE = 15_972_894
SELL_HALF_BASE = SELL_HALF_WHOLE * 1_000_000
SELL_GROSS = 503_034
SELL_NET = 498_004
CREATOR_FEES = 7_515          # 5,000 (buy) + 2,515 (sell)
PLATFORM_FEES = 15_007_515     # 15,000,000 (creation) + 5,000 + 2,515
TOTAL_FEES = 15_015_030      # 15,000,000 (creation) + 10,000 + 5,030
TOTAL_VOLUME = 1_503_034      # 1,000,000 + 503,034


def qeval(expr):
    data = urllib.parse.quote(base64.b64encode(expr.encode()).decode())
    for _ in range(5):
        try:
            with urllib.request.urlopen(
                f"{RPC}/abci_query?path=vm/qeval&data={data}", timeout=30
            ) as r:
                j = json.load(r)
            resp = j["result"]["response"]
            if resp.get("ResponseBase", {}).get("Error"):
                return "ERR " + (resp["ResponseBase"].get("Log", "") or "")[:200]
            raw = resp["ResponseBase"]["Data"] if "ResponseBase" in resp else resp.get("Data")
            return base64.b64decode(raw).decode()
        except Exception:
            time.sleep(2)
    return "ERR rpc"


def bank_balance(addr):
    for _ in range(5):
        try:
            with urllib.request.urlopen(
                f"{RPC}/abci_query?path=bank/balances/{addr}", timeout=30
            ) as r:
                j = json.load(r)
            raw = j["result"]["response"]["ResponseBase"]["Data"]
            return base64.b64decode(raw).decode()
        except Exception:
            time.sleep(2)
    return "ERR rpc"


def ugnot_balance(addr):
    m = re.search(r"(\d+)ugnot", bank_balance(addr))
    return int(m.group(1)) if m else 0


def ints(s):
    # Matches both int64 returns ("(123 int64)") and plain int
    # returns such as Decimals() ("(6 int)").
    return [int(m) for m in re.findall(r"(-?\d+) int(?:64)?", s)]


def strs(s):
    return re.findall(r'"([^"]*)"', s)


def call(pkgpath, func, args, send="", key_addr=SELLER_ADDR,
         gas_wanted=30000000, gas_fee=30000):
    cmd = [
        "/home/hatch/go/bin/gnokey", "maketx", "call",
        "-pkgpath", pkgpath, "-func", func,
        "-gas-fee", f"{gas_fee}ugnot", "-gas-wanted", str(gas_wanted),
        "-send", send, "-chainid", "dev",
        "-remote", RPC, "-insecure-password-stdin", key_addr,
    ]
    for a in args:
        cmd += ["-args", a]
    p = subprocess.run(cmd, input=(KEY_PASS + "\n").encode(),
                       capture_output=True, timeout=120)
    out = (p.stdout + p.stderr).decode(errors="ignore")
    gas = None
    m = re.search(r"GAS USED:\s+(\d+)", out)
    if m:
        gas = int(m.group(1))
    cost = None
    m = re.search(r"TOTAL TX COST:\s+(\d+)ugnot", out)
    if m:
        cost = int(m.group(1))
    else:
        cost = gas_fee
    return p.returncode, out, gas, cost


def first_int(out):
    m = re.search(r"\((-?\d+) int64\)", out)
    return int(m.group(1)) if m else None


def first_str(out):
    m = re.search(r'\("([^"]*)" string\)', out)
    return m.group(1) if m else None


def unqeval(s):
    if s.startswith('("') and s.endswith('" string)'):
        s = s[2:-len('" string)')]
    return s.replace("\\n", "\n").replace('\\"', '"')


def check(name, got, want):
    ok = got == want
    print(f"  {'PASS' if ok else 'FAIL'} {name}: got {got}, want {want}")
    return ok


def run_deployer(args, timeout=600):
    env = dict(os.environ)
    env.update({
        "PATH": "/home/hatch/go/bin:/home/hatch/go1.25/bin:/usr/local/bin:/usr/bin:/bin",
        "HOME": "/home/hatch",
        "XANPAD_LOCAL": "1",
        "XANPAD_RPC": RPC,
        "XANPAD_KEY": SELLER_KEY,
        "XANPAD_SIGN_ADDR": SELLER_ADDR,
        "XANPAD_CHAINID": "dev",
        "XANPAD_PASS_FILE": PASS_FILE,
        "XANPAD_GNOKEY": "/home/hatch/go/bin/gnokey",
        "XANPAD_TXENCODE": f"{WS}/deploy/txencode",
    })
    p = subprocess.run(
        ["python3", f"{WS}/deploy/deploy-xanpad-v2.py"] + args,
        capture_output=True, timeout=timeout, cwd=WS, env=env)
    out = (p.stdout + p.stderr).decode(errors="ignore")
    print(out)
    return p.returncode, out


def main():
    print(f"seller {SELLER_ADDR}\nbuyer  {BUYER_ADDR}")
    # The deployer signs with the seller key; its password comes from
    # this throwaway file (test key, test password only).
    with open(PASS_FILE, "w") as f:
        f.write(KEY_PASS + "\n")
    os.chmod(PASS_FILE, 0o600)
    # Fresh logs: the deployer is resumable, but a stale log from a
    # previous run would skip steps that do not exist on this fresh
    # chain.
    for stale in (f"{WS}/deploy/deploy-log-setup-v2.json",
                  f"{WS}/deploy/deploy-log-launch-v2-xan.json"):
        if os.path.exists(stale):
            os.remove(stale)

    gnodev = subprocess.Popen(
        ["/home/hatch/go/bin/gnodev",
         "-add-account", f"{SELLER_ADDR}=1000000000000ugnot",
         "-add-account", f"{BUYER_ADDR}=1000000000000ugnot"],
        cwd=WS, stdout=open("/tmp/e2e-xanpad-gnodev.log", "w"),
        stderr=subprocess.STDOUT, env={
            "PATH": "/home/hatch/go/bin:/home/hatch/go1.25/bin:/usr/local/bin:/usr/bin:/bin",
            "HOME": "/home/hatch"})
    gas_used = {}
    try:
        for _ in range(30):
            try:
                with urllib.request.urlopen(f"{RPC}/status", timeout=5) as r:
                    if json.load(r)["result"]["sync_info"]["latest_block_height"] >= "1":
                        break
            except Exception:
                time.sleep(2)
        else:
            print("FAIL gnodev did not come up; see /tmp/e2e-xanpad-gnodev.log")
            return 1
        print("gnodev up")
        ok = True

        # 0. Deployer setup: registry addpkg + verify empty state.
        print("== deployer setup ==")
        rc, out = run_deployer(["setup"])
        ok &= check("deployer setup rc", rc, 0)
        ok &= check("deployer setup complete", "SETUP COMPLETE" in out, True)
        if rc != 0 or "SETUP COMPLETE" not in out:
            print("SETUP FAILED — stopping the e2e here (later steps "
                  "need the registry); see the deployer output above.")
            return 1
        ok &= check("registry keeper is the seller",
                    strs(qeval(f"{REGISTRY}.Keeper()")), [SELLER_ADDR])
        ok &= check("TokenCount starts at 0",
                    ints(qeval(f"{REGISTRY}.TokenCount()")), [0])
        ok &= check("Stats start at zero",
                    ints(qeval(f"{REGISTRY}.Stats()")), [0, 0, 0, 0])
        ok &= check("RecentTrades starts empty",
                    unqeval(qeval(f"{REGISTRY}.RecentTrades()")), "")
        ok &= check("RequestCount starts at 0",
                    ints(qeval(f"{REGISTRY}.RequestCount()")), [0])

        # 1. Seller files a launch request (15 GNOT creation fee).
        print("== request launch ==")
        rc, out, gas, _cost = call(REGISTRY, "RequestLaunch",
                            [NAME, SYM, DESC, IMAGE],
                            send="15000000ugnot")
        ok &= check("RequestLaunch rc", rc, 0)
        ok &= check("RequestLaunch returns symbol", first_str(out), SYM)
        gas_used["request"] = gas
        req = unqeval(qeval(f'{REGISTRY}.GetRequest("{SYM}")')).split("|")
        ok &= check("GetRequest fields",
                    req, [SYM, NAME, DESC, SELLER_ADDR, req[4], "pending", IMAGE])
        ok &= check("RequestCount is 1",
                    ints(qeval(f"{REGISTRY}.RequestCount()")), [1])
        # The 15 GNOT creation fee is in the registry's BALANCE now;
        # the PlatformFees() accounting only counts it at RegisterToken.
        ok &= check("creation fee sits in the registry balance",
                    ugnot_balance(pkg_address(REGISTRY)), 15000000)
        ok &= check("PlatformFees accounting still 0 before register",
                    ints(qeval(f"{REGISTRY}.PlatformFees()")), [0])

        # 2. Deployer fulfills the request: token + pool realms, register.
        print("== deployer launch XAN ==")
        rc, out = run_deployer(["launch", SYM])
        ok &= check("deployer launch rc", rc, 0)
        ok &= check("deployer launch complete", "LAUNCH COMPLETE" in out, True)
        if rc != 0 or "LAUNCH COMPLETE" not in out:
            print("LAUNCH FAILED — stopping the e2e here (later steps "
                  "need the token+pool); see the deployer output above.")
            return 1
        ok &= check("TokenCount is 1",
                    ints(qeval(f"{REGISTRY}.TokenCount()")), [1])
        tok = unqeval(qeval(f'{REGISTRY}.GetToken("{SYM}")')).split("|")
        ok &= check("GetToken symbol", tok[0], SYM)
        ok &= check("GetToken name", tok[1], NAME)
        ok &= check("GetToken description", tok[2], DESC)
        ok &= check("GetToken creator", tok[3], SELLER_ADDR)
        ok &= check("GetToken poolGnot", tok[5], "0")
        ok &= check("GetToken tokenReserve", tok[6], "1000000000")
        ok &= check("GetToken priceMicro", tok[7], "30000")
        ok &= check("GetToken marketCapUgnot", tok[8], "30000000")
        ok &= check("GetToken trades", tok[9], "0")
        ok &= check("GetToken volumeGnot", tok[10], "0")
        ok &= check("GetToken traders", tok[11], "0")
        ok &= check("GetToken creatorFees", tok[12], "0")
        ok &= check("GetToken priceHistory", tok[13], "30000")
        ok &= check("GetToken imageURL", tok[14], IMAGE)
        ok &= check("GetToken tokenPath", tok[15], TOKEN)
        ok &= check("GetToken poolPath", tok[16], POOL)
        ok &= check("CreatorOf", strs(qeval(f'{REGISTRY}.CreatorOf("{SYM}")')),
                    [SELLER_ADDR])

        # 3. The token is a real GRC20: metadata + supply in the pool.
        print("== GRC20 checks ==")
        pool_addr = strs(qeval(f'{REGISTRY}.PoolAddress("{SYM}")'))[0]
        ok &= check("PoolAddress is a g1 address",
                    pool_addr.startswith("g1"), True)
        ok &= check("token Name", strs(qeval(f"{TOKEN}.Name()")), [NAME])
        ok &= check("token Symbol", strs(qeval(f"{TOKEN}.Symbol()")), [SYM])
        ok &= check("token Decimals", ints(qeval(f"{TOKEN}.Decimals()")), [6])
        ok &= check("token TotalSupply (1e15 base units)",
                    ints(qeval(f"{TOKEN}.TotalSupply()")), [1000000000000000])
        ok &= check("pool holds the full supply",
                    ints(qeval(f'{TOKEN}.BalanceOf("{pool_addr}")')),
                    [1000000000000000])
        ok &= check("seller holds 0 before any trade",
                    ints(qeval(f'{TOKEN}.BalanceOf("{SELLER_ADDR}")')), [0])
        ok &= check("pool Symbol", strs(qeval(f"{POOL}.Symbol()")), [SYM])
        ok &= check("pool Creator is the requester",
                    strs(qeval(f"{POOL}.Creator()")), [SELLER_ADDR])
        ok &= check("pool Keeper is the deployer",
                    strs(qeval(f"{POOL}.Keeper()")), [SELLER_ADDR])

        # 4. Quotes match the curve before any trade.
        print("== quotes ==")
        q = ints(qeval(f"{POOL}.QuoteBuy(1000000)"))
        ok &= check("QuoteBuy 1 GNOT tokens", q[0], BUY_OUT)
        ok &= check("QuoteBuy 1 GNOT fee", q[1], 10000)
        # QuoteSell takes BASE units (like Sell): 1,000 whole tokens
        # = 1,000,000,000 base units. (QuoteSell(1000) would be 1000
        # base units = 0 whole tokens and panics.)
        q = ints(qeval(f"{POOL}.QuoteSell(1000000000)"))
        ok &= check("QuoteSell 1000 whole gross", q[0], 29)
        ok &= check("QuoteSell 1000 whole fee", q[1], 0)
        ok &= check("QuoteSell 1000 whole net", q[2], 29)

        # 5. Buyer buys 1 GNOT.
        print("== buy 1 GNOT ==")
        rc, out, gas, _cost = call(POOL, "Buy", ["0"], send="1000000ugnot",
                       key_addr=BUYER_ADDR)
        ok &= check("buy rc", rc, 0)
        if rc != 0:
            print("  BUY FAILED — gnokey output:\n", out[-1500:])
            print("  stopping the e2e here (later steps need the buy)")
            return 1
        ok &= check("buy tokens out (whole)", first_int(out), BUY_OUT)
        gas_used["buy"] = gas
        ok &= check("buyer GRC20 balance (base units)",
                    ints(qeval(f'{TOKEN}.BalanceOf("{BUYER_ADDR}")')),
                    [BUY_OUT * 1_000_000])
        ok &= check("pool GRC20 balance after buy",
                    ints(qeval(f'{TOKEN}.BalanceOf("{pool_addr}")')),
                    [968054212000000])
        ok &= check("pool Price after buy",
                    ints(qeval(f"{POOL}.Price()")), [32012])
        ok &= check("pool CreatorFees after buy",
                    ints(qeval(f"{POOL}.CreatorFees()")), [5000])
        ok &= check("pool Trades after buy",
                    ints(qeval(f"{POOL}.Trades()")), [1])
        ok &= check("pool VolumeGnot after buy",
                    ints(qeval(f"{POOL}.VolumeGnot()")), [1000000])
        info = ints(qeval(f"{POOL}.PoolInfo()"))
        ok &= check("PoolInfo after buy",
                    info, [32012, 32012000, 990000, 968054212, 1, 1000000, 5000])
        tok = unqeval(qeval(f'{REGISTRY}.GetToken("{SYM}")')).split("|")
        ok &= check("registry poolGnot after buy", tok[5], "990000")
        ok &= check("registry tokenReserve after buy", tok[6], "968054212")
        ok &= check("registry priceMicro after buy", tok[7], "32012")
        ok &= check("registry marketCap after buy", tok[8], "32012000")
        ok &= check("registry trades after buy", tok[9], "1")
        ok &= check("registry volume after buy", tok[10], "1000000")
        ok &= check("registry traders after buy", tok[11], "1")
        ok &= check("registry creatorFees after buy", tok[12], "5000")
        ok &= check("registry priceHistory after buy", tok[13], "30000,32012")
        ok &= check("Stats after buy",
                    ints(qeval(f"{REGISTRY}.Stats()")), [1, 1, 1000000, 15010000])  # 15M creation + 10k buy fee
        rt = unqeval(qeval(f"{REGISTRY}.RecentTrades()")).strip().split("\n")
        ok &= check("RecentTrades lines after buy", len(rt), 1)
        ok &= check("RecentTrades[0] is the buy",
                    rt[0].split("|")[1:6],
                    [SYM, "buy", "1000000", str(BUY_OUT), "32012"])
        ok &= check("RecentTrades[0] trader is buyer",
                    rt[0].split("|")[0], BUYER_ADDR)

        # 6. Buyer approves the pool, then sells half.
        print("== approve + sell half ==")
        rc, out, gas, _cost = call(TOKEN, "Approve", [pool_addr, "1000000000000000"],
                       key_addr=BUYER_ADDR)
        ok &= check("Approve rc", rc, 0)
        gas_used["approve"] = gas
        ok &= check("Allowance buyer->pool",
                    ints(qeval(f'{TOKEN}.Allowance("{BUYER_ADDR}", "{pool_addr}")')),
                    [1000000000000000])
        rc, out, gas, _cost = call(POOL, "Sell", [str(SELL_HALF_BASE), "0"],
                       key_addr=BUYER_ADDR)
        ok &= check("sell rc", rc, 0)
        if rc != 0:
            print("  SELL FAILED — gnokey output:\n", out[-1500:])
            print("  stopping the e2e here (later steps need the sell)")
            return 1
        ok &= check("sell net out", first_int(out), SELL_NET)
        gas_used["sell"] = gas
        ok &= check("buyer GRC20 balance after sell",
                    ints(qeval(f'{TOKEN}.BalanceOf("{BUYER_ADDR}")')),
                    [SELL_HALF_BASE])
        ok &= check("pool CreatorFees after sell",
                    ints(qeval(f"{POOL}.CreatorFees()")), [CREATOR_FEES])
        ok &= check("pool Trades after sell",
                    ints(qeval(f"{POOL}.Trades()")), [2])
        ok &= check("pool VolumeGnot after sell",
                    ints(qeval(f"{POOL}.VolumeGnot()")), [TOTAL_VOLUME])
        ok &= check("Stats after sell",
                    ints(qeval(f"{REGISTRY}.Stats()")),
                    [1, 2, TOTAL_VOLUME, TOTAL_FEES])
        rt = unqeval(qeval(f"{REGISTRY}.RecentTrades()")).strip().split("\n")
        ok &= check("RecentTrades lines after sell", len(rt), 2)
        ok &= check("RecentTrades[0] is the sell (newest first)",
                    rt[0].split("|")[1:6],
                    [SYM, "sell", str(SELL_GROSS), str(SELL_HALF_WHOLE), "30981"])
        ok &= check("RecentTrades[1] is the buy",
                    rt[1].split("|")[1:6],
                    [SYM, "buy", "1000000", str(BUY_OUT), "32012"])
        tok = unqeval(qeval(f'{REGISTRY}.GetToken("{SYM}")')).split("|")
        ok &= check("registry priceHistory after sell",
                    tok[13], "30000,32012,30981")

        # 7. A real GRC20 Transfer moves base units between wallets.
        print("== GRC20 transfer ==")
        rc, out, gas, _cost = call(TOKEN, "Transfer", [SELLER_ADDR, "1000000"],
                       key_addr=BUYER_ADDR)
        ok &= check("Transfer rc", rc, 0)
        gas_used["transfer"] = gas
        ok &= check("seller GRC20 balance after transfer",
                    ints(qeval(f'{TOKEN}.BalanceOf("{SELLER_ADDR}")')), [1000000])
        ok &= check("buyer GRC20 balance after transfer",
                    ints(qeval(f'{TOKEN}.BalanceOf("{BUYER_ADDR}")')),
                    [SELL_HALF_BASE - 1000000])

        # 8. Creator claims creator fees: exactly 7,515.
        print("== claim creator fees ==")
        before = ugnot_balance(SELLER_ADDR)
        rc, out, gas, cost = call(POOL, "ClaimCreatorFees", [])
        ok &= check("claim creator rc", rc, 0)
        ok &= check("claim creator amount", first_int(out), CREATOR_FEES)
        ok &= check("seller delta (+7,515 - tx cost)",
                    ugnot_balance(SELLER_ADDR) - before, CREATOR_FEES - cost)
        ok &= check("pool CreatorFees now 0",
                    ints(qeval(f"{POOL}.CreatorFees()")), [0])
        gas_used["claim-creator"] = gas

        # 9. Keeper claims platform fees: exactly 15,007,515 (creation +
        #    both trade platform halves).
        print("== claim platform fees ==")
        before = ugnot_balance(SELLER_ADDR)
        rc, out, gas, cost = call(REGISTRY, "ClaimPlatformFees", [])
        ok &= check("claim platform rc", rc, 0)
        ok &= check("claim platform amount", first_int(out), PLATFORM_FEES)
        ok &= check("seller delta (+17,515 - tx cost)",
                    ugnot_balance(SELLER_ADDR) - before, PLATFORM_FEES - cost)
        ok &= check("registry PlatformFees now 0",
                    ints(qeval(f"{REGISTRY}.PlatformFees()")), [0])
        gas_used["claim-platform"] = gas

        # 10. Final state.
        print("== final state ==")
        ok &= check("Stats final",
                    ints(qeval(f"{REGISTRY}.Stats()")),
                    [1, 2, TOTAL_VOLUME, TOTAL_FEES])
        lines = unqeval(qeval(f"{REGISTRY}.ListTokens()")).strip().split("\n")
        ok &= check("ListTokens lines", len(lines), 1)
        ok &= check("ListTokens[0] symbol", lines[0].split("|")[0], SYM)
        ok &= check("ListTokens[0] imageURL", lines[0].split("|")[14], IMAGE)

        print("== gas used ==")
        for k, v in gas_used.items():
            print(f"  {k}: {v}")
        print("ALL PASS" if ok else "SOME CHECKS FAILED")
        return 0 if ok else 1
    finally:
        gnodev.terminate()
        try:
            gnodev.wait(timeout=10)
        except Exception:
            gnodev.kill()


if __name__ == "__main__":
    raise SystemExit(main())

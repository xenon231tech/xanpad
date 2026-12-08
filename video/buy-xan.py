#!/usr/bin/env python3
"""Real 1-GNOT buy of XAN on Onyx for the Xanpad demo video.

Uses the proven offline flow from deploy/deploy-xanpad-v2.py
(maketx -broadcast=false -> sign in place -> amino-encode ->
broadcast once). Testnet play money only. One trade, no sell.
"""
import importlib.util
import json
import sys

WS = "/home/hatch/workspace/gnome-tavern-xanpad"
spec = importlib.util.spec_from_file_location(
    "dxv2", f"{WS}/deploy/deploy-xanpad-v2.py")
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

POOL = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_v2_xan"
AMOUNT_IN = 1_000_000          # 1 GNOT
MIN_OUT = 31_000_000           # whole tokens; live QuoteBuy says 31,945,788
GAS_WANTED = 20_000_000        # README frontend budget for buy

d.LOG = []
d.LOG_FILE = f"{WS}/video/buy-xan-log.json"

print("balance before:", d.get_balance(), "ugnot; seq:", d.get_sequence(), flush=True)
print("QuoteBuy(1 GNOT):", d.qeval(f"{POOL}.QuoteBuy(1000000)"), flush=True)

cmd = [d.GNOKEY, "maketx", "call", d.KEY, "-pkgpath", POOL, "-func", "Buy",
       "-args", str(MIN_OUT), "-send", f"{AMOUNT_IN}ugnot",
       "-gas-wanted", str(GAS_WANTED), "-gas-fee", f"{GAS_WANTED // 1000}ugnot",
       "-max-deposit", "1000000ugnot", "-chainid", d.CHAINID, "-broadcast=false"]
entry = d.run_tx("buy-xan-1gnot", cmd, GAS_WANTED)
print("BUY RESULT:", json.dumps(entry, indent=2), flush=True)

print("--- verification ---", flush=True)
print("GetToken XAN:", d.qeval(
    "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2.GetToken(\"XAN\")"), flush=True)
print("Stats:", d.qeval(
    "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2.Stats()"), flush=True)
print("RecentTrades:", d.qeval(
    "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2.RecentTrades()"), flush=True)
print("Hunter XAN balance (base units):", d.qeval(
    "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token_v2_xan.BalanceOf(\"g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r\")"), flush=True)
print("balance after:", d.get_balance(), "ugnot; seq:", d.get_sequence(), flush=True)

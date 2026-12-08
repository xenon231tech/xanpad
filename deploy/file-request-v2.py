#!/usr/bin/env python3
"""File a Xanpad v2 launch request from the hunting wallet (key tavern).

The website's launch form is the normal path, but this environment can
only sign with the hunting wallet — so v2 relaunches are filed here.
Creator = the hunting wallet (g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r),
NOT the user's Adena. Creator fees accrue to the hunting wallet and are
claimable via gnokey; the website's "Claim creator fees" button will not
show for the user's Adena.

Usage: python3 deploy/file-request-v2.py SYMBOL NAME DESCRIPTION IMAGEURL
  The 15 GNOT creation fee is sent with the call. Resume-safe: a label
  already recorded with code 0 in deploy-log-request-v2-<sym>.json is
  skipped on re-run.
"""
import importlib.util
import os
import sys

_spec = importlib.util.spec_from_file_location(
    "deploy_xanpad_v2",
    f"{os.path.dirname(os.path.abspath(__file__))}/deploy-xanpad-v2.py")
_d = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_d)

CREATE_FEE = 15_000_000


def main():
    if len(sys.argv) != 5:
        print("usage: file-request-v2.py SYMBOL NAME DESCRIPTION IMAGEURL")
        sys.exit(2)
    sym = sys.argv[1].upper()
    slow = sym.lower()
    name, desc, image = sys.argv[2], sys.argv[3], sys.argv[4]
    done = _d.load_log(f"{_d.DEPLOY_DIR}/deploy-log-request-v2-{slow}.json")
    print("balance before:", _d.get_balance(), "ugnot; seq:", _d.get_sequence(), flush=True)
    label = f"01-request-v2-{slow}"
    if label in done:
        print(f"[{label}] already done, skipping", flush=True)
    else:
        cmd = [_d.GNOKEY, "maketx", "call", _d.KEY, "-pkgpath", _d.REGISTRY,
               "-func", "RequestLaunch",
               "-gas-wanted", "30000000", "-gas-fee", "30000ugnot",
               "-send", f"{CREATE_FEE}ugnot",
               "-max-deposit", "1000000ugnot", "-chainid", _d.CHAINID,
               "-broadcast=false",
               "-args", name, "-args", sym, "-args", desc, "-args", image]
        _d.run_tx(label, cmd, 30000000)
    req = _d.qeval(f'{_d.REGISTRY}.GetRequest("{sym}")').strip()
    print("GetRequest:", req)
    if sym not in req or "pending" not in req:
        print("  UNEXPECTED: request is not pending after filing")
        sys.exit(1)
    print("RequestCount:", _d.qeval(f"{_d.REGISTRY}.RequestCount()").strip())
    print("balance after:", _d.get_balance(), "ugnot; seq:", _d.get_sequence(), flush=True)
    _d.dump_log()
    print(f"REQUEST FILED — {sym} is pending in the v2 registry")


if __name__ == "__main__":
    main()

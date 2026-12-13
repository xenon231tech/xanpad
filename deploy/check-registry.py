#!/usr/bin/env python3
"""Xanpad auto-launcher registry check (qeval via public RPC).

Usage: python3 check-registry.py
Prints ListRequests, RequestCount, TokenCount, Stats.
Exit 0 when all queries answered; 1 when ListRequests could not be read.
"""
import base64
import json
import sys
import time
import urllib.parse
import urllib.request

RPC = "https://rpc.latest.testnets.gno.land:443"
REGISTRY = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2"


def qeval(expr):
    data = urllib.parse.quote(base64.b64encode(expr.encode()).decode())
    for attempt in range(3):
        try:
            with urllib.request.urlopen(
                f"{RPC}/abci_query?path=vm/qeval&data={data}", timeout=30
            ) as r:
                j = json.load(r)
            resp = j["result"]["response"]
            rb = resp.get("ResponseBase", resp)
            raw = rb.get("Data") or resp.get("Data")
            return base64.b64decode(raw).decode().replace("\n", " ")
        except Exception as e:
            if attempt == 2:
                return f"ERR rpc ({e})"
            time.sleep(2)


def main():
    lr = qeval(f"{REGISTRY}.ListRequests()")
    rc = qeval(f"{REGISTRY}.RequestCount()")
    tc = qeval(f"{REGISTRY}.TokenCount()")
    st = qeval(f"{REGISTRY}.Stats()")
    print("ListRequests:", repr(lr))
    print("RequestCount:", repr(rc))
    print("TokenCount:", repr(tc))
    print("Stats:", repr(st))
    pending = []
    if lr and not lr.startswith("ERR"):
        for row in lr.split(";"):
            row = row.strip()
            if not row:
                continue
            parts = row.split("|")
            if len(parts) >= 6 and parts[5].strip() == "pending":
                pending.append(parts[0].strip())
    print("Pending symbols:", pending)
    return 0 if not lr.startswith("ERR") else 1


if __name__ == "__main__":
    sys.exit(main())

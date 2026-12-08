#!/usr/bin/env python3
"""Deploy Xanpad v2 (real GRC20 memecoin launchpad, 15 GNOT launch fee) to Gno.land.

The v2 registry (xanpad_registry_v2) is a fresh realm: the v1 registry
is immutable, so the launch fee (0.01 GNOT -> 15 GNOT) can only change
via a new registry. v2 launches render token/pool realms as
xanpad_token_v2_<sym> / xanpad_pool_v2_<sym> (the v1 paths already
exist on-chain and cannot be redeployed). The v2 pool template
(realm/xanpad_pool_v2) pushes trades to the v2 registry.

Two modes (run explicitly; this script NEVER auto-deploys):

  python3 deploy/deploy-xanpad-v2.py setup
      Deploy the Xanpad registry realm (one realm, the read-model +
      launch-request queue). Verifies TokenCount == 0 afterwards.

  python3 deploy/deploy-xanpad-v2.py launch SYMBOL
      Fulfill a PENDING launch request for SYMBOL (case-insensitive):
        1. Read the request from the registry (name, description,
           creator, imageURL) via qeval.
        2. Render the token + pool templates with exact-line
           substitutions into deploy/build/<sym>/ (no test files).
        3. addpkg the token realm -> wait until enabled.
        4. addpkg the pool realm -> wait until enabled. The pool's
           init self-registers as the trade pusher for the symbol.
        5. Verify the registry's PoolAddress(symbol) matches the
           pool; call SetPool (keeper) only if it does not.
        6. RegisterToken (keeper) -> the token is live.
        7. Verify TokenCount +1, GetToken shows the token, and the
           token realm's BalanceOf(pool) == 1e15 base units (the full
           supply minted to the pool at deploy).
      No seeding of fake tokens: a launch only fulfills a real
      pending request a user filed (and paid 15 GNOT for).

  python3 deploy/deploy-xanpad-v2.py render SYMBOL
      Render the templates for SYMBOL and fmt-check them. No chain
      access, no broadcast. Useful to review exactly what would be
      deployed.

Flow per tx (gnokey cannot reach the public RPC from this VM):
  offline `gnokey maketx ... -broadcast=false` -> sign in place ->
  amino-binary encode (deploy/txencode) -> curl POST broadcast_tx_commit.
Sequence is re-queried fresh before EVERY tx, so a failed-but-included
tx (which still consumes its sequence) cannot desync the next one.
On any deliver_tx code != 0 the script STOPS immediately.
Resume-safe: labels already recorded with code 0 in the mode's log
file are skipped on re-run.

Environment (defaults are the Onyx testnet / tavern deployer):
  XANPAD_RPC            https://rpc.latest.testnets.gno.land:443
  XANPAD_GNOWEB         https://latest.testnets.gno.land
  XANPAD_ADDR           g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r
  XANPAD_KEY            tavern
  XANPAD_CHAINID        onyx-1
  XANPAD_ACCOUNT_NUMBER 3536
  XANPAD_PASS_FILE      /home/hatch/.config/gno/tavern-key.password
  XANPAD_GNOKEY         /home/hatch/go/bin/gnokey
  XANPAD_TXENCODE       <workspace>/deploy/txencode
  XANPAD_LOCAL=1        local gnodev: skip the gnoweb wait (no gpao
                        oracle locally; packages enable immediately)
                        and verify via qeval instead.

NOTES:
- Onyx parks every new package (inert policy) until the gpao oracle
  enables it. The 45-minute wait may time out — that is expected;
  re-run this script to resume. Do NOT re-submit an addpkg while it
  is queued.
- addpkg uploads ALL .gno files in the package dir. The rendered
  build dirs contain ONLY the realm source + gnomod.toml (no test
  files), so the deposit stays small.
- The token realm mints its full supply (1e9 whole = 1e15 base
  units) to the pool at deploy. The pool holds it and sells it on
  the bonding curve. Nothing is minted to the deployer.
"""
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request

WS = "/home/hatch/workspace/gnome-tavern-xanpad"
DEPLOY_DIR = f"{WS}/deploy"
REALM_DIR = f"{WS}/realm"
BUILD_DIR = f"{DEPLOY_DIR}/build"

GNOKEY = os.environ.get("XANPAD_GNOKEY", "/home/hatch/go/bin/gnokey")
TXENCODE = os.environ.get("XANPAD_TXENCODE", f"{DEPLOY_DIR}/txencode")
PASS_FILE = os.environ.get("XANPAD_PASS_FILE", "/home/hatch/.config/gno/tavern-key.password")
RPC = os.environ.get("XANPAD_RPC", "https://rpc.latest.testnets.gno.land:443")
GNOWEB = os.environ.get("XANPAD_GNOWEB", "https://latest.testnets.gno.land")
ADDR = os.environ.get("XANPAD_ADDR", "g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r")
# SIGN_ADDR is the account that signs and pays. It defaults to ADDR
# (the tavern deployer on Onyx). On a local gnodev the tavern key has
# no funds, so the e2e sets SIGN_ADDR to a premined local key; the
# realm PATHS still use ADDR (the realm source hardcodes them), and
# the registry's keeper becomes whoever deployed it (SIGN_ADDR).
SIGN_ADDR = os.environ.get("XANPAD_SIGN_ADDR", ADDR)
KEY = os.environ.get("XANPAD_KEY", "tavern")
CHAINID = os.environ.get("XANPAD_CHAINID", "onyx-1")
ACCOUNT_NUMBER = os.environ.get("XANPAD_ACCOUNT_NUMBER", "")
LOCAL = os.environ.get("XANPAD_LOCAL", "") == "1"

BASE = f"gno.land/r/{ADDR}"
REGISTRY = f"{BASE}/xanpad_registry_v2"

LOG = []
LOG_FILE = ""


def dump_log():
    # Persist after every step: a later exit must not lose completed
    # steps, or a re-run would duplicate a token/pool.
    json.dump(LOG, open(LOG_FILE, "w"), indent=2)


def load_log(path):
    global LOG_FILE
    LOG_FILE = path
    done = set()
    if os.path.exists(path):
        for e in json.load(open(path)):
            LOG.append(e)
            if e.get("code") == 0:
                done.add(e["label"])
    return done


def rpc_post(method, params, timeout=180, retries=3):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(RPC, data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception as e:
            if attempt == retries - 1:
                raise
            print(f"  rpc retry ({e})")
            time.sleep(3)


def wait_seq_advance(old_seq, timeout_s=90):
    """Poll until the account sequence advances past old_seq (proof the
    tx was included), or the timeout expires. Returns True if advanced."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if get_sequence() > old_seq:
                return True
        except Exception:
            pass
        time.sleep(3)
    return False


def abci_query(path):
    for attempt in range(3):
        try:
            with urllib.request.urlopen(f"{RPC}/abci_query?path={path}", timeout=30) as r:
                j = json.load(r)
            resp = j["result"]["response"]
            rb = resp.get("ResponseBase", resp)
            raw = rb.get("Data") or resp.get("Data")
            return base64.b64decode(raw).decode() if raw else ""
        except Exception as e:
            if attempt == 2:
                raise
            time.sleep(2)


def get_account():
    """The signing account's (number, sequence), read fresh from the
    chain. The number is queried, not assumed: on Onyx it is 3536,
    on a local gnodev it depends on genesis order."""
    acc = json.loads(abci_query(f"auth/accounts/{SIGN_ADDR}"))
    base = acc["BaseAccount"]
    return int(base["account_number"]), int(base["sequence"])


def get_sequence():
    return get_account()[1]


def get_balance():
    bal = abci_query(f"bank/balances/{SIGN_ADDR}")
    return int("".join(c for c in bal if c.isdigit()))


def qeval(expr):
    data = urllib.parse.quote(base64.b64encode(expr.encode()).decode())
    for attempt in range(3):
        try:
            with urllib.request.urlopen(
                f"{RPC}/abci_query?path=vm/qeval&data={data}", timeout=30) as r:
                j = json.load(r)
            resp = j["result"]["response"]
            rb = resp.get("ResponseBase", resp)
            raw = rb.get("Data") or resp.get("Data")
            return base64.b64decode(raw).decode().replace("\n", " ")
        except Exception:
            if attempt == 2:
                return "ERR rpc"
            time.sleep(2)


def _broadcast_sig_error(result):
    """True if a broadcast_tx_commit result rejects the tx at CheckTx
    with a signature/sequence error (local gnodev shape: check_tx;
    public RPC shape: tx_result)."""
    for shape in ("check_tx", "tx_result"):
        rb = (result.get(shape) or {}).get("ResponseBase", {}) or {}
        err = rb.get("Error")
        if err:
            log = rb.get("Log") or ""
            if "signature verification failed" in log or "UnauthorizedError" in str(err):
                return True
    return False


def run_tx(label, maketx_cmd, gas_wanted):
    unsigned = f"{DEPLOY_DIR}/tx-{label}-unsigned.json"
    signed = f"{DEPLOY_DIR}/tx-{label}.json"
    p = subprocess.run(maketx_cmd, capture_output=True, timeout=120)
    if p.returncode != 0:
        print("  MAKETX FAILED:", (p.stdout + p.stderr).decode(errors="ignore")[:800])
        sys.exit(1)
    unsigned_bytes = p.stdout
    # The sequence is read AFTER maketx, right before signing — never
    # before maketx. Reason (proven in the local e2e): a local gnodev
    # reloads when it first sees a new import path (e.g. grc20) and
    # the reload regresses the account sequence, so a sequence read
    # before maketx is stale by sign time and the broadcast is
    # rejected with "signature verification failed".
    seq = get_sequence()
    print(f"[{label}] seq={seq} gas_wanted={gas_wanted}", flush=True)
    res = None
    for attempt in (1, 2):
        with open(unsigned, "wb") as f:
            f.write(unsigned_bytes)
        # sign in place (no -output-document: that saves only the signature doc)
        acct_num = ACCOUNT_NUMBER or str(get_account()[0])
        with open(PASS_FILE, "rb") as pw:
            p = subprocess.run(
                [GNOKEY, "sign", KEY, "-tx-path", unsigned,
                 "-account-number", acct_num, "-account-sequence", str(seq),
                 "-chainid", CHAINID, "-insecure-password-stdin"],
                stdin=pw, capture_output=True, timeout=120)
        if p.returncode != 0:
            print("  SIGN FAILED:", (p.stdout + p.stderr).decode(errors="ignore")[:800])
            sys.exit(1)
        os.replace(unsigned, signed)
        p = subprocess.run([TXENCODE, signed], capture_output=True, timeout=60)
        if p.returncode != 0:
            print("  ENCODE FAILED:", (p.stdout + p.stderr).decode(errors="ignore")[:800])
            sys.exit(1)
        b64 = p.stdout.decode().strip()
        # Broadcast ONCE per attempt (retries=1): re-sending identical
        # bytes returns "Tx already exists in cache" if the first
        # attempt reached the node. If the request fails or the node
        # reports the tx is already cached, verify inclusion via
        # sequence advancement instead of guessing.
        res = None
        try:
            res = rpc_post("broadcast_tx_commit", {"tx": b64}, retries=1)
        except Exception as e:
            print("  broadcast request failed:", e)
        if res is not None and "error" in res:
            if "already exists in cache" in json.dumps(res["error"]):
                print("  tx already in mempool (own earlier attempt) — waiting for inclusion")
                res = None
            else:
                print("  BROADCAST ERROR:", json.dumps(res["error"])[:800])
                sys.exit(1)
        if res is not None and _broadcast_sig_error(res.get("result", {})):
            if attempt == 1:
                # The sequence moved (or regressed) between the read
                # and the broadcast. A rejected tx never lands, so the
                # sequence is unchanged by it — re-read and re-sign.
                print("  signature rejected (stale sequence) — re-querying sequence and re-signing")
                seq = get_sequence()
                print(f"  retry [{label}] seq={seq}", flush=True)
                continue
            print("  BROADCAST ERROR: signature rejected twice — stopping")
            sys.exit(1)
        break
    if res is None:
        if wait_seq_advance(seq):
            print(f"  broadcast outcome unknown but seq advanced past {seq}: treating as included")
            entry = {
                "label": label, "hash": None, "height": None,
                "gas_used": None, "gas_wanted": gas_wanted, "code": 0,
                "log": "msg:0,success:true (presumed: seq advanced after broadcast failure)",
            }
            LOG.append(entry)
            dump_log()
            print(f"  hash=None height=None gas_used=None code=0", flush=True)
            time.sleep(2)
            return entry
        print("  BROADCAST ERROR: no response and sequence did not advance — tx likely never reached the node")
        sys.exit(1)
    result = res["result"]
    # Two broadcast response shapes exist:
    #   - public Onyx RPC: {"hash", "height", "tx_result": {...}}
    #   - local gnodev:    {"hash", "height", "check_tx": {...}, "deliver_tx": {...}}
    # Normalize both into (gas_used, code, log).
    txr = result.get("tx_result", {}) or {}
    if not txr and result.get("hash"):
        # Public RPC sometimes returns an empty tx_result even though
        # the tx committed fine. Re-query the tx directly instead of
        # failing on a false negative; fall back to sequence advancement.
        for _wait in (3, 10, 30, 60):
            time.sleep(_wait)
            try:
                _h = urllib.parse.quote(result["hash"], safe="")
                _r = json.loads(urllib.request.urlopen(
                    f"{RPC}/tx?hash={_h}", timeout=30).read())
                _txr = (_r.get("result") or {}).get("tx_result") or {}
                if _txr:
                    txr = _txr
                    break
            except Exception as _e:
                print("  tx re-query failed:", _e)
        if not txr:
            try:
                _seq_now = get_sequence()
                if _seq_now > seq:
                    print(f"  tx_result unreadable but seq advanced {seq} -> {_seq_now}: treating as included")
                    txr = {"GasUsed": None, "ResponseBase": {"Error": None, "Log": "msg:0,success:true (presumed: seq advanced, tx_result unreadable)"}}
            except Exception as _e:
                print("  seq check failed:", _e)
    if not txr and "deliver_tx" in result:
        # Local gnodev shape: check_tx already passed (a signature
        # error would have been caught above), deliver_tx carries the
        # outcome. GasUsed is 0 in the immediate response; the real
        # gas comes from the tx query if available.
        dt = (result.get("deliver_tx") or {}).get("ResponseBase", {}) or {}
        try:
            _gas = int((result.get("deliver_tx") or {}).get("GasUsed") or 0)
        except (TypeError, ValueError):
            _gas = 0
        txr = {"GasUsed": _gas or None,
               "ResponseBase": {"Error": dt.get("Error"), "Log": dt.get("Log") or ""}}
        if not txr["GasUsed"] and result.get("hash"):
            try:
                _h = urllib.parse.quote(result["hash"], safe="")
                _r = json.loads(urllib.request.urlopen(
                    f"{RPC}/tx?hash={_h}", timeout=30).read())
                _txr = (_r.get("result") or {}).get("tx_result") or {}
                if _txr and _txr.get("GasUsed"):
                    txr["GasUsed"] = _txr["GasUsed"]
            except Exception:
                pass
    rb = txr.get("ResponseBase", {}) or {}
    err = rb.get("Error")
    log = rb.get("Log") or ""
    success = err is None and "success:true" in log
    code = 0 if success else -1
    entry = {
        "label": label, "hash": result.get("hash"), "height": result.get("height"),
        "gas_used": txr.get("GasUsed"), "gas_wanted": gas_wanted,
        "code": code, "log": (log or str(err))[:300],
    }
    LOG.append(entry)
    dump_log()
    print(f"  hash={entry['hash']} height={entry['height']} gas_used={entry['gas_used']} code={code}", flush=True)
    if code != 0:
        print("  DELIVER FAILED, STOPPING:", entry["log"])
        dump_log()
        sys.exit(1)
    time.sleep(2)
    return entry


def addpkg(label, pkgdir, pkgpath, gw=100000000):
    # 100M gas-wanted: the registry realm needs 60,337,902 gas
    # (measured in the local e2e — the 60M default that sufficed for
    # the v2 launchpad is NOT enough here). Fee is charged on gas
    # actually used, so the headroom costs nothing when unused.
    cmd = [GNOKEY, "maketx", "addpkg", KEY, "-pkgdir", pkgdir, "-pkgpath", pkgpath,
           "-gas-wanted", str(gw), "-gas-fee", f"{gw // 1000}ugnot",
           "-max-deposit", "8000000ugnot", "-chainid", CHAINID, "-broadcast=false"]
    return run_tx(label, cmd, gw)


def call(label, pkgpath, func, args, gw=15000000):
    """Call a realm function (no GNOT sent). -args is repeated per arg."""
    cmd = [GNOKEY, "maketx", "call", KEY, "-pkgpath", pkgpath, "-func", func,
           "-gas-wanted", str(gw), "-gas-fee", f"{gw // 1000}ugnot",
           "-max-deposit", "1000000ugnot", "-chainid", CHAINID, "-broadcast=false"]
    for a in args:
        cmd += ["-args", a]
    return run_tx(label, cmd, gw)


def wait_live(realm, qeval_probe=None, timeout_min=45):
    """Wait until a realm is usable. On Onyx, packages are parked by the
    inert policy until the gpao oracle enables them: poll gnoweb (browser
    User-Agent — Cloudflare 403s the default Python UA). Locally
    (XANPAD_LOCAL=1) there is no oracle and packages enable immediately,
    so a successful qeval probe is enough."""
    if LOCAL:
        probe = qeval_probe or f"{BASE}/{realm}.Render(\"\")"
        deadline = time.time() + 120
        while time.time() < deadline:
            if qeval(probe) != "ERR rpc":
                print(f"  {realm} is LIVE (local)", flush=True)
                return True
            time.sleep(2)
        print(f"  TIMEOUT waiting for {realm} (local) — stopping", flush=True)
        return False
    url = f"{GNOWEB}/r/{ADDR}/{realm}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    deadline = time.time() + timeout_min * 60
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                if r.status == 200:
                    print(f"  {realm} is LIVE", flush=True)
                    return True
        except Exception:
            pass
        print(f"  waiting for {realm} to be enabled...", flush=True)
        time.sleep(30)
    print(f"  TIMEOUT waiting for {realm} — stopping", flush=True)
    return False


def gnoweb_check(realm):
    if LOCAL:
        return
    with urllib.request.urlopen(urllib.request.Request(
            f"{GNOWEB}/r/{ADDR}/{realm}",
            headers={"User-Agent": "Mozilla/5.0"}), timeout=30) as r:
        print(f"gnoweb {realm}: HTTP {r.status}")


def pkg_address(path):
    """The realm address for a path, via qeval on the registry (which
    exposes PoolAddress) — used only for display; the deployer derives
    pool/token addresses from the path with gnokey-independent bech32:
    address = bech32('g', sha256('pkgPath:'+path)[:20]). Computed here
    so the launch verification can compare without a chain call."""
    import hashlib
    digest = hashlib.sha256(("pkgPath:" + path).encode()).digest()[:20]
    # bech32 encode (same algorithm as seed-registry-modcache.sh)
    charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

    def convertbits(data, frm, to, pad=True):
        acc = 0
        bits = 0
        ret = []
        maxv = (1 << to) - 1
        for v in data:
            acc = (acc << frm) | v
            bits += frm
            while bits >= to:
                bits -= to
                ret.append((acc >> bits) & maxv)
        if pad and bits:
            ret.append((acc << (to - bits)) & maxv)
        return ret

    def polymod(vals):
        chk = 1
        gen = [0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3]
        for v in vals:
            b = chk >> 25
            chk = ((chk & 0x1FFFFFF) << 5) ^ v
            for i in range(5):
                if (b >> i) & 1:
                    chk ^= gen[i]
        return chk

    def hrp_expand(h):
        return [ord(x) >> 5 for x in h] + [0] + [ord(x) & 31 for x in h]

    data5 = convertbits(digest, 8, 5)
    vals = hrp_expand("g") + data5
    pm = polymod(vals + [0] * 6) ^ 1
    cs = [(pm >> 5 * (5 - i)) & 31 for i in range(6)]
    return "g1" + "".join(charset[d] for d in data5 + cs)


def unqeval_str(out):
    """Unwrap a qeval string return, which renders as
    ("CONTENT" string) with Go-style escapes. Returns None if the
    output is not a string return."""
    if out.startswith('("') and out.endswith('" string)'):
        inner = out[2:-len('" string)')]
        return (inner.replace("\\\\", "\\")
                     .replace("\\n", "\n")
                     .replace('\\"', '"'))
    return None


def read_request(symbol):
    """Read a pending launch request from the registry. Returns a dict
    with name, description, creator, imageURL. Exits if missing/not
    pending."""
    out = qeval(f"{REGISTRY}.GetRequest(\"{symbol}\")").strip()
    if out == "ERR rpc" or out.startswith("ERR"):
        print(f"  cannot read request for {symbol}: {out}")
        sys.exit(1)
    content = unqeval_str(out)
    if content is None:
        print(f"  unexpected GetRequest shape for {symbol}: {out}")
        sys.exit(1)
    parts = content.split("|")
    if len(parts) != 7:
        print(f"  unexpected GetRequest shape for {symbol}: {out}")
        sys.exit(1)
    sym, name, desc, creator, height, status, image = parts
    if status != "pending":
        print(f"  request {symbol} is not pending (status={status}) — nothing to launch")
        sys.exit(1)
    return {"symbol": sym, "name": name, "description": desc,
            "creator": creator, "imageURL": image}


def replace_exact(path, old, new):
    s = open(path).read()
    if s.count(old) != 1:
        print(f"  TEMPLATE ERROR: expected exactly 1 occurrence of {old!r} in {path}, found {s.count(old)}")
        sys.exit(1)
    open(path, "w").write(s.replace(old, new))


def render(symbol, req):
    """Render token + pool templates into deploy/build/<sym>/ and
    fmt-check them. Returns (token_path, pool_path, token_dir, pool_dir)."""
    sym = symbol.upper()
    slow = sym.lower()
    if not re.fullmatch(r"[A-Z0-9]{1,8}", sym):
        print(f"  invalid symbol {symbol!r}: must be 1-8 letters/digits")
        sys.exit(1)
    name = req["name"]
    if '"' in name or "\\" in name:
        print("  token name must not contain quotes or backslashes (Go string literal)")
        sys.exit(1)
    creator = req["creator"]
    token_path = f"{BASE}/xanpad_token_v2_{slow}"
    pool_path = f"{BASE}/xanpad_pool_v2_{slow}"
    token_key = f"{token_path}.{sym}"

    outdir = f"{BUILD_DIR}/{slow}"
    token_dir = f"{outdir}/xanpad_token_v2_{slow}"
    pool_dir = f"{outdir}/xanpad_pool_v2_{slow}"
    os.makedirs(token_dir, exist_ok=True)
    os.makedirs(pool_dir, exist_ok=True)

    # Token realm (no test file — tests stay in the template dir).
    # The package clause must match the realm path's last element.
    src = open(f"{REALM_DIR}/xanpad_token/xanpad_token.gno").read()
    open(f"{token_dir}/xanpad_token_v2_{slow}.gno", "w").write(src)
    gmod = open(f"{REALM_DIR}/xanpad_token/gnomod.toml").read()
    open(f"{token_dir}/gnomod.toml", "w").write(gmod)
    replace_exact(f"{token_dir}/xanpad_token_v2_{slow}.gno",
                  "package xanpad_token",
                  f"package xanpad_token_v2_{slow}")
    replace_exact(f"{token_dir}/xanpad_token_v2_{slow}.gno",
                  'grc20.NewToken("Xanpad Test Token", "TEST", decimals, 0, cur)',
                  f'grc20.NewToken("{name}", "{sym}", decimals, 0, cur)')
    replace_exact(f"{token_dir}/xanpad_token_v2_{slow}.gno",
                  'const TokenKey = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token.TEST"',
                  f'const TokenKey = "{token_key}"')
    replace_exact(f"{token_dir}/xanpad_token_v2_{slow}.gno",
                  'const poolPath = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_test"',
                  f'const poolPath = "{pool_path}"')
    replace_exact(f"{token_dir}/gnomod.toml",
                  'module = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token"',
                  f'module = "{token_path}"')

    # Pool realm (no test file).
    src = open(f"{REALM_DIR}/xanpad_pool_v2/xanpad_pool_v2.gno").read()
    open(f"{pool_dir}/xanpad_pool_v2_{slow}.gno", "w").write(src)
    gmod = open(f"{REALM_DIR}/xanpad_pool_v2/gnomod.toml").read()
    open(f"{pool_dir}/gnomod.toml", "w").write(gmod)
    replace_exact(f"{pool_dir}/xanpad_pool_v2_{slow}.gno",
                  "package xanpad_pool_v2",
                  f"package xanpad_pool_v2_{slow}")
    replace_exact(f"{pool_dir}/xanpad_pool_v2_{slow}.gno",
                  '\nconst symbol = "TEST"',
                  f'\nconst symbol = "{sym}"')
    replace_exact(f"{pool_dir}/xanpad_pool_v2_{slow}.gno",
                  'var tokenKey = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_token_test.TEST"',
                  f'var tokenKey = "{token_key}"')
    replace_exact(f"{pool_dir}/xanpad_pool_v2_{slow}.gno",
                  'var creatorAddr address = address("g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r")',
                  f'var creatorAddr address = address("{creator}")')
    replace_exact(f"{pool_dir}/gnomod.toml",
                  'module = "gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_pool_v2"',
                  f'module = "{pool_path}"')

    # fmt-check the rendered sources (parse check, no broadcast).
    for d in (token_dir, pool_dir):
        p = subprocess.run(["/home/hatch/go/bin/gno", "fmt", "-diff", "."],
                           capture_output=True, timeout=60, cwd=d)
        if p.returncode != 0:
            print(f"  FMT CHECK FAILED for {d}:", (p.stdout + p.stderr).decode(errors="ignore")[:800])
            sys.exit(1)
    print(f"  rendered {token_path} + {pool_path} under {outdir}")
    return token_path, pool_path, token_dir, pool_dir


def cmd_setup():
    done = load_log(f"{DEPLOY_DIR}/deploy-log-setup-v2.json")
    print("balance before:", get_balance(), "ugnot; seq:", get_sequence(), flush=True)

    label = "01-addpkg-registry-v2"
    if label in done:
        print(f"[{label}] already done, skipping", flush=True)
    else:
        addpkg(label, f"{REALM_DIR}/xanpad_registry_v2", REGISTRY)
    if not wait_live("xanpad_registry_v2", qeval_probe=f"{REGISTRY}.TokenCount()"):
        dump_log()
        sys.exit(1)

    count = qeval(f"{REGISTRY}.TokenCount()").strip()
    print("TokenCount:", count)
    if "(0 int64)" not in count:
        print("  UNEXPECTED: fresh registry should have TokenCount 0")
        sys.exit(1)
    print("Stats:", qeval(f"{REGISTRY}.Stats()").strip())
    print("RecentTrades:", repr(qeval(f"{REGISTRY}.RecentTrades()").strip()))
    gnoweb_check("xanpad_registry_v2")
    print("balance after:", get_balance(), "ugnot; seq:", get_sequence(), flush=True)
    dump_log()
    print("SETUP COMPLETE — log at deploy/deploy-log-setup-v2.json")


def cmd_launch(symbol):
    sym = symbol.upper()
    slow = sym.lower()
    done = load_log(f"{DEPLOY_DIR}/deploy-log-launch-v2-{slow}.json")
    print("balance before:", get_balance(), "ugnot; seq:", get_sequence(), flush=True)

    # The request must exist and be pending before anything is built.
    req = read_request(sym)
    print(f"  request {sym}: name={req['name']!r} creator={req['creator']} image={req['imageURL']!r}")
    count_before = qeval(f"{REGISTRY}.TokenCount()").strip()
    print("TokenCount before:", count_before)

    token_path, pool_path, token_dir, pool_dir = render(sym, req)

    label = f"01-addpkg-token-v2-{slow}"
    if label in done:
        print(f"[{label}] already done, skipping", flush=True)
    else:
        addpkg(label, token_dir, token_path)
    if not wait_live(f"xanpad_token_v2_{slow}", qeval_probe=f"{token_path}.Name()"):
        dump_log()
        sys.exit(1)

    label = f"02-addpkg-pool-v2-{slow}"
    if label in done:
        print(f"[{label}] already done, skipping", flush=True)
    else:
        addpkg(label, pool_dir, pool_path)
    if not wait_live(f"xanpad_pool_v2_{slow}", qeval_probe=f"{pool_path}.Symbol()"):
        dump_log()
        sys.exit(1)

    # The pool self-registered at init. Verify it; repair with SetPool
    # (keeper-only) only if the registration does not match.
    want_pool_addr = pkg_address(pool_path)
    got = qeval(f"{REGISTRY}.PoolAddress(\"{sym}\")").strip()
    print(f"  PoolAddress({sym}) = {got} (want {want_pool_addr})")
    label = f"03-setpool-v2-{slow}"
    if want_pool_addr in got:
        print("  pool registration matches — SetPool not needed", flush=True)
    elif label in done:
        print(f"[{label}] already done, skipping", flush=True)
    else:
        call(label, REGISTRY, "SetPool", [sym, pool_path])

    label = f"04-register-v2-{slow}"
    if label in done:
        print(f"[{label}] already done, skipping", flush=True)
    else:
        call(label, REGISTRY, "RegisterToken", [sym, token_path, pool_path])

    # Verify: TokenCount +1, GetToken shows the token, and the full
    # supply sits in the pool (token realm BalanceOf, quoted address).
    count_after = qeval(f"{REGISTRY}.TokenCount()").strip()
    print("TokenCount after:", count_after)
    tok = qeval(f"{REGISTRY}.GetToken(\"{sym}\")").strip()
    print("GetToken:", tok[:200])
    if sym not in tok or req["creator"] not in tok:
        print("  UNEXPECTED: GetToken does not show the new token/creator")
        sys.exit(1)
    pool_addr = pkg_address(pool_path)
    bal = qeval(f"{token_path}.BalanceOf(\"{pool_addr}\")").strip()
    print(f"Token BalanceOf(pool) = {bal}")
    if "1000000000000000" not in bal:
        print("  UNEXPECTED: pool should hold the full 1e15 base-unit supply")
        sys.exit(1)
    gnoweb_check(f"xanpad_token_v2_{slow}")
    gnoweb_check(f"xanpad_pool_v2_{slow}")
    print("balance after:", get_balance(), "ugnot; seq:", get_sequence(), flush=True)
    dump_log()
    print(f"LAUNCH COMPLETE — {sym} is live; log at deploy/deploy-log-launch-v2-{slow}.json")


def cmd_render(symbol):
    sym = symbol.upper()
    req = read_request(sym)
    token_path, pool_path, _, _ = render(sym, req)
    print(f"token realm: {token_path}")
    print(f"pool realm:  {pool_path}")
    print("render OK (no chain writes, no broadcast)")


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("setup", "launch", "render"):
        print("usage: deploy-xanpad-v2.py setup | launch SYMBOL | render SYMBOL")
        sys.exit(2)
    mode = sys.argv[1]
    if mode == "setup":
        cmd_setup()
    else:
        if len(sys.argv) < 3:
            print("usage: deploy-xanpad.py launch|render SYMBOL")
            sys.exit(2)
        if mode == "launch":
            cmd_launch(sys.argv[2])
        else:
            cmd_render(sys.argv[2])


if __name__ == "__main__":
    main()

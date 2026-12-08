#!/usr/bin/env bash
# Seeds the local Gno module cache with the Xanpad registry realm
# source so `gno test` / `gno lint` can resolve the cross-realm import
# in realm/xanpad_pool WITHOUT network access.
#
# Why this is needed:
#   xanpad_pool imports
#   gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2
#   to push trade events (see its README). `gno test` resolves such
#   imports by downloading the package from the chain via the mainnet
#   RPC (https://rpc.gno.land:443) — which (a) does not have the
#   Onyx-testnet realm at all, and (b) is unreachable from this VM.
#   Seeding the module cache + marker file makes the import resolve
#   locally. This is a LOCAL-TESTS-ONLY step: on-chain deployment does
#   not need it (the chain resolves the import against the deployed
#   registry realm).
#
# Idempotent: safe to re-run. Re-run after `gno clean`, a VM rebuild,
# or any change to the registry realm source.
set -euo pipefail

REGISTRY_DIR="$HOME/workspace/gnome-tavern-xanpad/realm/xanpad_registry_v2"
CACHE="$HOME/.config/gno/pkg/mod/gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2"
MARKERS="$HOME/.config/gno/pkg/mod/.markers"

mkdir -p "$CACHE" "$MARKERS"
cp "$REGISTRY_DIR/gnomod.toml" "$REGISTRY_DIR/xanpad_registry_v2.gno" "$CACHE/"

# Marker file name = bech32("g", sha256("pkgPath:" + importPath)[:20]).
# Computed here (not hardcoded) so it stays correct if the path changes.
MARKER=$(python3 -c "
import hashlib
def bech32_encode(hrp, data):
    CHARSET='qpzry9x8gf2tvdw0s3jn54khce6mua7l'
    def convertbits(d, f, t, pad=True):
        acc=0; bits=0; ret=[]; maxv=(1<<t)-1
        for v in d:
            acc=(acc<<f)|v; bits+=f
            while bits>=t:
                bits-=t; ret.append((acc>>bits)&maxv)
        if pad and bits: ret.append((acc<<(t-bits))&maxv)
        return ret
    def polymod(vals):
        chk=1; GEN=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3]
        for v in vals:
            b=chk>>25; chk=((chk&0x1ffffff)<<5)^v
            for i in range(5):
                if (b>>i)&1: chk^=GEN[i]
        return chk
    def hrp_expand(h): return [ord(x)>>5 for x in h]+[0]+[ord(x)&31 for x in h]
    data5=convertbits(data,8,5)
    vals=hrp_expand(hrp)+data5
    pm=polymod(vals+[0]*6)^1
    cs=[(pm>>5*(5-i))&31 for i in range(6)]
    return hrp+'1'+''.join(CHARSET[d] for d in data5+cs)
path='gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2'
print(bech32_encode('g', hashlib.sha256(('pkgPath:'+path).encode()).digest()[:20]))
")
touch "$MARKERS/$MARKER"
echo "seeded $CACHE (marker $MARKER)"

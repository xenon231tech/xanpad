#!/usr/bin/env python3
"""Title / buy-result / closing cards for the Xanpad demo video.
Caramel theme (the real site system): near-black background, mint +
periwinkle accents, condensed uppercase display type. All numbers are
the real verified on-chain values from the 1-GNOT XAN buy.
"""
from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
BG_TOP = (14, 14, 18)
BG_BOT = (8, 8, 12)
MINT = (115, 224, 169)
MINT_LT = (160, 240, 200)
PERI = (91, 104, 223)
CREAM = (235, 235, 240)
MUTED = (150, 150, 170)
GREEN = (115, 224, 169)
BLUE = (68, 145, 242)
MAGENTA = (216, 85, 211)
DARK_PANEL = (18, 18, 28)

SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
SANS_B = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
MONO_B = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"


def font(path, size):
    return ImageFont.truetype(path, size)


def base():
    img = Image.new("RGB", (W, H))
    d = ImageDraw.Draw(img)
    for y in range(H):
        t = y / H
        d.line(
            [(0, y), (W, y)],
            fill=tuple(int(BG_TOP[i] + (BG_BOT[i] - BG_TOP[i]) * t) for i in range(3)),
        )
    # mint glow top-center, periwinkle glow bottom-left (Caramel)
    glow = Image.new("RGB", (W, H), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([-300, -420, 900, 220], fill=(24, 60, 44))
    gd.ellipse([-500, 700, 500, 1300], fill=(22, 26, 70))
    glow = glow.filter(__import__("PIL.ImageFilter", fromlist=["GaussianBlur"]).GaussianBlur(120))
    img = Image.blend(img, Image.blend(img, glow, 0.6), 0.5)
    d = ImageDraw.Draw(img)
    # thin mint frame
    d.rectangle([28, 28, W - 28, H - 28], outline=MINT, width=3)
    d.rectangle([40, 40, W - 40, H - 40], outline=(45, 70, 60), width=1)
    return img, d


def centered(d, y, text, fnt, fill):
    w = d.textlength(text, font=fnt)
    d.text(((W - w) / 2, y), text, font=fnt, fill=fill)
    return y + fnt.size + 8


def logo(img, cx, y, size):
    lg = Image.open("/home/hatch/workspace/gnome-tavern-xanpad/frontend/assets/logo.png").convert("RGBA")
    lg = lg.resize((size, size), Image.LANCZOS)
    img.paste(lg, (cx - size // 2, y), lg)


OUT = "/home/hatch/workspace/gnome-tavern-xanpad/video"

# ---------------- title ----------------
img, d = base()
logo(img, W // 2, 140, 260)
y = centered(d, 440, "XANPAD", font(SANS_B, 130), MINT_LT)
y = centered(d, y + 8, "Launch a real coin, not a ledger entry.", font(SANS, 46), CREAM)
y = centered(d, y + 26, "A real-GRC20 memecoin launchpad on Gno.land  ·  Onyx testnet", font(SANS, 34), MUTED)
centered(d, 950, "◆  Gnome Tavern Hackathon  ·  DoraHacks  ◆", font(SANS, 30), MINT)
img.save(f"{OUT}/card-title.png")

# ---------------- real buy (on-chain, height 1703271) ----------------
img, d = base()
y = centered(d, 80, "A REAL BUY — ON THE ONYX TESTNET", font(SANS_B, 58), MINT_LT)
y = centered(d, y + 4, "Same bonding curve as the website  ·  bought from the deployer wallet with gnokey", font(SANS, 27), MUTED)
px0, py0, px1, py1 = 210, 270, W - 210, 850
d.rounded_rectangle([px0, py0, px1, py1], radius=18, fill=(10, 10, 16), outline=MINT, width=2)
lines = [
    ("$ gnokey maketx call Buy --send 1000000ugnot", CREAM, MONO, 29),
    ("hash +FrlmTYsF8FhnZEVwnOaVqrpFhVbyUnla8ytj9cEBvM=", MUTED, MONO, 25),
    ("", CREAM, MONO, 29),
    ("OK!   GAS USED: 13,801,904    HEIGHT: 1703271", CREAM, MONO, 30),
    ("", CREAM, MONO, 29),
    ("1 GNOT  →  31,945,788 XAN", MINT_LT, MONO_B, 44),
    ("", CREAM, MONO, 29),
    ("price 0.0300 → 0.032012 ugnot  ·  fee 10,000 ugnot (1%)", MUTED, MONO, 28),
    ("hunter balance: 31,945,788 XAN  ·  pool: 0.99 GNOT backing", MUTED, MONO, 28),
]
ly = py0 + 42
for text, fill, fnt, size in lines:
    f = font(fnt, size)
    d.text((px0 + 55, ly), text, font=f, fill=fill)
    ly += size + 15
img.save(f"{OUT}/card-buy.png")

# ---------------- closing ----------------
img, d = base()
logo(img, W // 2, 120, 200)
y = centered(d, 350, "XANPAD", font(SANS_B, 96), MINT_LT)
y = centered(d, y + 6, "Live on the Onyx testnet  ·  testnet play money only", font(SANS, 34), CREAM)
d.line([(W // 2 - 320, y + 28), (W // 2 + 320, y + 28)], fill=MINT, width=2)
lines = [
    ("Website", "xanpad-xenon231techs-projects.vercel.app"),
    ("Code", "github.com/xenon231tech/xanpad"),
    ("Registry", "gno.land/r/…/xanpad_registry_v2"),
]
ly = y + 68
for label, value in lines:
    f1, f2 = font(SANS, 32), font(MONO, 30)
    w = d.textlength(label + "   ", font=f1) + d.textlength(value, font=f2)
    x = (W - w) / 2
    d.text((x, ly), label, font=f1, fill=MUTED)
    d.text((x + d.textlength(label + "   ", font=f1), ly), value, font=f2, fill=CREAM)
    ly += 58
centered(d, 920, "No real value. No promised returns. Built for the Gnome Tavern hackathon.", font(SANS, 28), MUTED)
img.save(f"{OUT}/card-closing.png")
print("cards done")

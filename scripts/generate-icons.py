#!/usr/bin/env python3
"""Generate assets/icon-192.png and assets/icon-512.png (pure stdlib PNG encoder).
Design: teal rounded square with a white medical cross (+), matching /icon.svg.
Run: python3 scripts/generate-icons.py
"""
import struct, zlib, binascii
from pathlib import Path

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", binascii.crc32(tag + data) & 0xFFFFFFFF)

def make_png(size):
    radius = size * 0.18
    cx = cy = size / 2
    bar_t = size * 0.27   # cross bar thickness
    bar_l = size * 0.62   # cross bar length
    def rounded(x, y):
        # inside rounded rect [0,size]x[0,size] with corner radius?
        if x < radius and y < radius:
            ccx, ccy = radius, radius
        elif x >= size - radius and y < radius:
            ccx, ccy = size - radius, radius
        elif x < radius and y >= size - radius:
            ccx, ccy = radius, size - radius
        elif x >= size - radius and y >= size - radius:
            ccx, ccy = size - radius, size - radius
        else:
            return True
        return (x - ccx) ** 2 + (y - ccy) ** 2 <= radius ** 2
    raw = bytearray()
    for yy in range(size):
        raw.append(0)  # filter: none
        for xx in range(size):
            if not rounded(xx, yy):
                raw += bytes((0, 0, 0, 0)); continue
            # teal diagonal gradient #0e7c6b -> #17a589
            t = (xx + yy) / (2 * size)
            r = int(0x0E + (0x17 - 0x0E) * t); g = int(0x7C + (0xA5 - 0x7C) * t); b = int(0x6B + (0x89 - 0x6B) * t)
            in_cross = (abs(xx - cx) <= bar_t / 2 and abs(yy - cy) <= bar_l / 2) or (abs(yy - cy) <= bar_t / 2 and abs(xx - cx) <= bar_l / 2)
            if in_cross:
                r, g, b = 255, 255, 255
            raw += bytes((r, g, b, 255))
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")

out = Path(__file__).resolve().parent.parent / "assets"
out.mkdir(exist_ok=True)
for size in (192, 512):
    p = out / f"icon-{size}.png"
    p.write_bytes(make_png(size))
    print(f"{p} ({p.stat().st_size} bytes)")

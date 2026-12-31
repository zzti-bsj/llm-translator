#!/usr/bin/env python3
"""生成扩展图标：圆角渐变底 + 「译」字。输出 icons/icon{16,32,48,128}.png"""
from PIL import Image, ImageDraw, ImageFont
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"
OUT.mkdir(exist_ok=True)

FONT_CANDIDATES = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/Library/Fonts/Arial Unicode.ttf",
]


def load_font(size: int):
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return mask


def gradient(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size))
    px = img.load()
    top = (37, 99, 235)    # #2563eb
    bottom = (17, 24, 39)  # #111827
    for y in range(size):
        t = y / max(1, size - 1)
        r = int(top[0] + (bottom[0] - top[0]) * t)
        g = int(top[1] + (bottom[1] - top[1]) * t)
        b = int(top[2] + (bottom[2] - top[2]) * t)
        for x in range(size):
            px[x, y] = (r, g, b)
    return img


def make_icon(size: int) -> Image.Image:
    base = gradient(size).convert("RGBA")
    mask = rounded_mask(size, radius=max(3, size // 5))
    # 描边（浅色细边，深色背景上更清晰）
    border = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(border).rounded_rectangle(
        [0, 0, size - 1, size - 1], radius=max(3, size // 5), outline=(255, 255, 255, 60), width=max(1, size // 32)
    )
    base.alpha_composite(border)

    draw = ImageDraw.Draw(base)
    font = load_font(int(size * 0.62))
    glyph = "译"
    try:
        bbox = draw.textbbox((0, 0), glyph, font=font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
        draw.text(((size - tw) / 2 - bbox[0], (size - th) / 2 - bbox[1]), glyph, font=font, fill=(255, 255, 255, 255))
    except Exception:
        draw.text((size * 0.25, size * 0.2), "T", fill=(255, 255, 255, 255), font=font)

    base.putalpha(mask)
    return base


def main():
    for size in (16, 32, 48, 128):
        icon = make_icon(size)
        path = OUT / f"icon{size}.png"
        icon.save(path)
        print("wrote", path)


if __name__ == "__main__":
    main()

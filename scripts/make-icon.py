"""生成应用图标：紫罗兰渐变圆角方块 + 白色菱形光点。输出 PNG 与多尺寸 ICO。"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "app")
SIZE = 1024


def rounded_rect_mask(size, radius):
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def gradient(size, top, bottom):
    image = Image.new("RGB", (size, size))
    draw = ImageDraw.Draw(image)
    for y in range(size):
        t = y / (size - 1)
        color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        draw.line([(0, y), (size, y)], fill=color)
    return image


def main():
    size = SIZE
    base = gradient(size, (124, 92, 255), (79, 46, 200)).convert("RGBA")
    # 顶部一层柔和高光
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glow)
    glow_draw.ellipse((-size * 0.25, -size * 0.55, size * 0.85, size * 0.35), fill=(255, 255, 255, 40))
    base = Image.alpha_composite(base, glow)
    base.putalpha(rounded_rect_mask(size, int(size * 0.22)))

    draw = ImageDraw.Draw(base)
    cx = cy = size / 2
    # 菱形（旋转 45° 的方块），用多边形画保证边缘干净
    half = size * 0.235
    diamond = [(cx, cy - half), (cx + half, cy), (cx, cy + half), (cx - half, cy)]
    draw.polygon(diamond, fill=(255, 255, 255, 255))

    # 右上角一颗小光点，让图标不那么呆板
    dot_r = size * 0.052
    draw.ellipse(
        (size * 0.66 - dot_r, size * 0.27 - dot_r, size * 0.66 + dot_r, size * 0.27 + dot_r),
        fill=(255, 255, 255, 220),
    )

    png = os.path.join(OUT, "icon.png")
    base.save(png, "PNG")
    print("已写入", png)

    ico = os.path.join(OUT, "icon.ico")
    base.save(ico, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("已写入", ico)


if __name__ == "__main__":
    main()

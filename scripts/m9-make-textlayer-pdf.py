#!/usr/bin/env python3
"""生成 fixtures/synth/textlayer-2p.pdf —— 有文本层的 PDF，专门测「文本层优先」。

和 sample-3p.pdf（纯图片、无文本层）互补：这一份每个字都是真文本，
pdfjs 能读出字符、字号、坐标与矢量框线。

刻意安排的结构：
  p1  22pt 标题 / 15pt 小节标题 / 10pt 中文正文（两段）
      / 有框线表格（3 列 2 行数据 + 表头）/ 一行带数学符号的公式
  p2  10pt 正文 / 只用空白对齐的「表格」（不该被认成表格）

用法（bundled python 自带 reportlab）：
  python scripts/m9-make-textlayer-pdf.py
"""
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "fixtures" / "synth" / "textlayer-2p.pdf"

W, H = A4
LEFT = 25 * mm


def register_fonts():
    # 优先用系统里的中文字体（含数学符号）；没有就退回 reportlab 内置 CID 字体
    try:
        pdfmetrics.registerFont(TTFont("Body", r"C:\Windows\Fonts\msyh.ttc", subfontIndex=0))
        return "Body"
    except Exception:
        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        return "STSong-Light"


def main():
    font = register_fonts()
    c = canvas.Canvas(str(OUT), pagesize=A4)

    # ---------------- page 1
    y = H - 30 * mm
    c.setFont(font, 22)
    c.drawString(LEFT, y, "文本层优先测试文档")
    y -= 18 * mm

    c.setFont(font, 15)
    c.drawString(LEFT, y, "1 引言")
    y -= 10 * mm

    c.setFont(font, 10)
    body1 = [
        "原生 PDF 的文字本来就在文件里，走 OCR 等于把精确字符先烧成位图，",
        "再让模型猜回来。这一段用来验证文本层能直接给出正文。",
    ]
    for line in body1:
        c.drawString(LEFT, y, line)
        y -= 6 * mm

    y -= 4 * mm
    c.setFont(font, 10)
    body2 = [
        "第二段落在表格之前，用来验证段落切分不会把表格上方的正文吞掉。",
    ]
    for line in body2:
        c.drawString(LEFT, y, line)
        y -= 6 * mm

    # ---------------- 有框线表格
    y -= 6 * mm
    col_w = [45 * mm, 30 * mm, 35 * mm]
    row_h = 8 * mm
    rows = [
        ["项目", "数量", "金额"],
        ["笔记本电脑", "2", "11998.00"],
        ["显示器", "3", "4497.00"],
    ]
    table_top = y
    table_left = LEFT
    for r, row in enumerate(rows):
        cx = table_left
        for ci, cell in enumerate(row):
            c.rect(cx, table_top - (r + 1) * row_h, col_w[ci], row_h, stroke=1, fill=0)
            c.setFont(font, 10)
            c.drawString(cx + 2 * mm, table_top - (r + 1) * row_h + 2.5 * mm, cell)
            cx += col_w[ci]
    y = table_top - (len(rows) + 1) * row_h - 10 * mm

    # ---------------- 公式行
    c.setFont(font, 11)
    c.drawString(LEFT, y, "∑ xi = √(n·π)  ∫ e dx")
    y -= 8 * mm

    c.setFont(font, 10)
    c.drawString(LEFT, y, "公式下方还有一行正文，用来验证替换只吃掉公式那一行。")

    c.showPage()

    # ---------------- page 2
    y = H - 30 * mm
    c.setFont(font, 15)
    c.drawString(LEFT, y, "2 只用空白对齐的表格")
    y -= 10 * mm

    c.setFont(font, 10)
    c.drawString(LEFT, y, "下面这几行只有空格对齐，没有任何框线，不应该被认成表格。")
    y -= 8 * mm
    for line in ["模型     分数     差值", "OCR      96.8     +1.2", "文本层   100.0    +4.4"]:
        c.drawString(LEFT, y, line)
        y -= 6 * mm

    c.showPage()
    c.save()
    print(f"  {OUT.name}  {int(W)}x{int(H)}  2 pages")


if __name__ == "__main__":
    main()

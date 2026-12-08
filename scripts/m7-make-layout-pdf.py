#!/usr/bin/env python3
"""生成 fixtures/synth/layout-3p.pdf —— 有文字层的三页 PDF，专门用来测结构还原。

和 sample-3p.pdf（纯图片、没有文本层）互补：这一份的每个字都是真文本，
pdfjs 能读出字号与坐标，因此可以验证标题分档、图注锚定、跨页续接。

刻意安排的结构：
  p1  22pt 标题 / 10pt 作者 / 15pt 章标题 / 正文 / 13pt 节标题 / 内嵌图 + 9pt 图注 /
      正文（故意不用句末标点结尾，制造跨页断句）
  p2  正文续接那半句 / 15pt 章标题 / 正文 / 表格（Model·Score·Delta）
  p3  表格（重复表头，制造跨页表格续接）/ 15pt 章标题 / 正文 / 15pt「参考文献」

用法（需要 Pillow；reportlab 由 bundled python 提供）：
  python scripts/m7-make-layout-pdf.py
"""
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "fixtures" / "synth" / "layout-3p.pdf"
FIGURE_SRC = ROOT / "fixtures" / "synth" / "table-simple.png"

W, H = A4
LEFT = 25 * mm


def body(c, y, lines, size=10):
    c.setFont("Helvetica", size)
    for line in lines:
        c.drawString(LEFT, y, line)
        y -= 5 * mm
    return y


def simple_table(c, x, y, rows, col_w=(40 * mm, 30 * mm, 30 * mm), row_h=8 * mm):
    for r, row in enumerate(rows):
        cx = x
        for ci, cell in enumerate(row):
            c.rect(cx, y - (r + 1) * row_h, col_w[ci], row_h)
            c.setFont("Helvetica", 10)
            c.drawString(cx + 2 * mm, y - (r + 1) * row_h + 2.5 * mm, cell)
            cx += col_w[ci]
    return y - len(rows) * row_h


def page1(c):
    y = H - 35 * mm
    c.setFont("Helvetica-Bold", 22)
    c.drawString(LEFT, y, "Layout Probe Document")
    y -= 8 * mm
    y = body(c, y, ["Author Name, Affiliation"])

    c.setFont("Helvetica-Bold", 15)
    c.drawString(LEFT, y - 6 * mm, "1 Introduction")
    y = body(c, y - 14 * mm, [
        "This paragraph exists to measure whether font size",
        "can be recovered from the text layer reliably enough",
        "to infer heading levels across a document.",
    ])

    c.setFont("Helvetica-Bold", 13)
    c.drawString(LEFT, y - 6 * mm, "1.1 Scope of the probe")
    y -= 14 * mm

    c.drawImage(str(FIGURE_SRC), LEFT, y - 45 * mm, width=70 * mm, height=35 * mm)
    c.setFont("Helvetica-Oblique", 9)
    c.drawString(LEFT, y - 50 * mm, "Figure 1: embedded table screenshot")
    y -= 60 * mm

    body(c, y, [
        "The paragraph below the figure runs on past the page and",
        "is deliberately left without a closing punctuation mark on",
        "this page, and the paragraph continues on the",
    ])
    c.showPage()


def page2(c):
    y = H - 35 * mm
    y = body(c, y, ["next page and stops here."])

    c.setFont("Helvetica-Bold", 15)
    c.drawString(LEFT, y - 6 * mm, "2 Experiments")
    y = body(c, y - 14 * mm, [
        "We report the accuracy of each variant below; the table",
        "spans two pages and repeats its header row.",
    ])

    simple_table(c, LEFT, y - 6 * mm, [
        ["Model", "Score", "Delta"],
        ["baseline", "92.6", "0.0"],
    ])
    c.showPage()


def page3(c):
    y = H - 35 * mm
    y = simple_table(c, LEFT, y, [
        ["Model", "Score", "Delta"],
        ["ours", "96.8", "+4.2"],
        ["ours+cr", "97.1", "+4.5"],
    ])

    c.setFont("Helvetica-Bold", 15)
    c.drawString(LEFT, y - 10 * mm, "3 Conclusion")
    y = body(c, y - 18 * mm, ["Structure is recovered from the text layer, not the model."])

    c.setFont("Helvetica-Bold", 15)
    c.drawString(LEFT, y - 8 * mm, "References")
    body(c, y - 16 * mm, ["[1] A. Author. A paper about layout. 2024."])
    c.showPage()


def main() -> None:
    OUT.parent.mkdir(parents=True, exist_ok=True)
    c = canvas.Canvas(str(OUT), pagesize=A4)
    page1(c)
    page2(c)
    page3(c)
    c.save()
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()

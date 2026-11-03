#!/usr/bin/env python3
"""从 resume.md 生成同名简历 .docx 与 .pdf（同一份内容、同一套排版参数）。

用法：python build_resume.py
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "resume.md"
DOCX_OUT = ROOT / "简历_AI应用与智能体开发_2028届.docx"
PDF_OUT = ROOT / "简历_AI应用与智能体开发_2028届.pdf"
HTML_TMP = ROOT / "_preview.html"

# ---------------- 排版参数（docx 与 pdf 共用） ----------------
BODY_PT = 10.0          # 正文
LEAD_PT = 12.8          # 正文行距（固定值）
NAME_PT = 17            # 姓名
NAME_LEAD = 21
META_PT = 9.5           # 身份 / 联系方式
META_LEAD = 13
ROLE_PT = 9.5           # 项目角色行
ROLE_LEAD = 11.5
H2_PT = 10.5            # 章节标题
H2_LEAD = 13
H2_BEFORE = 5
H2_AFTER = 3
BULLET_GAP = 1.4
PHOTO_W_CM = 2.5
PHOTO_H_CM = 3.5
MARGIN_CM = 2.0
CONTENT_W_CM = 21.0 - 2 * MARGIN_CM

INK = RGBColor(0x11, 0x18, 0x27)
BODY_INK = RGBColor(0x1F, 0x29, 0x37)
MUTED = RGBColor(0x6B, 0x72, 0x80)
RULE = "C9CED6"

BODY_EA, BODY_LATIN = "宋体", "Times New Roman"
HEAD_EA, HEAD_LATIN = "黑体", "Arial"


# ---------------- Markdown 解析 ----------------
def parse_md(path: Path) -> dict:
    data = {"name": "", "meta": [], "photo": None, "sections": []}
    cur = None
    text = re.sub(r"<!--.*?-->", "", path.read_text(encoding="utf-8"), flags=re.S)
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("# "):
            data["name"] = line[2:].strip()
        elif line.startswith("## "):
            cur = {"title": line[3:].strip(), "blocks": []}
            data["sections"].append(cur)
        elif line.startswith("### "):
            cur["blocks"].append({"type": "entry", "text": line[4:].strip()})
        elif line.startswith("#### "):
            cur["blocks"].append({"type": "role", "text": line[5:].strip()})
        elif line.startswith("> "):
            text = line[2:].strip()
            if text.upper().startswith("PHOTO:"):
                data["photo"] = text.split(":", 1)[1].strip()
            else:
                data["meta"].append(text)
        elif line.startswith("- "):
            cur["blocks"].append({"type": "bullet", "text": line[2:].strip()})
        else:
            cur["blocks"].append({"type": "p", "text": line})
    return data


def tokens(text: str):
    """按 **加粗** 切分，产出 (片段, 是否加粗)。"""
    for part in re.split(r"(?=\*\*)|(?<=\*\*)", text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            yield part[2:-2], True
        else:
            yield part.replace("**", ""), False


# ---------------- DOCX ----------------
def set_run(run, size=BODY_PT, bold=False, color=BODY_INK,
            ea=BODY_EA, latin=BODY_LATIN):
    run.font.name = latin
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.insert(0, rfonts)
    rfonts.set(qn("w:ascii"), latin)
    rfonts.set(qn("w:hAnsi"), latin)
    rfonts.set(qn("w:eastAsia"), ea)


def add_rich(paragraph, text, size=BODY_PT, color=BODY_INK):
    for chunk, bold in tokens(text):
        run = paragraph.add_run(chunk)
        if bold:
            set_run(run, size=size, bold=True, color=INK, ea=HEAD_EA, latin=HEAD_LATIN)
        else:
            set_run(run, size=size, bold=False, color=color)


def fmt(p, lead=LEAD_PT, before=0, after=BULLET_GAP):
    pf = p.paragraph_format
    pf.line_spacing = Pt(lead)
    pf.space_before = Pt(before)
    pf.space_after = Pt(after)
    pf.widow_control = False
    return p


def bottom_rule(p, color=RULE, sz=6, space=2):
    ppr = p._p.get_or_add_pPr()
    pbdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), str(sz))
    bottom.set(qn("w:space"), str(space))
    bottom.set(qn("w:color"), color)
    pbdr.append(bottom)
    ppr.insert_element_before(
        pbdr, "w:shd", "w:tabs", "w:suppressAutoHyphens", "w:kinsoku",
        "w:wordWrap", "w:overflowPunct", "w:topLinePunct", "w:autoSpaceDE",
        "w:autoSpaceDN", "w:bidi", "w:adjustRightInd", "w:snapToGrid",
        "w:spacing", "w:ind", "w:contextualSpacing", "w:mirrorIndents",
        "w:suppressOverlap", "w:jc", "w:textDirection", "w:textAlignment",
        "w:textboxTightWrap", "w:outlineLvl", "w:divId", "w:cnfStyle",
        "w:rPr", "w:sectPr", "w:pPrChange",
    )


def build_docx(data: dict, out: Path):
    doc = Document()
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21.0), Cm(29.7)
    sec.left_margin = sec.right_margin = Cm(MARGIN_CM)
    sec.top_margin = sec.bottom_margin = Cm(MARGIN_CM)

    normal = doc.styles["Normal"]
    normal.font.name = BODY_LATIN
    normal.font.size = Pt(BODY_PT)
    normal.paragraph_format.line_spacing = Pt(LEAD_PT)
    normal.paragraph_format.space_before = Pt(0)
    normal.paragraph_format.space_after = Pt(0)
    rpr = normal.element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.insert(0, rfonts)
    rfonts.set(qn("w:ascii"), BODY_LATIN)
    rfonts.set(qn("w:hAnsi"), BODY_LATIN)
    rfonts.set(qn("w:eastAsia"), BODY_EA)

    # ---- 头部：文字 + 证件照 ----
    table = doc.add_table(rows=1, cols=2)
    table.alignment = WD_TABLE_ALIGNMENT.LEFT
    table.autofit = False
    widths = (Cm(CONTENT_W_CM - PHOTO_W_CM - 0.2), Cm(PHOTO_W_CM + 0.2))
    for idx, (cell, w) in enumerate(zip(table.rows[0].cells, widths)):
        cell.width = w
        table.columns[idx].width = w
    tblpr = table._tbl.tblPr
    mar = OxmlElement("w:tblCellMar")
    for side in ("top", "left", "bottom", "right"):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:w"), "0")
        el.set(qn("w:type"), "dxa")
        mar.append(el)
    tblpr.insert_element_before(mar, "w:tblLook", "w:tblCaption",
                                "w:tblDescription", "w:tblPrChange")

    left, right = table.rows[0].cells
    name_p = left.paragraphs[0]
    fmt(name_p, lead=NAME_LEAD, after=2)
    run = name_p.add_run(data["name"])
    set_run(run, size=NAME_PT, bold=True, color=INK, ea=HEAD_EA, latin=HEAD_LATIN)

    for i, line in enumerate(data["meta"]):
        p = left.add_paragraph()
        fmt(p, lead=META_LEAD, after=0.5 if i == 0 else 0)
        add_rich(p, line, size=META_PT, color=MUTED)

    photo_p = right.paragraphs[0]
    photo_p.paragraph_format.space_before = Pt(0)
    photo_p.paragraph_format.space_after = Pt(0)
    photo_p.paragraph_format.line_spacing = 1.0  # 不能设固定行距，否则 Word 会裁切内嵌图片
    photo_p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    img = ROOT / data["photo"]
    if img.exists():
        photo_p.add_run().add_picture(str(img), width=Cm(PHOTO_W_CM), height=Cm(PHOTO_H_CM))

    # ---- 各章节 ----
    for s in data["sections"]:
        h = doc.add_paragraph()
        fmt(h, lead=H2_LEAD, before=H2_BEFORE, after=H2_AFTER)
        r = h.add_run(s["title"])
        set_run(r, size=H2_PT, bold=True, color=INK, ea=HEAD_EA, latin=HEAD_LATIN)
        bottom_rule(h)

        for b in s["blocks"]:
            if b["type"] == "entry":
                p = doc.add_paragraph()
                fmt(p, lead=LEAD_PT, before=3, after=1.5)
                run = p.add_run(b["text"])
                set_run(run, size=BODY_PT, bold=True, color=INK)
            elif b["type"] == "role":
                p = doc.add_paragraph()
                fmt(p, lead=ROLE_LEAD, before=0, after=2.5)
                add_rich(p, b["text"], size=ROLE_PT, color=MUTED)
            elif b["type"] == "bullet":
                p = doc.add_paragraph()
                fmt(p, lead=LEAD_PT, after=BULLET_GAP)
                p.paragraph_format.left_indent = Cm(0.36)
                p.paragraph_format.first_line_indent = Cm(-0.36)
                p.add_run("• ").font.size = Pt(BODY_PT)
                add_rich(p, b["text"])
            else:
                p = doc.add_paragraph()
                fmt(p, lead=LEAD_PT, after=BULLET_GAP)
                add_rich(p, b["text"])

    doc.core_properties.title = f"{data['name']}｜简历"
    doc.core_properties.author = data["name"]
    doc.save(out)
    return out


# ---------------- HTML / PDF ----------------
def esc(t: str) -> str:
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def rich_html(text: str) -> str:
    out = []
    for chunk, bold in tokens(text):
        inner = esc(chunk)
        out.append(f"<b>{inner}</b>" if bold else inner)
    return "".join(out)


def build_html(data: dict, out: Path):
    head_meta = "".join(f'<div class="meta">{esc(m)}</div>' for m in data["meta"])
    body = []
    for s in data["sections"]:
        body.append(f'<h2>{esc(s["title"])}</h2>')
        buf, in_ul = [], False
        for b in s["blocks"]:
            if b["type"] == "bullet":
                if not in_ul:
                    buf.append("<ul>")
                    in_ul = True
                buf.append(f"<li>• {rich_html(b['text'])}</li>")
                continue
            if in_ul:
                buf.append("</ul>")
                in_ul = False
            cls = "entry" if b["type"] == "entry" else ("role" if b["type"] == "role" else "plain")
            buf.append(f'<p class="{cls}">{rich_html(b["text"])}</p>')
        if in_ul:
            buf.append("</ul>")
        body.append("".join(buf))

    html = f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>{esc(data['name'])}｜简历</title>
<style>
@page {{ size: A4; margin: 0; }}
* {{ -webkit-print-color-adjust: exact; print-color-adjust: exact; }}
html, body {{ margin: 0; padding: 0; background: #fff; }}
.page {{ width: 210mm; min-height: 297mm; padding: {MARGIN_CM}cm; box-sizing: border-box;
        font-family: "{BODY_LATIN}", "{BODY_EA}", serif;
        font-size: {BODY_PT}pt; line-height: {LEAD_PT}pt; color: rgb(31,41,55); }}
.head {{ display: flex; justify-content: space-between; align-items: flex-start;
         margin-bottom: 0; }}
.head-text {{ padding-top: 0.5mm; }}
.name {{ font-family: "{HEAD_LATIN}", "{HEAD_EA}", sans-serif; font-size: {NAME_PT}pt;
         font-weight: 700; line-height: {NAME_LEAD}pt; color: rgb(17,24,39); letter-spacing: 0.4pt; }}
.meta {{ font-size: {META_PT}pt; line-height: {META_LEAD}pt; color: rgb(107,114,128); }}
.photo {{ width: {PHOTO_W_CM}cm; height: {PHOTO_H_CM}cm; object-fit: cover; display: block; }}
h2 {{ font-family: "{HEAD_LATIN}", "{HEAD_EA}", sans-serif; font-size: {H2_PT}pt; font-weight: 700;
      line-height: {H2_LEAD}pt; color: rgb(17,24,39); margin: {H2_BEFORE}pt 0 {H2_AFTER}pt;
      padding-bottom: 2pt; border-bottom: 0.75pt solid #c9ced6; }}
p {{ margin: 0; }}
p.entry {{ font-weight: 700; color: rgb(17,24,39); margin: 3pt 0 1.5pt; }}
p.role {{ font-size: {ROLE_PT}pt; line-height: {ROLE_LEAD}pt; color: rgb(107,114,128);
          margin: 0 0 2.5pt; }}
p.plain {{ margin: 0 0 {BULLET_GAP}pt; }}
ul {{ list-style: none; margin: 0; padding: 0; }}
li {{ margin: 0 0 {BULLET_GAP}pt; padding-left: 3.6mm; text-indent: -3.6mm; }}
li b, p b {{ font-family: "{HEAD_LATIN}", "{HEAD_EA}", sans-serif; font-weight: 700;
             color: rgb(17,24,39); }}
</style></head>
<body><div class="page">
<div class="head"><div class="head-text">
<div class="name">{esc(data['name'])}</div>{head_meta}
</div><img class="photo" src="{data['photo']}" alt=""></div>
{''.join(body)}
</div></body></html>"""
    out.write_text(html, encoding="utf-8")
    return out


def find_chrome() -> str | None:
    for p in (
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ):
        if Path(p).exists():
            return p
    return None


def print_pdf(html: Path, pdf: Path):
    chrome = find_chrome()
    if not chrome:
        raise SystemExit("未找到 Chrome/Edge，无法导出 PDF")
    profile = tempfile.mkdtemp(prefix="resume-chrome-")
    try:
        subprocess.run(
            [chrome, "--headless=new", "--disable-gpu", "--no-sandbox",
             f"--user-data-dir={profile}", "--no-pdf-header-footer",
             "--print-to-pdf=" + str(pdf), "--virtual-time-budget=3000",
             html.as_uri()],
            check=True, capture_output=True, timeout=90,
        )
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    return pdf


def inspect(pdf: Path):
    import fitz
    doc = fitz.open(pdf)
    print(f"PDF 页数: {doc.page_count}")
    page = doc[0]
    h = page.rect.height
    blocks = page.get_text("blocks")
    bottom = max((b[3] for b in blocks), default=0)
    margin = MARGIN_CM / 2.54 * 72
    print(f"页面高度 {h:.1f}pt，正文底端 {bottom:.1f}pt，可用底界 {h - margin:.1f}pt，"
          f"底部余量 {h - margin - bottom:.1f}pt")
    pix = page.get_pixmap(dpi=140)
    shot = Path(tempfile.gettempdir()) / "resume_preview.png"
    pix.save(shot)
    print(f"预览图: {shot}")
    return doc.page_count


def main():
    data = parse_md(SRC)
    build_docx(data, DOCX_OUT)
    build_html(data, HTML_TMP)
    print_pdf(HTML_TMP, PDF_OUT)
    HTML_TMP.unlink(missing_ok=True)
    print(f"已生成: {DOCX_OUT}")
    print(f"已生成: {PDF_OUT}")
    inspect(PDF_OUT)


if __name__ == "__main__":
    main()

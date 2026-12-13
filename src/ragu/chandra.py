"""Chandra OCR 2 page transcription through the oMLX OpenAI-compatible endpoint.

The prompt, page sizing, decoding and HTML handling are those of chandra-ocr 0.3.0
(datalab-to/chandra), which the model was trained and tuned against.

Output is enriched Markdown: every construct Markdown can express is converted,
and the ones it cannot (tables with merged cells or nested tables, form controls,
underline) survive as HTML snippets. Image, figure, and diagram blocks are dropped:
Chandra is prompted to describe them in its own words, which is not page text.
"""
import base64
import math
import os
import re

import pymupdf
from bs4 import BeautifulSoup
from markdownify import MarkdownConverter, re_whitespace

from . import models
from .source import opened

MODEL = os.environ.get("CHANDRA_MODEL", "chandra-ocr-2-oQ8")
MAX_TOKENS = 12384
RETRIES = 6
GRID = 28
MAX_PIXELS = 3072 * 2048
MIN_PIXELS = 1792 * 28

TAGS = ["math", "br", "i", "b", "u", "del", "sup", "sub", "table", "tr", "td", "p", "th",
        "div", "pre", "h1", "h2", "h3", "h4", "h5", "ul", "ol", "li", "input", "a", "span",
        "img", "hr", "tbody", "small", "caption", "strong", "thead", "big", "code", "chem"]
ATTRIBUTES = ["class", "colspan", "rowspan", "display", "checked", "type", "border", "value",
              "style", "href", "alt", "align", "data-bbox", "data-label"]
LABELS = ["Caption", "Footnote", "Equation-Block", "List-Group", "Page-Header", "Page-Footer",
          "Image", "Section-Header", "Table", "Text", "Complex-Block", "Code-Block", "Form",
          "Table-Of-Contents", "Figure", "Chemical-Block", "Diagram", "Bibliography",
          "Blank-Page"]
PROMPT = f"""OCR this image to HTML, arranged as layout blocks.  Each layout block should be a div with the data-bbox attribute representing the bounding box of the block in x0 y0 x1 y1 format.  Bboxes are normalized 0-1000. The data-label attribute is the label for the block.

Use the following labels:
{chr(10).join("- " + label for label in LABELS)}

Only use these tags {TAGS}, and these attributes {ATTRIBUTES}.

Guidelines:
* Inline math: Surround math with <math>...</math> tags. Math expressions should be rendered in KaTeX-compatible LaTeX. Use display for block math.
* Tables: Use colspan and rowspan attributes to match table structure.
* Formatting: Maintain consistent formatting with the image, including spacing, indentation, subscripts/superscripts, and special characters.
* Images: Include a description of any images in the alt attribute of an <img> tag. Do not fill out the src property. Describe in detail inside the div tag. Also convert charts to high fidelity data, and convert diagrams to mermaid.
* Forms: Mark checkboxes and radio buttons properly.
* Text: join lines together properly into paragraphs using <p>...</p> tags.  Use <br> tags for line breaks within paragraphs, but only when absolutely necessary to maintain meaning.
* Chemistry: Use <chem>...</chem> tags for chemical formulas with reactive SMILES.
* Lists: Preserve indents and proper list markers.
* Use the simplest possible HTML structure that accurately represents the content of the block.
* Make sure the text is accurate and easy for a human to read and interpret.  Reading order should be correct and natural."""

SKIPPED_BLOCKS = {"blank-page", "image", "figure", "diagram"}


def read_page(content, number):
    """Markdown of one 1-based page."""
    return to_markdown(transcribe(page_png(content, number)))


def page_png(content, number):
    """The page at 192 dpi or more, short side at least 1024 px (1536 for photos),
    fitted to whole 28 px blocks within the model's pixel budget."""
    with opened(content) as document:
        page = document[number - 1]
        width, height = page.rect.width, page.rect.height
        if document.is_pdf:
            zoom = max(192 / 72, 1024 / min(width, height))
        else:
            native = pymupdf.Pixmap(str(content) if isinstance(content, os.PathLike)
                                    else content)
            zoom = native.width / width * max(1, 1536 / min(native.width, native.height))
        columns, rows = blocks(width * zoom, height * zoom)
        matrix = pymupdf.Matrix(columns * GRID / width, rows * GRID / height)
        return page.get_pixmap(matrix=matrix).tobytes("png")


def blocks(width, height):
    """Columns and rows of 28 px blocks closest to width × height within the budget."""
    pixels = width * height
    scale = math.sqrt(MAX_PIXELS / pixels) if pixels > MAX_PIXELS \
        else max(1, math.sqrt(MIN_PIXELS / pixels))
    columns = max(1, round(width * scale / GRID))
    rows = max(1, round(columns * height / width))
    ratio = width / height
    while columns * rows * GRID * GRID > MAX_PIXELS:
        narrower = abs((columns - 1) / rows - ratio) if columns > 1 else math.inf
        shorter = abs(columns / (rows - 1) - ratio) if rows > 1 else math.inf
        if narrower < shorter:
            columns -= 1
        else:
            rows -= 1
    return columns, rows


def transcribe(png):
    """Chandra's HTML for the page; a reply ending in a loop is asked again, warmer."""
    image = "data:image/png;base64," + base64.b64encode(png).decode()
    for attempt in range(RETRIES + 1):
        temperature, top_p = (0.0, 0.1) if attempt == 0 else (min(0.2 * attempt, 0.8), 0.95)
        body = models.request("/chat/completions", {
            "model": MODEL, "max_tokens": MAX_TOKENS, "temperature": temperature, "top_p": top_p,
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": image}},
                {"type": "text", "text": PROMPT}]}]})
        raw = body["choices"][0]["message"]["content"] or ""
        if not looping(raw):
            break
    return raw


def looping(text):
    return ends_in_loop(text) or (len(text) > 50 and ends_in_loop(text[:-50]))


def ends_in_loop(text):
    """Whether text ends in a run repeated more often than its length allows."""
    for length in range(1, min(250, len(text)) + 1):
        tail, count, start = text[-length:], 0, len(text) - length
        while start >= 0 and text[start:start + length] == tail:
            count, start = count + 1, start - length
        if count > int(4 * (1 + 3 / length)):
            return True
    return False


def to_markdown(raw_html):
    return CONVERTER.convert(page_html(raw_html)).strip()


def page_html(raw_html):
    """The layout blocks worth reading, each kept a div so neighbours never glue."""
    divs = BeautifulSoup(raw_html, "html.parser").find_all("div", recursive=False)
    if not divs:
        return raw_html
    kept = []
    for div in divs:
        label = (div.get("data-label") or "").lower()
        if label in SKIPPED_BLOCKS:
            continue
        for img in div.find_all("img"):
            if not img.get("src"):
                img.decompose()
        content = div.decode_contents()
        if label == "text" and not re.search("<.+>", content.strip()):
            content = f"<p>{content.strip()}</p>"
        kept.append(f"<div>{content}</div>")
    return "".join(kept)


def _span(cell, attribute):
    value = str(cell.get(attribute, "1")).strip()
    return int(value) if value.isdigit() else 1


def is_markdown_table(table):
    if table.find("table"):
        return False
    cells = table.find_all(["td", "th"])
    if any(_span(cell, "rowspan") > 1 or _span(cell, "colspan") > 1 for cell in cells):
        return False
    rows = table.find_all("tr")
    header_rows = [i for i, row in enumerate(rows) if row.find("th") and not row.find("td")]
    return header_rows in ([], [0])


def _text_of(el):
    return el.get_text(" ", strip=True)


class PageMarkdown(MarkdownConverter):
    def convert_math(self, el, text, parent_tags):
        if el.get("display") == "block":
            return "\n$$" + text.strip() + "$$\n"
        return " $" + text.strip() + "$ "

    def convert_div(self, el, text, parent_tags):
        stripped = text.strip()
        return f"\n\n{stripped}\n\n" if stripped else ""

    def convert_table(self, el, text, parent_tags):
        if is_markdown_table(el):
            return super().convert_table(el, text, parent_tags)
        return "\n\n" + str(el) + "\n\n"

    def convert_dl(self, el, text, parent_tags):
        lines, terms = [], []
        for child in el.find_all(["dt", "dd"], recursive=False):
            if child.name == "dt":
                terms.append(child.get_text(" ", strip=True))
                continue
            if terms:
                lines.append("- **" + " / ".join(terms) + "**")
                terms = []
            definition = self.convert(child.decode_contents()).strip() or _text_of(child)
            if definition.startswith(("-", "*", "|", ">", "#", "<")):
                lines.extend("  " + line if line else line for line in definition.splitlines())
            else:
                lines.append("  - " + definition.replace("\n", "\n    "))
        if terms:
            lines.append("- **" + " / ".join(terms) + "**")
        return "\n\n" + "\n".join(lines) + "\n\n"

    def convert_li(self, el, text, parent_tags):
        if el.parent and el.parent.name == "ol" and text:
            text = re.sub(r"^\s*\d+[\.\)]\s+", "", text, count=1)
        return super().convert_li(el, text, parent_tags)

    def convert_a(self, el, text, parent_tags):
        text = re.sub(r"([\[\]()])", r"\\\1", self.escape(text))
        return super().convert_a(el, text, parent_tags)

    def convert_u(self, el, text, parent_tags):
        return f"<u>{text}</u>"

    def convert_input(self, el, text, parent_tags):
        return str(el)

    def escape(self, text, parent_tags=None):
        return super().escape(text, parent_tags).replace("$", r"\$")

    def process_text(self, el, parent_tags=None):
        text = str(el) or ""
        if not el.find_parent("pre"):
            text = re_whitespace.sub(" ", text)
        if not el.find_parent(["pre", "code", "kbd", "samp", "math"]):
            text = self.escape(text)
        if el.parent and el.parent.name == "li" and (
                not el.next_sibling or getattr(el.next_sibling, "name", None) in ["ul", "ol"]):
            text = text.rstrip()
        return text


CONVERTER = PageMarkdown(
    heading_style="ATX", bullets="-", escape_misc=False, escape_underscores=True,
    escape_asterisks=True, sub_symbol="<sub>", sup_symbol="<sup>", table_infer_header=True)

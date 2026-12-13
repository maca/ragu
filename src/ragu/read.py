"""The text of each page: its visible text layer as Markdown, or Chandra OCR.

Every page gets one route:
  L  layer: the visible text layer is the page's text; tables are rebuilt from geometry
  V  vision: read from pixels by Chandra; any text layer is ignored
  B  blank: nothing on the page to read
  X  lost: renders blank or black yet carries text, so its visible content is
     missing from the file; that text is never used

Text counts as visible only where the rendered page shows it: drawn in an
invisible mode, transparent, of no size, without contrast against what is
under it (white on white), or covered by an image drawn after it (a scan's text
layer) — any of these sends the page to the pixels instead.
"""
import statistics
import unicodedata

import pymupdf

from . import chandra
from .source import opened

pymupdf.no_recommend_layout()

RULES = 2  # raise when page_route changes, so stored layer text is checked again
MIN_VISIBLE_CHARS = 50
FULL_PAGE_IMAGE = 0.75
CONTRAST_DPI = 72
COVER_GRID = 64
MAX_UNDECODABLE = 0.05
# A page renders as nothing when no pixel is lighter than mid-grey or it is near uniform.
DARKEST_READABLE_PEAK = 128
MIN_CONTRAST = 3.0


def undecodable(char):
    category = unicodedata.category(char)
    return char == "\ufffd" or category in ("Co", "Cn") or (category == "Cc" and char not in "\t\n\r")


def text_counts(page):
    """Characters of the text layer the rendered page shows, hides, and garbles."""
    pixmap = page.get_pixmap(dpi=CONTRAST_DPI, colorspace=pymupdf.csGRAY)
    shade = (pixmap.samples, pixmap.stride, pixmap.width, pixmap.height)
    drawn = [(index, pymupdf.Rect(box)) for index, (kind, box) in
             enumerate(page.get_bboxlog()) if kind.startswith("fill-im")]
    visible = invisible = broken = 0
    for span in page.get_texttrace():
        text = "".join(chr(char[0]) for char in span["chars"] if char[0] > 32)
        if not text:
            continue
        if shown(page, shade, drawn, span):
            visible += len(text)
            broken += sum(map(undecodable, text))
        else:
            invisible += len(text)
    return visible, invisible, broken


def shown(page, shade, drawn, span):
    """Whether the rendered page shows the span; drawn holds (order, box) of each
    image, in the order of span["seqno"]."""
    if span["type"] == 3 or span.get("opacity", 1) == 0:
        return False
    box = pymupdf.Rect(span["bbox"])
    if box.is_empty or box.height < 1:
        return False
    middle = (box.tl + box.br) / 2
    if any(order > span["seqno"] and middle in image for order, image in drawn):
        return False
    return contrast(shade, box * page.rotation_matrix, CONTRAST_DPI / 72) >= MIN_CONTRAST


def contrast(shade, box, scale):
    """Spread of the grey values the rendered page has inside box (in points);
    shade is (samples, stride, width, height), read from the pixmap once."""
    samples, stride, width, height = shade
    x0, y0 = max(int(box.x0 * scale), 0), max(int(box.y0 * scale), 0)
    x1, y1 = min(int(box.x1 * scale) + 1, width), min(int(box.y1 * scale) + 1, height)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    values = b"".join(samples[y * stride + x0:y * stride + x1] for y in range(y0, y1))
    return statistics.pstdev(values) if len(values) > 1 else 0.0


def image_boxes(page):
    return [pymupdf.Rect(info["bbox"]) for info in page.get_image_info()
            if not pymupdf.Rect(info["bbox"]).is_empty]


def image_cover(page, images):
    """Share of the page under any image: their union, so a scan split into strips
    counts as the whole page it is."""
    rect = page.rect
    if rect.is_empty or not images:
        return 0.0
    total = sum((image & rect).get_area() for image in images) / rect.get_area()
    if total < FULL_PAGE_IMAGE:
        return total  # the union is no larger than the sum, so no grid is needed
    covered = 0
    for row in range(COVER_GRID):
        for column in range(COVER_GRID):
            point = pymupdf.Point(rect.x0 + (column + 0.5) * rect.width / COVER_GRID,
                                  rect.y0 + (row + 0.5) * rect.height / COVER_GRID)
            covered += any(point in image for image in images)
    return covered / COVER_GRID ** 2


def renders_empty(page):
    values = page.get_pixmap(dpi=24, colorspace=pymupdf.csGRAY).samples
    return max(values) < DARKEST_READABLE_PEAK or statistics.pstdev(values) < MIN_CONTRAST


def page_route(page):
    if renders_empty(page):
        printed = any(char[0] > 32 for span in page.get_texttrace() for char in span["chars"])
        return "X" if printed else "B"
    visible, invisible, broken = text_counts(page)
    exact = (not invisible and image_cover(page, image_boxes(page)) < FULL_PAGE_IMAGE
             and broken <= MAX_UNDECODABLE * visible)
    if exact and visible >= MIN_VISIBLE_CHARS:
        return "L"
    return "V"



def markdown_table(rows):
    """Pipe table of the detected grid, without rows or columns that hold no word."""
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]
    filled = [c for c in range(width) if any(row[c] for row in rows)]
    rows = [rows[0]] + [row for row in rows[1:] if any(row)]
    width = len(filled)
    cells = [[row[c].replace("|", "\\|") for c in filled] for row in rows]
    lines = ["| " + " | ".join(cells[0]) + " |", "|" + " --- |" * width]
    return "\n".join(lines + ["| " + " | ".join(row) + " |" for row in cells[1:]])


def inside(box, x, y):
    return box is not None and box[0] <= x <= box[2] and box[1] <= y <= box[3]


def visible_words(page):
    """Layer words in reading order, each drawn word once: some producers draw the
    same text twice at the same spot, which shows once on the page."""
    seen = set()
    for word in page.get_text("words", sort=True):
        key = (word[4], round(word[0], 1), round(word[1], 1))
        if key not in seen:
            seen.add(key)
            yield word


def visual_lines(words):
    """Group words sharing a baseline into lines, top to bottom."""
    lines = []
    for word in sorted(words, key=lambda word: (word[1] + word[3]) / 2):
        middle, height = (word[1] + word[3]) / 2, word[3] - word[1]
        line = lines[-1] if lines else None
        if line and abs(middle - line["middle"]) <= height / 2:
            line["words"].append(word)
            line["bottom"] = max(line["bottom"], word[3])
        else:
            lines.append(dict(middle=middle, top=word[1], bottom=word[3], words=[word]))
    return lines


def line_text(words, char_width):
    """One visual line, keeping wide gaps wide so columns stay apart."""
    text, right = "", None
    for x0, _y0, x1, _y1, word, *_ in sorted(words, key=lambda word: word[0]):
        if right is not None:
            text += " " * max(1, round((x0 - right) / char_width))
        text, right = text + word, x1
    return text


def layer_page(page):
    """The page's layer text, with ruled tables as Markdown tables.

    Every visible word appears exactly once: a word inside a table but in no
    detected cell stays in the running text.
    """
    words = list(visible_words(page))
    if not words:
        return ""
    char_width = statistics.median((w[2] - w[0]) / len(w[4]) for w in words)
    tables = [table for table in page.find_tables().tables
              if table.row_count > 1 and table.col_count > 1]
    grids = [[[[] for _ in row.cells] for row in table.rows] for table in tables]
    running = []
    for word in words:
        x, y = (word[0] + word[2]) / 2, (word[1] + word[3]) / 2
        cell = next(((t, r, c) for t, table in enumerate(tables) if inside(table.bbox, x, y)
                     for r, row in enumerate(table.rows)
                     for c, box in enumerate(row.cells) if inside(box, x, y)), None)
        if cell:
            t, r, c = cell
            grids[t][r][c].append(word[4])
        else:
            running.append(word)

    blocks = sorted(
        [(line["top"], line["bottom"], line_text(line["words"], char_width))
         for line in visual_lines(running)] +
        [(table.bbox[1], table.bbox[3],
          markdown_table([[" ".join(cell) for cell in row] for row in grids[t]]))
         for t, table in enumerate(tables) if any(cell for row in grids[t] for cell in row)],
        key=lambda block: block[0],
    )
    parts, previous_bottom = [], None
    for top, bottom, text in blocks:
        tabular = text.startswith("| ")
        gap = previous_bottom is not None and top - previous_bottom > (bottom - top) * 0.8
        if parts and (tabular or gap or parts[-1].startswith("| ")):
            parts.append("")
        parts.append(text)
        previous_bottom = bottom
    return "\n".join(parts)


def read_page(content, number):
    """(route, Markdown) of a 1-based page; images are read as one vision page."""
    with opened(content) as document:
        route = page_route(document[number - 1]) if document.is_pdf else "V"
        if route == "L":
            return route, layer_page(document[number - 1])
    if route == "V":
        return route, chandra.read_page(content, number)
    return route, ""


def still_layer(content, number):
    """Whether a page stored as layer text would still be read from its layer."""
    with opened(content) as document:
        return document.is_pdf and page_route(document[number - 1]) == "L"

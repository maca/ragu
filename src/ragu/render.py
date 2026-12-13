"""Page images for the embedder and for whoever reads the answer."""
import pymupdf

from .source import opened

DPI = 150
MAX_SIDE = 2048  # oMLX downsizes larger images anyway


def page_images(content, numbers=None):
    """PNG bytes of the requested pages (1-based), or of every page."""
    with opened(content) as document:
        for number in numbers or range(1, len(document) + 1):
            page = document[number - 1]
            zoom = min(DPI / 72, MAX_SIDE / max(page.rect.width, page.rect.height))
            yield number, page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom)).tobytes("png")


def page_count(content):
    with opened(content) as document:
        return len(document)

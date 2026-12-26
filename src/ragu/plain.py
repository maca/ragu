"""A page's Markdown as simple text, rendered by pandoc rather than by us.

pandoc runs with --sandbox: whatever a document or a mail links to, it reads
nothing but its input.
"""
import subprocess
import unicodedata

TIMEOUT = 120


def visible(text):
    return "".join(char for char in text if char in "\n\t" or
                   unicodedata.category(char) not in {"Cc", "Cf", "Co", "Cn"})


def plain(markdown):
    return convert(markdown, "gfm")


def html(markdown):
    """The text of an HTML body; markup only, so nothing in it is ever fetched."""
    return convert(markdown, "html")


def convert(text, source):
    try:
        result = subprocess.run(["pandoc", "--sandbox", "-f", source, "-t", "plain",
                                 "--wrap=none"], input=text, capture_output=True,
                                text=True, check=True, timeout=TIMEOUT)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return text  # no pandoc: the words still index fine
    return result.stdout.strip()


def converted(payload, source):
    """The text of document bytes pandoc can read, such as office or HTML."""
    try:
        result = subprocess.run(["pandoc", "--sandbox", "-f", source, "-t", "plain",
                                 "--wrap=none"], input=payload, capture_output=True,
                                check=True, timeout=TIMEOUT)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return ""
    return result.stdout.decode("utf-8", "replace").strip()

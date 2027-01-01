"""Concise document summaries from indexed page text through oMLX."""
import os
import re

from . import models

MODEL = os.environ.get("RAGU_SUMMARY_MODEL", "Qwen4-35B-A3B-oQ8e-mtp")
MAX_TOKENS = 700
MAX_WORDS = 250
MAX_PARAGRAPHS = 3
CHUNK_CHARS = 24000
RETRIES = 1

PROMPT = """Summarize the document in its own language, using only the supplied text.
Write one to three short paragraphs, normally two, and at most 250 words. Use only
as many paragraphs as the document needs; do not pad a short document.

Identify the document type and purpose first. Preserve the main parties, dates,
reference numbers, amounts, deadlines, obligations, decisions and outcomes when
present and material. Include what the recipient must do, if anything. Omit
boilerplate, repetition and minor administrative detail. Do not add advice,
interpretation or facts that are not explicit in the text.

Return plain prose only: no title, headings, bullets, preamble or notes about the
OCR. Page labels are navigation aids, not text to reproduce."""
SECTION_PROMPT = """Summarize this part of a larger document in its own language.
Use at most 180 words and preserve the document type, parties, dates, reference
numbers, amounts, deadlines, obligations, decisions and outcomes that later need
to survive in a whole-document summary. Use only the supplied text, omit
boilerplate and repetition, and return plain prose without headings or bullets."""
CORRECTION = f"""Rewrite your answer as a faithful summary of the supplied
text in one to three short paragraphs, at most {MAX_WORDS} words. Return
plain prose only, without headings, bullets, repetition or a preamble."""


def summarize(pages):
    """A bounded whole-document summary; long texts are reduced in sections first."""
    text = "\n\n".join(f"Page {number}:\n{body}" for number, body in pages if body.strip())
    if not text:
        return ""
    sections = text_chunks(text, CHUNK_CHARS)
    while len(sections) > 1:
        partials = [request_summary(section, SECTION_PROMPT) for section in sections]
        text = "\n\n".join(f"Part {number}:\n{partial}"
                           for number, partial in enumerate(partials, 1))
        sections = text_chunks(text, CHUNK_CHARS)
    return request_summary(sections[0], PROMPT)


def text_chunks(text, limit):
    """Chunks of at most limit characters, split near a paragraph, line or word."""
    chunks = []
    while len(text) > limit:
        cut = max(text.rfind(separator, 0, limit + 1) for separator in ("\n\n", "\n", " "))
        if cut < limit // 2:
            cut = limit
        chunks.append(text[:cut].strip())
        text = text[cut:].strip()
    if text:
        chunks.append(text)
    return chunks


def request_summary(text, prompt):
    messages = [{"role": "user", "content": f"{prompt}\n\nDOCUMENT TEXT:\n{text}"}]
    for attempt in range(RETRIES + 1):
        body = models.request("/chat/completions", {
            "model": MODEL, "max_tokens": MAX_TOKENS,
            "temperature": 0.0, "top_p": 0.1, "messages": messages})
        summary = (body["choices"][0]["message"]["content"] or "").strip()
        if adequate_summary(summary):
            return summary
        if attempt < RETRIES:
            messages.extend([{"role": "assistant", "content": summary},
                             {"role": "user", "content": CORRECTION}])
    raise RuntimeError("the summarizer could not produce a concise, non-repetitive summary")


def adequate_summary(text):
    paragraphs = re.split(r"\n\s*\n", text.strip()) if text.strip() else []
    return (1 <= len(paragraphs) <= MAX_PARAGRAPHS
            and len(text.split()) <= MAX_WORDS
            and not re.search(r"</?[A-Za-z][^>]*>|^DOCUMENT TEXT:", text, re.MULTILINE)
            and not looping(text))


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

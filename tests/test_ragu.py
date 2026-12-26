import base64
import io
import json
import os
import socketserver
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest import mock

import pymupdf

import fcntl

import ragu.__main__ as cli
from ragu import mail, models, source, store
from ragu.read import read_page


def pdf(path, *texts):
    path.parent.mkdir(parents=True, exist_ok=True)
    document = pymupdf.open()
    for text in texts:
        document.new_page().insert_text((72, 72), text)
    document.save(path)


class Fixtures(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.docs = base / "docs"
        self.intake = base / "intake"
        self.docs.mkdir()
        self.intake.mkdir()
        roots = base / "roots"
        roots.write_text(f"{self.docs}\n{self.intake}\n")
        self.embedded, self.read, self.summarized = [], [], []
        self.mails = base / "mails"
        self.maildir = base / "Mail" / "fastmail"
        self.maildir.mkdir(parents=True)
        patches = [
            mock.patch.object(cli, "DATABASE", base / "ragu.db"),
            mock.patch.object(cli, "ROOTS", roots),
            mock.patch.object(cli, "MAILS", self.mails),
            mock.patch.object(models, "embed_text", self.fake_embed_text),
            mock.patch.object(models, "require", lambda model: None),
            mock.patch.object(models, "embed_page", self.fake_embed),
            mock.patch.object(models, "request", self.fake_request),
            mock.patch.object(cli, "read_page", self.fake_read),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def message(self, name, body="", subject="", sender="a@example.com",
                parts=(), html=False, message_id=None):
        from email.message import EmailMessage
        envelope = EmailMessage()
        envelope["Subject"] = subject
        envelope["From"] = sender
        envelope["To"] = "b@example.com"
        envelope["Date"] = "Fri, 1 May 2026 10:00:00 +0000"
        envelope["Message-ID"] = message_id or f"<{name}@example.com>"
        if html:
            envelope.set_content(body, subtype="html")
        else:
            envelope.set_content(body)
        for part_name, payload, kind in parts:
            envelope.add_attachment(payload, maintype=kind.split("/")[0],
                                    subtype=kind.split("/")[1], filename=part_name)
        target = self.maildir / "cur" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(bytes(envelope))
        return target

    def use_maildir(self):
        self.mails.write_text(f"{self.maildir}\n")

    def fake_read(self, content, number):
        name = Path(content).name if isinstance(content, os.PathLike) else "attachment"
        self.read.append((name, number))
        return "L", f"text of {name} page {number}"

    def fake_embed_text(self, text):
        self.embedded.append(text.encode())
        return [0.0, float(len(self.embedded)), 1.0, 0.0]

    def fake_embed(self, png):
        self.embedded.append(png)
        return [1.0, float(len(self.embedded)), 0.0, 0.0]

    def fake_request(self, path, payload):
        self.assertEqual(path, "/chat/completions")
        self.summarized.append(payload["messages"][1]["content"])
        return {"choices": [{"finish_reason": "stop",
                             "message": {"content": "A document summary."}}]}

    def ingest(self):
        self.embedded.clear()
        self.read.clear()
        self.summarized.clear()
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(io.StringIO()):
            cli.ingest()
        return output.getvalue()

    def paths(self):
        with store.connect(cli.DATABASE) as conn:
            return {Path(path).name for (path,) in
                    conn.execute("SELECT path FROM paths WHERE gone IS NULL")}

    def assert_integrity(self):
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])
            references = (("texts", "hash"), ("pages", "hash"), ("paths", "hash"),
                          ("mails", "hash"), ("summaries", "hash"),
                          ("parts", "hash"), ("parts", "mail_hash"))
            for table, column in references:
                count = conn.execute(f"SELECT COUNT(*) FROM {table} t WHERE NOT EXISTS "
                                     f"(SELECT 1 FROM documents d WHERE d.hash=t.{column})"
                                     ).fetchone()[0]
                self.assertEqual(count, 0, f"{table}.{column}")
            if store.vectors_exist(conn):
                count = conn.execute("SELECT COUNT(*) FROM page_vectors v WHERE NOT EXISTS "
                                     "(SELECT 1 FROM pages p WHERE p.id=v.rowid)").fetchone()[0]
                self.assertEqual(count, 0, "page_vectors.rowid")

class MailTest(Fixtures):
    """Mail is a document too: its text is indexed, its parts become documents."""

    def test_mail_text_is_indexed_and_ask_can_leave_it_out(self):
        self.use_maildir()
        self.message("one:2,", body="Mietvertrag fuer die Wohnung", subject="Mietvertrag")
        pdf(self.docs / "letter.pdf", "Mietvertrag als Dokument")
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            kinds = [kind for (kind,) in conn.execute("SELECT kind FROM documents")]
        self.assertEqual(sorted(kinds), ["file", "mail"])

        for scope, expected in (("mail", {"mail"}), ("document", {"document"}),
                                (None, {"document", "mail"})):
            with mock.patch.object(models, "embed_question",
                                   lambda q: [1.0, 1.0, 0.0, 0.0]), \
                    mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                    redirect_stdout(output := io.StringIO()):
                cli.ask("mietvertrag", scope)
            answer = json.loads(output.getvalue())
            self.assertEqual({document["kind"] for document in answer["documents"]}, expected)
            self.assertLessEqual(len(answer["documents"]), cli.DOCUMENTS_PER_QUESTION)

    def test_a_broken_address_header_is_indexed_not_fatal(self):
        self.use_maildir()
        raw = (b"Subject: Kaputte Adresse\r\n"
               b'From: "Muster\r\n X" <a@example.com>\r\n'
               b"Date: Fri, 1 May 2026 10:00:00 +0000\r\n"
               b"Message-ID: <broken@example.com>\r\n"
               b"Content-Type: text/plain\r\n\r\n"
               b"Mietvertrag\r\n")
        target = self.maildir / "cur" / "broken:2,"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM mails").fetchone(), (1,))
            self.assertEqual(conn.execute("SELECT subject FROM mails").fetchone(),
                             ("Kaputte Adresse",))

    def asked(self, scope, vector=(1.0, 1.0, 0.0, 0.0)):
        with mock.patch.object(models, "embed_question", lambda q: list(vector)), \
                mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                redirect_stdout(output := io.StringIO()):
            cli.ask("rechnung", scope)
        return json.loads(output.getvalue())["documents"]

    def test_attachments_go_with_mail_and_name_the_mail_they_came_with(self):
        self.use_maildir()
        source = Path(self.tmp.name) / "invoice.pdf"
        pdf(source, "Rechnung 2026")
        self.message("one:2,", body="anbei", subject="Rechnung März",
                     parts=[("Rechnung.pdf", source.read_bytes(), "application/pdf")])
        pdf(self.docs / "letter.pdf", "Brief")
        self.ingest()
        self.assertEqual({d["kind"] for d in self.asked("document")}, {"document"})
        found = {d["kind"]: d for d in self.asked("mail")}
        self.assertEqual(set(found), {"mail", "attachment"})
        self.assertEqual(found["attachment"]["arrived_with"][0]["subject"], "Rechnung März")
        mail_path = found["attachment"]["arrived_with"][0]["path"]
        self.assertEqual(Path(mail_path).name, "one:2,")
        self.assertEqual(found["mail"]["attachments"][0]["name"], "Rechnung.pdf")
        self.assertEqual(found["mail"]["attachments"][0]["path"], found["attachment"]["path"])
        self.assertEqual(found["attachment"]["path"], mail_path + "#0/Rechnung.pdf")
        self.assertFalse((self.maildir.parent / "attachments").exists())

        (self.docs / "filed.pdf").write_bytes(source.read_bytes())
        self.ingest()
        filed = [d for d in self.asked("document") if Path(d["path"]).name == "filed.pdf"]
        through_mail = [d for d in self.asked("mail") if Path(d["path"]).name == "filed.pdf"]
        self.assertEqual(filed[0]["kind"], "document")
        self.assertEqual(through_mail[0]["kind"], "document")
        self.assertEqual(filed[0]["path"], through_mail[0]["path"])
        self.assertEqual(filed[0]["arrived_with"][0]["subject"], "Rechnung März")

    def test_an_attachment_opens_from_its_message_or_its_filed_copy(self):
        self.use_maildir()
        source_pdf = Path(self.tmp.name) / "invoice.pdf"
        pdf(source_pdf, "Rechnung 2026")
        payload = source_pdf.read_bytes()
        self.message("one:2,", body="anbei", subject="Rechnung",
                     parts=[("Rechnung.pdf", payload, "application/pdf")])
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            digest = conn.execute("SELECT hash FROM parts WHERE name='Rechnung.pdf'").fetchone()[0]
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM paths WHERE hash=?",
                                          (digest,)).fetchone(), (0,))
            loaded = source.of(conn, digest)
        self.assertEqual(loaded, payload)
        with source.opened(loaded) as document:
            self.assertEqual(len(document), 1)
            self.assertIn("Rechnung 2026", document[0].get_text())

        filed = self.docs / "filed.pdf"
        filed.write_bytes(payload)
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(source.of(conn, digest), filed.resolve())
        self.assert_integrity()

    def test_an_attachments_virtual_location_follows_the_message_file(self):
        self.use_maildir()
        source_pdf = Path(self.tmp.name) / "invoice.pdf"
        pdf(source_pdf, "Rechnung")
        target = self.message("one:2,", body="anbei",
                              parts=[("Rechnung.pdf", source_pdf.read_bytes(), "application/pdf")])
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            digest = conn.execute("SELECT hash FROM parts").fetchone()[0]
            before = conn.execute("SELECT path FROM located WHERE hash=?", (digest,)).fetchone()[0]
        renamed = target.with_name("one:2,S")
        target.rename(renamed)
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            after = conn.execute("SELECT path FROM located WHERE hash=?", (digest,)).fetchone()[0]
            self.assertEqual(source.of(conn, digest), source_pdf.read_bytes())
        self.assertIn("one:2,#0/Rechnung.pdf", before)
        self.assertIn("one:2,S#0/Rechnung.pdf", after)

    def test_the_scope_word_may_be_singular_or_plural(self):
        asked = []
        with mock.patch.object(cli, "ask", lambda question, scope=None: asked.append(scope)):
            for word in ("documents", "document", "mails", "mail"):
                cli.main(["ask", word, "Mietvertrag"])
            cli.main(["ask", "Mietvertrag"])
        self.assertEqual(asked, ["document", "document", "mail", "mail", None])

    def test_a_mail_carries_its_headers_as_metadata(self):
        self.use_maildir()
        self.message("one:2,", body="Text", subject="Mietvertrag Wohnung",
                     sender="vermieter@example.com")
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            path = conn.execute("SELECT path FROM paths WHERE origin='mail'").fetchone()[0]
            found = store.document(conn, path)
        self.assertEqual(found["kind"], "mail")
        self.assertEqual(found["mail"][2], "Mietvertrag Wohnung")
        self.assertEqual(found["mail"][3], "vermieter@example.com")
        self.assertEqual(found["pages"][0][2].splitlines()[0], "Subject: Mietvertrag Wohnung")

    def test_html_body_is_read_as_text_and_neither_image_is_fetched(self):
        self.use_maildir()
        self.message("one:2,", subject="Rechnung", html=True,
                     body='<p>Mietvertrag Wohnung</p>'
                          '<img src="https://tracker.example/pixel.gif">')
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            text = " ".join(text for (text,) in conn.execute(
                "SELECT text FROM texts WHERE route='M'"))
        self.assertIn("Mietvertrag Wohnung", text)
        self.assertNotIn("tracker.example", text)

    def test_html_body_drops_inline_hidden_text_without_touching_parts(self):
        source_pdf = Path(self.tmp.name) / "invoice.pdf"
        pdf(source_pdf, "Rechnung")
        target = self.message("one:2,", html=True, body="""
            <p>Visible body</p>
            <div style="display:none">display secret</div>
            <div style="visibility: hidden">visibility secret</div>
            <div style="opacity: 0">opacity secret</div>
            <div hidden>attribute secret</div>
            <p style="opacity: 0.5">Half visible</p>
            <p style="color: white">Colour only</p>
            <style>.class-secret { display: none }</style>
            <div class="class-secret">Stylesheet secret stays</div>
        """, parts=[("Rechnung.pdf", source_pdf.read_bytes(), "application/pdf")])
        found = mail.parse(target)
        for text in ("Visible body", "Half visible", "Colour only", "Stylesheet secret stays"):
            self.assertIn(text, found["body"])
        for text in ("display secret", "visibility secret", "opacity secret",
                     "attribute secret"):
            self.assertNotIn(text, found["body"])
        self.assertEqual([part["number"] for part in found["parts"]], [0])

    def test_font_size_zero_layout_container_keeps_visible_children(self):
        target = self.message("one:2,", html=True, body=(
            '<div style="font-size:0px"><p style="font-size:14px">Visible invoice</p></div>'
            '<div style="display:none">Hidden secret</div>'))
        found = mail.parse(target)
        self.assertIn("Visible invoice", found["body"])
        self.assertNotIn("Hidden secret", found["body"])

    def test_mail_text_drops_invisible_characters(self):
        target = self.message(
            "one:2,", subject="S\u200bubject",
            body="A\u200bB\x07\u202e\ue000\u0378\U000e0041\tC\nD")
        found = mail.parse(target)
        self.assertEqual(found["subject"], "Subject")
        self.assertEqual(found["body"], "AB\tC\nD\n")

    def test_an_attachment_is_one_document_however_many_mails_carry_it(self):
        self.use_maildir()
        source = Path(self.tmp.name) / "invoice.pdf"
        pdf(source, "Rechnung 2026")
        payload = source.read_bytes()
        self.message("one:2,", body="anbei", subject="Rechnung",
                     parts=[("Rechnung.pdf", payload, "application/pdf")])
        self.message("two:2,", body="noch einmal", subject="Rechnung erneut",
                     parts=[("Rechnung.pdf", payload, "application/pdf")])
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            digest = conn.execute("SELECT DISTINCT hash FROM parts").fetchone()[0]
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM parts WHERE hash=?",
                                          (digest,)).fetchone(), (2,))
            self.assertEqual(conn.execute("SELECT kind, pages FROM documents WHERE hash=?",
                                          (digest,)).fetchone(), ("file", 1))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM pages WHERE hash=?",
                                          (digest,)).fetchone(), (1,))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM paths WHERE hash=?",
                                          (digest,)).fetchone(), (0,))

        self.embedded.clear()
        Path(self.docs / "archived.pdf").write_bytes(payload)
        self.ingest()
        self.assertEqual(self.embedded, [])
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM paths WHERE hash=?",
                                          (digest,)).fetchone(), (1,))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM located WHERE hash=?",
                                          (digest,)).fetchone(), (3,))

    def test_an_html_attachment_is_read_as_text(self):
        self.use_maildir()
        self.message("one:2,", body="siehe Anhang",
                     parts=[("terms.html", b"<p>Mietvertrag Bedingungen</p>", "text/html")])
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            kind, text = conn.execute(
                "SELECT d.kind, t.text FROM documents d JOIN texts t ON t.hash = d.hash "
                "WHERE d.kind = 'text'").fetchone()
        self.assertEqual(kind, "text")
        self.assertIn("Mietvertrag Bedingungen", text)

    def test_office_and_csv_attachments_are_converted_from_bytes(self):
        self.use_maildir()
        docx = subprocess.run(["pandoc", "--sandbox", "-f", "markdown", "-t", "docx",
                               "-o", "-"], input="# Mietvertrag\n\nKündigungsfrist\n".encode(),
                              capture_output=True, check=True).stdout
        self.message("one:2,", body="siehe Anhänge", parts=[
            ("Vertrag.docx", docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            ("Bedingungen.csv", "Mietvertrag,Bedingungen\nKündigung,Frist\n".encode(),
             "text/csv")])
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            texts = "\n".join(text for (text,) in conn.execute(
                "SELECT text FROM texts WHERE route='D'"))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM paths WHERE origin NOT IN "
                                          "('scan', 'mail')").fetchone(), (0,))
        self.assertIn("Kündigungsfrist", texts)
        self.assertIn("Bedingungen", texts)
        self.assert_integrity()

    def test_images_are_embedded_before_text_and_a_bad_file_does_not_stop_them(self):
        self.use_maildir()
        source = Path(self.tmp.name) / "invoice.pdf"
        pdf(source, "Rechnung 2026")
        self.message("one:2,", body="anbei", subject="Rechnung",
                     parts=[("broken.png", b"\x89PNG\r\n\x1a\nnot an image", "image/png"),
                            ("Rechnung.pdf", source.read_bytes(), "application/pdf")])
        order = []
        with mock.patch.object(models, "embed_page",
                               lambda png: order.append("image") or [1.0, 0.0, 0.0, 0.0]), \
                mock.patch.object(models, "embed_text",
                                  lambda text: order.append("text") or [0.0, 1.0, 0.0, 0.0]):
            self.ingest()
        self.assertIn("image", order)
        self.assertEqual(order.index("image"), 0)
        self.assertLess(max(i for i, kind in enumerate(order) if kind == "image"),
                        order.index("text"))

    def test_ask_returns_a_converted_attachment_without_an_image(self):
        self.use_maildir()
        self.message("one:2,", body="siehe Anhang",
                     parts=[("terms.html", b"<p>Mietvertrag Bedingungen</p>", "text/html")])
        self.ingest()
        found = [d for d in self.asked("mail") if d["kind"] == "attachment"]
        self.assertEqual(len(found), 1)
        self.assertNotIn("image", found[0]["pages"][0])
        self.assertIn("Mietvertrag Bedingungen", found[0]["pages"][0]["text"])

    def test_a_webp_attachment_is_not_discarded_before_rendering(self):
        self.use_maildir()
        payload = base64.b64decode("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=")
        self.assertEqual(mail.signature(payload), ".webp")
        self.message("one:2,", body="anbei",
                     parts=[("Rechnung.webp", payload, "image/webp")])
        output = self.ingest()
        self.assertIn("kept, not indexed: Rechnung.webp", output)
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT d.kind, d.pages FROM documents d "
                                          "JOIN parts c ON c.hash=d.hash").fetchone(),
                             ("file", 0))
        self.assert_integrity()

    def test_a_headerless_mail_keeps_its_body_when_retagged(self):
        self.use_maildir()
        target = self.maildir / "cur" / "empty-headers:2,"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"Content-Type: text/plain\r\n\r\nBody first\r\n")
        self.ingest()
        digest = self.digest_of("empty-headers:2,")
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(store.page_text(conn, digest, 1), ("M", ""))
            self.assertEqual(store.page_text(conn, digest, 2), ("M", "Body first"))
        with self.tagged({"": ["inbox"]}):
            self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertIn("Mailboxes: inbox", store.page_text(conn, digest, 1)[1])
            self.assertEqual(store.page_text(conn, digest, 2), ("M", "Body first"))

            conn.execute("DELETE FROM texts WHERE hash=? AND page=1", (digest,))
            conn.execute("DELETE FROM pages WHERE hash=? AND page=1", (digest,))
            conn.execute("UPDATE texts SET page=1 WHERE hash=? AND page=2", (digest,))
            conn.execute("UPDATE pages SET page=1 WHERE hash=? AND page=2", (digest,))
            conn.execute("UPDATE documents SET pages=1 WHERE hash=?", (digest,))
            conn.execute("UPDATE mails SET mailboxes='' WHERE hash=?", (digest,))
            conn.commit()
        with self.tagged({"": ["archive"]}):
            self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(store.page_text(conn, digest, 1), ("M", "Body first"))

    def test_spam_is_never_indexed(self):
        self.use_maildir()
        self.message("one:2,", body="Gewinn", subject="Gewinn",
                     message_id="<spam@example.com>")
        with mock.patch.object(mail, "tags", lambda roots: {"spam@example.com": ["spam"]}):
            self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM documents").fetchone(), (0,))

    def tagged(self, mapping):
        return mock.patch.object(mail, "tags", lambda roots: mapping)

    def digest_of(self, name):
        with store.connect(cli.DATABASE) as conn:
            return conn.execute("SELECT hash FROM paths WHERE origin='mail' AND path LIKE ?",
                                (f"%/{name}",)).fetchone()[0]

    def rows(self, table, digest):
        with store.connect(cli.DATABASE) as conn:
            return conn.execute(f"SELECT COUNT(*) FROM {table} WHERE hash=?",
                                (digest,)).fetchone()[0]

    def test_replacing_a_message_file_forgets_its_old_content(self):
        self.use_maildir()
        source_pdf = Path(self.tmp.name) / "invoice.pdf"
        pdf(source_pdf, "Rechnung")
        self.message("one:2,", body="old body", subject="old",
                     parts=[("Rechnung.pdf", source_pdf.read_bytes(), "application/pdf")])
        self.ingest()
        old = self.digest_of("one:2,")
        with store.connect(cli.DATABASE) as conn:
            attached = conn.execute("SELECT hash FROM parts").fetchone()[0]
        self.message("one:2,", body="new body", subject="new", message_id="<new@example.com>")
        self.ingest()
        self.assertEqual(self.rows("documents", old), 0)
        self.assertEqual(self.rows("documents", attached), 0)
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT subject FROM mails").fetchone(), ("new",))
        self.assert_integrity()

    def test_replacing_a_message_with_spam_forgets_the_old_content(self):
        self.use_maildir()
        target = self.message("one:2,", body="old body", subject="old")
        self.ingest()
        old = self.digest_of("one:2,")
        self.message("one:2,", body="Gewinn", subject="Gewinn", message_id="<spam@example.com>")
        with self.tagged({"spam@example.com": ["spam"]}):
            self.ingest()
        self.assertEqual(self.rows("documents", old), 0)
        self.assertEqual(self.rows("documents", store.content_hash(target)), 0)
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM paths").fetchone(), (0,))
            self.assertEqual(conn.execute("SELECT reason FROM skipped").fetchone(), ("unsafe",))
        self.assert_integrity()

    def test_forgetting_the_last_carrier_prunes_every_removed_mail_identity(self):
        self.use_maildir()
        source_pdf = Path(self.tmp.name) / "invoice.pdf"
        pdf(source_pdf, "Rechnung")
        payload = source_pdf.read_bytes()
        first = self.message("one:2,", body="anbei", subject="first",
                             parts=[("Rechnung.pdf", payload, "application/pdf")])
        second = self.message("two:2,", body="noch einmal", subject="second",
                              parts=[("Rechnung.pdf", payload, "application/pdf")])
        self.message("three:2,", body="bleibt", subject="bleibt")
        self.ingest()
        first_digest = self.digest_of("one:2,")
        second_digest = self.digest_of("two:2,")
        with store.connect(cli.DATABASE) as conn:
            attached = conn.execute("SELECT DISTINCT hash FROM parts").fetchone()[0]
        first.unlink()
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertIsNotNone(conn.execute("SELECT removed FROM mails WHERE hash=?",
                                              (first_digest,)).fetchone()[0])
        second.unlink()
        self.ingest()
        for digest in (first_digest, second_digest, attached):
            self.assertEqual(self.rows("documents", digest), 0)
        self.assert_integrity()

    def test_mail_removed_from_the_server_is_forgotten_at_once(self):
        self.use_maildir()
        target = self.message("one:2,", body="Mietvertrag", subject="Mietvertrag")
        self.message("two:2,", body="bleibt", subject="bleibt")
        self.message("three:2,", body="bleibt auch", subject="bleibt auch")
        self.ingest()
        digest = self.digest_of("one:2,")
        target.unlink()
        self.assertIn("1 forgotten, removed from the server", self.ingest())
        for table in ("documents", "texts", "mails", "paths", "pages"):
            self.assertEqual(self.rows(table, digest), 0, table)

    def test_a_folder_that_vanishes_at_once_forgets_nothing(self):
        self.use_maildir()
        first = self.message("one:2,", body="a", subject="a")
        second = self.message("two:2,", body="b", subject="b")
        self.ingest()
        first.unlink()
        second.unlink()
        self.assertIn("vanished, kept until the folder looks whole", self.ingest())
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM mails").fetchone(), (2,))

    def test_a_renamed_or_touched_mail_is_not_read_again(self):
        self.use_maildir()
        target = self.message("one:2,", body="Mietvertrag", subject="Mietvertrag")
        self.ingest()
        read = target.with_name("one:2,S")
        target.rename(read)
        os.utime(read, (1, 1))
        output = self.ingest()
        self.assertEqual(self.embedded, [])
        self.assertIn("1 unchanged", output)
        with store.connect(cli.DATABASE) as conn:
            names = [Path(path).name for (path,) in conn.execute(
                "SELECT path FROM paths WHERE origin='mail'")]
        self.assertEqual(names, ["one:2,S"])

    def test_an_interrupted_mail_leaves_nothing_half_written(self):
        self.use_maildir()
        source = Path(self.tmp.name) / "invoice.pdf"
        pdf(source, "Rechnung")
        self.message("one:2,", body="anbei", subject="Rechnung",
                     parts=[("Rechnung.pdf", source.read_bytes(), "application/pdf")])
        with mock.patch.object(mail, "attach", side_effect=OSError("disk full")):
            self.assertIn("1 unreadable", self.ingest())
        with store.connect(cli.DATABASE) as conn:
            for table in ("mails", "texts", "documents", "paths"):
                self.assertEqual(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone(),
                                 (0,), table)
        self.assertIn("1 new", self.ingest())
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM parts").fetchone(), (1,))

    def test_a_tag_holding_spaces_is_one_mailbox_and_costs_nothing_on_the_next_run(self):
        self.use_maildir()
        self.message("one:2,", body="Mietvertrag", subject="Mietvertrag",
                     message_id="<one@example.com>")
        with self.tagged({"one@example.com": ["Energy Access Explorer", "inbox"]}):
            self.ingest()
            self.ingest()
            self.assertEqual(self.embedded, [])
        digest = self.digest_of("one:2,")
        with store.connect(cli.DATABASE) as conn:
            self.assertIn("Mailboxes: Energy Access Explorer, inbox",
                          store.page_text(conn, digest, 1)[1])
            path = conn.execute("SELECT path FROM paths WHERE hash=?", (digest,)).fetchone()[0]
        with redirect_stdout(output := io.StringIO()):
            cli.read(path)
        self.assertEqual(json.loads(output.getvalue())["mail"]["mailboxes"],
                         ["Energy Access Explorer", "inbox"])

    def test_a_deletion_first_dated_now_does_not_expire_old_mail(self):
        self.use_maildir()
        self.message("one:2,", body="Mietvertrag", subject="Mietvertrag",
                     message_id="<one@example.com>")
        with self.tagged({"one@example.com": ["inbox"]}):
            self.ingest()
        digest = self.digest_of("one:2,")
        with store.connect(cli.DATABASE) as conn:
            conn.execute("UPDATE mails SET deleted=NULL, mailboxes='[\"deleted\"]' WHERE hash=?",
                         (digest,))
            conn.commit()
        with self.tagged({"one@example.com": ["deleted"]}):
            output = self.ingest()
        with store.connect(cli.DATABASE) as conn:
            deleted = conn.execute("SELECT deleted FROM mails WHERE hash=?", (digest,)).fetchone()[0]
        self.assertAlmostEqual(deleted, time.time(), delta=60)  # not the message's own date
        self.assertEqual(self.rows("documents", digest), 1)
        self.assertNotIn("forgotten", output)

    def test_deleted_mail_is_kept_a_month_then_forgotten_with_what_only_it_carried(self):
        self.use_maildir()
        source = Path(self.tmp.name) / "invoice.pdf"
        pdf(source, "Rechnung")
        self.message("one:2,", body="Mietvertrag", subject="Mietvertrag",
                     parts=[("Rechnung.pdf", source.read_bytes(), "application/pdf")],
                     message_id="<one@example.com>")
        with self.tagged({"one@example.com": ["inbox"]}):
            self.ingest()
        digest = self.digest_of("one:2,")
        with store.connect(cli.DATABASE) as conn:
            attached = conn.execute("SELECT hash FROM parts").fetchone()[0]
        with self.tagged({"one@example.com": ["deleted"]}):
            self.ingest()
        self.assertEqual(len(self.embedded), 1)  # the header page, which names the mailbox
        with store.connect(cli.DATABASE) as conn:
            mailboxes, deleted = conn.execute(
                "SELECT mailboxes, deleted FROM mails WHERE hash=?", (digest,)).fetchone()
            text = conn.execute("SELECT text FROM texts WHERE hash=? AND page=1",
                                (digest,)).fetchone()[0]
            self.assertEqual(mail.unpack_tags(mailboxes), {"deleted"})
            self.assertIn("Mailboxes: deleted", text)
            self.assertAlmostEqual(deleted, time.time(), delta=60)
            conn.execute("UPDATE mails SET deleted=? WHERE hash=?",
                         (deleted - 31 * 86400, digest))
            conn.commit()
        with self.tagged({"one@example.com": ["deleted"]}):
            self.assertIn("1 forgotten a month after deletion", self.ingest())
        for digest_ in (digest, attached):
            self.assertEqual(self.rows("documents", digest_), 0)
        self.assert_integrity()
        with mock.patch.object(mail, "parse", side_effect=AssertionError("read again")), \
                self.tagged({"one@example.com": ["deleted"]}):
            self.assertIn("deleted over a month ago, left out", self.ingest())

    def test_a_filed_copy_outlives_the_mail_that_brought_it(self):
        self.use_maildir()
        source = Path(self.tmp.name) / "invoice.pdf"
        pdf(source, "Rechnung")
        target = self.message("one:2,", body="anbei", subject="Rechnung",
                              parts=[("Rechnung.pdf", source.read_bytes(), "application/pdf")])
        self.message("two:2,", body="a", subject="a")
        self.message("three:2,", body="b", subject="b")
        self.ingest()
        mail_digest = self.digest_of("one:2,")
        with store.connect(cli.DATABASE) as conn:
            attached = conn.execute("SELECT hash FROM parts").fetchone()[0]
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("DELETE FROM documents WHERE hash=?", (mail_digest,))
            conn.rollback()
        (self.docs / "archived.pdf").write_bytes(source.read_bytes())
        self.ingest()
        target.unlink()
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            origins = [origin for (origin,) in conn.execute(
                "SELECT origin FROM paths WHERE hash=?", (attached,))]
            self.assertEqual(origins, ["scan"])
            self.assertIsNotNone(conn.execute("SELECT removed FROM mails WHERE hash=?",
                                              (mail_digest,)).fetchone()[0])
            where, subject, _sender, _sent, removed = store.arrived_with(conn, attached)[0]
            self.assertIsNone(where)
            self.assertEqual(subject, "Rechnung")
            self.assertIsNotNone(removed)
        self.assertEqual(self.rows("pages", attached), 1)
        for scope in ("mail", "document"):
            found = [d for d in self.asked(scope)
                     if Path(d["path"]).name == "archived.pdf"]
            self.assertEqual(len(found), 1, scope)
            self.assertEqual(found[0]["kind"], "document")
            self.assertNotIn("path", found[0]["arrived_with"][0])
            self.assertIn("removed", found[0]["arrived_with"][0])

        (self.docs / "archived.pdf").unlink()
        self.ingest()
        self.assertEqual(self.rows("documents", attached), 0)
        self.assertEqual(self.rows("documents", mail_digest), 0)
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM parts").fetchone(), (0,))
        self.assert_integrity()

    def test_mail_marked_spam_after_indexing_is_forgotten_and_not_read_again(self):
        self.use_maildir()
        self.message("one:2,", body="Gewinn", subject="Gewinn", message_id="<one@example.com>")
        self.ingest()
        digest = self.digest_of("one:2,")
        with self.tagged({"one@example.com": ["spam"]}):
            self.assertIn("1 spam left out", self.ingest())
        self.assertEqual(self.rows("documents", digest), 0)
        with mock.patch.object(mail, "parse", side_effect=AssertionError("read again")), \
                self.tagged({"one@example.com": ["spam"]}):
            self.assertIn("1 spam left out", self.ingest())

    def test_a_mail_with_nothing_in_it_leaves_no_work(self):
        self.use_maildir()
        target = self.maildir / "cur" / "empty:2,"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"\r\n")
        self.ingest()
        self.assertIn("every page is embedded and read", self.ingest())

    def test_text_without_spaces_is_cut_at_the_limit(self):
        pieces = mail.chunks("x" * 5000)
        self.assertEqual([len(piece) for piece in pieces], [2000, 2000, 1000])

    def test_a_csv_starting_with_bm_stays_text(self):
        self.assertIsNone(mail.signature(b"BMW,Audi,VW\n1,2,3\n" * 3))
        self.assertEqual(mail.unwrap(b"BMW,Audi\n")[1], None)

    def test_notmuch_ids_and_tags_are_decoded(self):
        found = mail.parse_dump("#notmuch-dump batch-tag:3 tags\n"
                                "+Arbeitslos%201 +inbox -- id:abc%20def@example.com\n")
        self.assertEqual(found, {"abc def@example.com": ["Arbeitslos 1", "inbox"]})

    def test_a_reply_read_before_its_parent_shares_its_thread(self):
        self.use_maildir()
        reply = self.message("a-reply:2,", body="Antwort", subject="Re: Frage",
                             message_id="<reply@example.com>")
        raw = reply.read_bytes().replace(
            b"Message-ID:", b"References: <root@example.com>\r\nMessage-ID:", 1)
        reply.write_bytes(raw)
        self.message("b-root:2,", body="Frage", subject="Frage",
                     message_id="<root@example.com>")
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            threads = {thread for (thread,) in conn.execute("SELECT thread FROM mails")}
        self.assertEqual(threads, {"root@example.com"})

    def test_scoped_ask_reaches_documents_behind_many_mails(self):
        self.use_maildir()
        for number in range(60):
            self.message(f"m{number}:2,", body="", subject=f"Nachricht {number}")
        pdf(self.docs / "letter.pdf", "Mietvertrag")
        with mock.patch.object(models, "embed_text", lambda text: [0.0, 1.0, 1.0, 0.0]):
            self.ingest()
        with mock.patch.object(models, "embed_question", lambda q: [0.0, 1.0, 1.0, 0.0]), \
                mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                redirect_stdout(output := io.StringIO()):
            cli.ask("mietvertrag", "document")
        answer = json.loads(output.getvalue())
        self.assertEqual([Path(d["path"]).name for d in answer["documents"]], ["letter.pdf"])

    def test_a_second_ingest_is_refused_while_one_runs(self):
        with open(cli.DATABASE.with_suffix(".lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(SystemExit):
                cli.ingest()


class Echo(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        reply = json.dumps({"path": self.path, "body": body,
                            "key": self.headers["Authorization"]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass


class EndpointTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.socket = os.path.join(self.tmp.name, "s")

    def serve(self, server):
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def post(self, base, **env):
        with mock.patch.object(models, "BASE_URL", base), \
                mock.patch.dict(os.environ, {"OMLX_API_KEY": "k", **env}):
            return models.request("/embeddings", {"model": "m"})

    def expected(self):
        return {"path": "/v1/embeddings", "body": {"model": "m"}, "key": "Bearer k"}

    def test_unix_socket(self):
        self.serve(socketserver.UnixStreamServer(self.socket, Echo))
        proxy = "http://127.0.0.1:9"
        self.assertEqual(self.post(f"unix://{self.socket}", http_proxy=proxy),
                         self.expected())

    def test_http_url(self):
        server = socketserver.TCPServer(("127.0.0.1", 0), Echo)
        self.serve(server)
        base = f"http://127.0.0.1:{server.server_address[1]}/v1"
        self.assertEqual(self.post(base, no_proxy="127.0.0.1"), self.expected())

    def test_missing_socket_is_reported(self):
        with self.assertRaisesRegex(SystemExit, "not reachable at unix://"):
            self.post(f"unix://{self.socket}")


class SummaryModelTest(unittest.TestCase):
    def test_summary_request_disables_and_strips_thinking(self):
        response = {"choices": [{"finish_reason": "stop", "message": {
            "content": "<think>private reasoning</think>\nReceipt for €12."}}]}
        with mock.patch.object(models, "SUMMARIZER", "test-summarizer"), \
                mock.patch.object(models, "request", return_value=response) as request:
            self.assertEqual(models.summarize("document text"), "Receipt for €12.")
        request.assert_called_once_with("/chat/completions", {
            "model": "test-summarizer", "max_tokens": 250, "temperature": 0,
            "chat_template_kwargs": {"enable_thinking": False},
            "messages": [{"role": "system", "content": models.SUMMARY_PROMPT},
                         {"role": "user", "content": "document text"}],
        })
        self.assertNotIn("tools", request.call_args.args[1])

    def test_summary_cleaning_removes_urls_invisible_characters_and_caps_bytes(self):
        text = ("Title\u200b\u202e\ue000\u0378\x07: visible\n"
                "Web: https://example.com/a www.example.com\n"
                "Mail: mailto:user@example.com\n"
                "Tab:\tkept")
        self.assertEqual(models.clean_summary(text),
                         "Title: visible\nWeb:\nMail:\nTab:\tkept")
        self.assertEqual(models.clean_summary("https://example.com"), "")
        self.assertEqual(len(models.clean_summary("€" * 1000).encode()),
                         models.SUMMARY_BYTES)

    def test_summary_cleaning_keeps_ordinary_colon_values(self):
        text = "IBAN:DE89370400440532013000\nRef.:AB-1234\nTotal:950 EUR"
        self.assertEqual(models.clean_summary(text), text)

    def test_a_length_limited_summary_ends_at_the_last_full_sentence(self):
        response = {"choices": [{"finish_reason": "length", "message": {
            "content": "First sentence. Second sentence! An unfinished"}}]}
        with mock.patch.object(models, "request", return_value=response):
            self.assertEqual(models.summarize("document text"),
                             "First sentence. Second sentence!")


class IngestTest(Fixtures):
    def test_the_database_rejects_a_dangling_location(self):
        with store.connect(cli.DATABASE) as conn:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO paths(path, hash, origin) VALUES ('/x', 'none', 'scan')")

    def test_a_part_can_only_name_a_mail_as_its_carrier(self):
        with store.connect(cli.DATABASE) as conn:
            conn.execute("INSERT INTO documents(hash, kind) VALUES ('file', 'file')")
            conn.execute("INSERT INTO documents(hash, kind) VALUES ('mail', 'mail')")
            conn.execute("INSERT INTO mails(hash) VALUES ('mail')")
            conn.execute("INSERT INTO documents(hash, kind) VALUES ('other', 'mail')")
            conn.commit()
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO parts(hash, mail_hash, part, name) "
                             "VALUES ('file', 'other', 0, 'a.pdf')")
            conn.rollback()
            conn.execute("INSERT INTO parts(hash, mail_hash, part, name) "
                         "VALUES ('file', 'mail', 0, 'a.pdf')")
            conn.commit()

    def test_a_mail_with_parts_cannot_be_deleted(self):
        with store.connect(cli.DATABASE) as conn:
            conn.execute("INSERT INTO documents(hash, kind) VALUES ('file', 'file')")
            conn.execute("INSERT INTO documents(hash, kind) VALUES ('mail', 'mail')")
            conn.execute("INSERT INTO mails(hash) VALUES ('mail')")
            conn.execute("INSERT INTO parts(hash, mail_hash, part, name) "
                         "VALUES ('file', 'mail', 0, 'a.pdf')")
            conn.commit()
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("DELETE FROM documents WHERE hash='mail'")
            conn.rollback()
            conn.execute("DELETE FROM documents WHERE hash='file'")
            conn.commit()
            conn.execute("DELETE FROM documents WHERE hash='mail'")
            conn.commit()
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM mails").fetchone(), (0,))

    def test_a_mail_location_must_belong_to_a_mail(self):
        with store.connect(cli.DATABASE) as conn:
            conn.execute("INSERT INTO documents(hash, kind) VALUES ('file', 'file')")
            conn.commit()
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO paths(path, hash, origin) "
                             "VALUES ('/cur/one:2,', 'file', 'mail')")
            conn.rollback()
            conn.execute("INSERT INTO paths(path, hash, origin) "
                         "VALUES ('/docs/a.pdf', 'file', 'scan')")
            conn.commit()
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("UPDATE paths SET origin='mail' WHERE hash='file'")

    def test_second_run_changes_nothing(self):
        pdf(self.docs / "a.pdf", "one", "two")
        self.ingest()
        self.assertEqual(len(self.embedded), 2)
        output = self.ingest()
        self.assertEqual(self.embedded, [])
        self.assertIn("every page is embedded and read", output)

    def test_move_between_folders_keeps_vectors(self):
        pdf(self.intake / "scan.pdf", "letter")
        self.ingest()
        (self.intake / "scan.pdf").rename(self.docs / "2026-01-02-letter.pdf")
        output = self.ingest()
        self.assertEqual(self.embedded, [])
        self.assertIn("1 moved", output)
        self.assertEqual(self.paths(), {"2026-01-02-letter.pdf"})
        with store.connect(cli.DATABASE) as conn:
            history = {Path(path).name: gone for path, gone in
                       conn.execute("SELECT path, gone FROM paths")}
        self.assertIsNotNone(history["scan.pdf"])

    def test_deleted_file_keeps_its_text_and_says_when_it_went(self):
        pdf(self.docs / "a.pdf", "Mietvertrag", "Anlage")
        pdf(self.docs / "b.pdf", "b")
        self.ingest()
        (self.docs / "a.pdf").unlink()
        self.assertIn("1 removed", self.ingest())
        with store.connect(cli.DATABASE) as conn:
            hits = store.nearest_pages(conn, [1.0, 2.0, 0.0, 0.0], 5)
            self.assertEqual({Path(hit[0]).name for hit in hits}, {"a.pdf", "b.pdf"})
            self.assertIsNotNone([gone for path, _h, gone, _p, _d, _k in hits
                                  if Path(path).name == "a.pdf"][0])
        output = io.StringIO()
        with mock.patch.object(models, "embed_question", lambda q: [1.0, 2.0, 0.0, 0.0]), \
                mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                redirect_stdout(output):
            cli.ask("mietvertrag")
        document = json.loads(output.getvalue())["documents"][0]
        self.assertEqual(Path(document["path"]).name, "a.pdf")
        self.assertRegex(document["removed"], r"^\d{4}-\d\d-\d\dT")
        pages = {page["page"]: page for page in document["pages"]}
        self.assertNotIn("image", pages[1])
        self.assertEqual(pages[2]["text"], "text of a.pdf page 2")
        output = io.StringIO()
        with redirect_stdout(output):
            cli.read("a.pdf")
        found = json.loads(output.getvalue())
        self.assertEqual(found["page_count"], 2)
        self.assertRegex(found["paths"][0]["removed"], r"^\d{4}-\d\d-\d\dT")
        self.assertEqual(found["pages"][0]["text"], "text of a.pdf page 1")

    def test_a_file_coming_back_is_removed_from_the_history(self):
        pdf(self.docs / "a.pdf", "a")
        self.ingest()
        content = (self.docs / "a.pdf").read_bytes()
        (self.docs / "a.pdf").unlink()
        self.ingest()
        (self.docs / "a.pdf").write_bytes(content)
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            gone = [row for row in conn.execute("SELECT gone FROM paths")]
        self.assertEqual(gone, [(None,)])

    def test_interrupted_run_resumes_at_the_missing_page(self):
        pdf(self.docs / "a.pdf", "one", "two", "three")
        calls = []

        def stop_on_second(png):
            calls.append(png)
            if len(calls) == 2:
                raise KeyboardInterrupt
            return [1.0, float(len(calls)), 0.0, 0.0]

        with mock.patch.object(models, "embed_page", stop_on_second), \
                self.assertRaises(KeyboardInterrupt), redirect_stdout(io.StringIO()), \
                redirect_stderr(io.StringIO()):
            cli.ingest()
        self.ingest()
        self.assertEqual(len(self.embedded), 2)

    def test_a_refused_page_does_not_stop_the_lane(self):
        pdf(self.docs / "a.pdf", "one", "two", "three")
        calls = []

        def refuse_second(png):
            calls.append(png)
            if len(calls) == 2:
                raise RuntimeError("oMLX /embeddings: 500")
            return [1.0, float(len(calls)), 0.0, 0.0]

        with mock.patch.object(models, "embed_page", refuse_second):
            output = self.ingest()
        self.assertEqual(len(calls), 3)
        self.assertIn("not done, retried next time: page 2", output)
        self.ingest()
        self.assertEqual(len(self.embedded), 1)

    def test_layer_text_the_rules_no_longer_accept_is_read_again(self):
        path = self.docs / "white.pdf"
        document = pymupdf.open()
        document.new_page().insert_text((72, 72), "versteckte Worte " * 10, color=(1, 1, 1))
        document.save(path)
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            conn.execute("UPDATE texts SET route='L', text='versteckte Worte'")
            conn.execute("DELETE FROM meta WHERE key='rules'")
            conn.commit()
        output = self.ingest()
        self.assertIn("1 pages hide text in their layer", output)
        self.assertEqual(self.read, [("white.pdf", 1)])
        self.ingest()
        self.assertEqual(self.read, [])

    def test_unread_pages_are_read_without_embedding_again(self):
        pdf(self.docs / "a.pdf", "one", "two")
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            conn.execute("DELETE FROM texts WHERE page = 2")
        self.ingest()
        self.assertEqual((self.embedded, self.read), ([], [("a.pdf", 2)]))

    def test_edited_file_is_indexed_again(self):
        pdf(self.docs / "a.pdf", "draft")
        self.ingest()
        pdf(self.docs / "a.pdf", "final", "annex")
        self.ingest()
        self.assertEqual(len(self.embedded), 2)

    def test_hidden_and_tooling_folders_are_skipped(self):
        pdf(self.docs / ".venv" / "lib" / "x.pdf", "x")
        pdf(self.docs / "tool" / "node_modules" / "y.pdf", "y")
        pdf(self.docs / "z.pdf", "z")
        self.ingest()
        self.assertEqual(self.paths(), {"z.pdf"})

    def test_a_marked_folder_is_skipped_and_its_files_are_forgotten_not_removed(self):
        pdf(self.docs / "eBooks" / "novel.pdf", "chapter")
        pdf(self.docs / "eBooks" / "series" / "part.pdf", "part")
        pdf(self.docs / "z.pdf", "z")
        self.ingest()
        (self.docs / "eBooks" / ".indexignore").touch()
        self.assertIn("2 excluded", self.ingest())
        self.assertEqual(self.paths(), {"z.pdf"})
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM paths").fetchone(), (1,))
        (self.docs / "eBooks" / ".indexignore").unlink()
        self.embedded.clear()
        self.ingest()
        self.assertEqual(self.paths(), {"novel.pdf", "part.pdf", "z.pdf"})
        self.assertEqual(self.embedded, [])

    def test_missing_folder_stops_before_forgetting_paths(self):
        pdf(self.intake / "a.pdf", "a")
        self.ingest()
        self.intake.rename(self.intake.with_name("elsewhere"))
        with self.assertRaises(SystemExit):
            self.ingest()
        self.assertEqual(self.paths(), {"a.pdf"})

    def test_index_holds_one_embedder(self):
        pdf(self.docs / "a.pdf", "a")
        self.ingest()
        pdf(self.docs / "b.pdf", "b")
        with mock.patch.object(models, "EMBEDDER", "another-model"), \
                self.assertRaises(SystemExit):
            self.ingest()


    def test_find_matches_exact_text(self):
        pdf(self.docs / "a.pdf", "Steuer")
        pdf(self.docs / "b.pdf", "other")
        self.ingest()
        output = io.StringIO()
        with redirect_stdout(output):
            cli.find('"text of a.pdf"')
        text = output.getvalue()
        self.assertIn("a.pdf", text)
        self.assertNotIn("b.pdf", text)

    def test_find_rejects_an_empty_expression(self):
        pdf(self.docs / "a.pdf", "page")
        self.ingest()
        with self.assertRaises(SystemExit):
            cli.find('')

    def test_find_punctuation_words_are_phrases(self):
        pdf(self.docs / "a.pdf", "Steuer")
        pdf(self.docs / "b.pdf", "other")
        self.ingest()
        output = io.StringIO()
        with redirect_stdout(output):
            cli.find("a.pdf")  # dots would be a syntax error as FTS5
        text = output.getvalue()
        self.assertIn("a.pdf", text)
        self.assertNotIn("b.pdf", text)

    def test_read_gives_every_page_and_the_document_metadata(self):
        pdf(self.docs / "letter.pdf", "Mietvertrag Musterstraße", "Anlage")
        self.ingest()
        output = io.StringIO()
        with redirect_stdout(output):
            cli.read("letter")  # a fragment of the path names it
        found = json.loads(output.getvalue())
        self.assertTrue(found["path"].endswith("letter.pdf"))
        self.assertEqual(found["paths"], [{"path": found["path"]}])
        self.assertEqual(len(found["hash"]), 64)
        self.assertGreater(found["size"], 0)
        self.assertRegex(found["modified"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")
        self.assertEqual(found["page_count"], 2)
        self.assertEqual(found["text_pages"], 2)
        self.assertEqual([page["page"] for page in found["pages"]], [1, 2])
        self.assertEqual(found["pages"][0]["source"], "text, exact from the file")
        self.assertEqual(found["pages"][1]["text"], "text of letter.pdf page 2")

    def test_read_refuses_a_name_shared_by_two_documents(self):
        pdf(self.docs / "letter.pdf", "one")
        pdf(self.intake / "letter-copy.pdf", "two")
        self.ingest()
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                cli.read("letter")

    def test_ask_ranks_documents_by_their_best_page(self):
        pdf(self.docs / "letter.pdf", "Mietvertrag Musterstraße", "Anlage")
        pdf(self.docs / "receipt.pdf", "Quittung")
        self.ingest()
        output = io.StringIO()
        with mock.patch.object(models, "embed_question", lambda q: [1.0, 2.0, 0.0, 0.0]), \
                mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                redirect_stdout(output):
            cli.ask("rent contract")
        answer = json.loads(output.getvalue())
        self.assertEqual(answer["question"], "rent contract")
        documents = answer["documents"]
        self.assertEqual(len(documents), 2)
        self.assertTrue(documents[0]["path"].endswith("letter.pdf"))
        self.assertGreaterEqual(documents[0]["score"], documents[1]["score"])
        texts = [page.get("text", "") for doc in documents for page in doc["pages"]]
        self.assertTrue(any("text of letter.pdf page 1" in text for text in texts))
        images = [page["image"] for doc in documents for page in doc["pages"]]
        self.assertEqual(len(images), 3)
        self.assertTrue(all(Path(image).exists() for image in images))

    def test_ask_bytes_is_compact_and_keeps_the_best_documents(self):
        hits = [(f"/docs/document-{document:02}.pdf", f"hash-{document}", None, page,
                 (document * 10 + page) / 1000, "document")
                for document in range(25) for page in range(1, 6)]
        nearest = mock.Mock(return_value=hits)
        with mock.patch.dict(os.environ, {"RAGU_ASK_BYTES": "12000"}), \
                mock.patch.object(models, "embed_question", lambda q: [1.0, 0.0]), \
                mock.patch.object(store, "require_embedder"), \
                mock.patch.object(store, "nearest_pages", nearest), \
                mock.patch.object(store, "arrived_with", lambda conn, digest: []), \
                mock.patch.object(store, "page_text",
                                  lambda conn, digest, page: ("L", "€" * 10000)), \
                mock.patch.object(cli, "rendered", lambda conn, digest, page: None), \
                redirect_stdout(output := io.StringIO()):
            cli.ask("long pages", "document")

        raw = output.getvalue()
        answer = json.loads(raw)
        documents = answer["documents"]
        self.assertEqual(len(raw.splitlines()), 1)
        self.assertLessEqual(len(raw.encode()), 12000)
        self.assertEqual(answer["documents_omitted"], 20 - len(documents))
        self.assertEqual([document["rank"] for document in documents],
                         list(range(1, len(documents) + 1)))
        self.assertEqual(documents[0]["path"], "/docs/document-00.pdf")
        self.assertGreaterEqual(documents[0]["pages_omitted"], 1)
        pages = [page for document in documents for page in document["pages"]]
        self.assertGreater(max(len(page["text"].encode()) for page in pages), 256)
        self.assertTrue(all(len(page["text"].encode()) <= cli.COMPACT_TEXT_BYTES
                            for page in pages))
        self.assertTrue(all(page["text_truncated"] for page in pages))
        nearest.assert_called_once_with(mock.ANY, [1.0, 0.0], cli.PAGES_SEARCHED, "document")

    def test_compact_text_drops_table_padding_without_touching_ordinary_text(self):
        text = ("  well-known   2026-01-02 | stays  \n\n\n"
                "+-----+-----+\n"
                "|  Name  |     |  Alice  |\n"
                "| | | |\n"
                "| --- | --- |\n"
                "| value with   spaces | next |")
        self.assertEqual(cli.cleaned(text),
                         "well-known 2026-01-02 | stays\n\n"
                         "| Name | Alice |\n| value with spaces | next |")

    def test_ask_bytes_cleans_padding_before_clipping(self):
        answer = {"question": "Rechnung", "documents": [{
            "rank": 1, "score": 1.0, "path": "/mail/one", "kind": "mail",
            "pages": [{"page": 1, "score": 1.0,
                       "text": "+-----+\n" * 400 + "| Label | | Value |"}],
        }]}
        compact = cli.compact(answer, 4000)
        page = compact["documents"][0]["pages"][0]
        self.assertEqual(page["text"], "| Label | Value |")
        self.assertNotIn("text_truncated", page)

    def test_ask_bytes_bounds_and_counts_summaries(self):
        answer = {"question": "Rechnung", "documents": [{
            "rank": 1, "score": 1.0, "path": "/docs/a.pdf", "kind": "document",
            "summary": "€" * 2000, "pages": [],
        }]}
        compact = cli.compact(answer, 4000)
        document = compact["documents"][0]
        self.assertLessEqual(len(document["summary"].encode()), cli.COMPACT_SUMMARY_BYTES)
        self.assertTrue(document["summary_truncated"])
        self.assertLessEqual(len(cli.compact_json(compact)), 4000)

    def test_ask_bytes_preserves_mail_metadata_and_images(self):
        mail = {"subject": "Rechnung", "from": "a@example.com", "date": "2026-01-01"}
        answer = {"question": "Rechnung", "documents": [{
            "rank": 1, "score": 1.0, "path": "/mail/one", "kind": "mail", "mail": mail,
            "attachments": [{"name": f"attachment-{n}"} for n in range(6)],
            "arrived_with": [{"subject": f"carrier-{n}"} for n in range(6)],
            "pages": [{"page": n, "score": 1.0, "image": f"/cache/{n}.png",
                       "source": "mail", "text": "€" * 2000} for n in range(1, 6)],
        }]}
        compact = cli.compact(answer, 12000)
        self.assertLessEqual(len(cli.compact_json(compact)), 12000)
        document = compact["documents"][0]
        self.assertEqual(document["mail"], mail)
        self.assertEqual(document["pages"][0]["image"], "/cache/1.png")
        self.assertEqual(len(document["attachments"]), 4)
        self.assertEqual(document["attachments_omitted"], 2)
        self.assertEqual(len(document["arrived_with"]), 4)
        self.assertEqual(document["arrived_with_omitted"], 2)
        self.assertEqual(document["pages_omitted"], 1)
        self.assertTrue(all(page["text_truncated"] for page in document["pages"]))

    def test_ask_bytes_reduces_an_oversized_top_document(self):
        answer = {"question": "Rechnung", "documents": [{
            "rank": 1, "score": 1.0, "path": "/mail/one", "kind": "mail",
            "mail": {"subject": "S" * 10000},
            "pages": [{"page": 1, "score": 1.0, "text": "T" * 10000}],
        }]}
        compact = cli.compact(answer, cli.MIN_ASK_BYTES)
        self.assertLessEqual(len(cli.compact_json(compact)), cli.MIN_ASK_BYTES)
        self.assertEqual(set(compact["documents"][0]),
                         {"rank", "path", "kind", "details_omitted"})
        self.assertTrue(compact["documents"][0]["details_omitted"])

    def test_ask_bytes_bounds_metadata_paths_and_question(self):
        answer = {"question": "Q" * 20000, "documents": [{
            "rank": 1, "score": 1.0, "path": "P" * 20000, "kind": "mail",
            "mail": {"subject": "S" * 20000, "mailboxes": ["M" * 20000]},
            "attachments": [{"path": "A" * 20000}],
            "arrived_with": [{"path": "W" * 20000}],
            "pages": [{"page": 1, "score": 1.0, "image": "I" * 20000,
                       "source": "text", "text": "T" * 20000}],
        }]}
        compact = cli.compact(answer, cli.MIN_ASK_BYTES)
        self.assertLessEqual(len(cli.compact_json(compact)), cli.MIN_ASK_BYTES)
        self.assertEqual(compact,
                         {"error": "ask output did not fit; raise RAGU_ASK_BYTES"})

    def test_ask_bytes_rejects_a_tiny_budget(self):
        with mock.patch.dict(os.environ, {"RAGU_ASK_BYTES": "100"}), \
                self.assertRaisesRegex(SystemExit, "RAGU_ASK_BYTES"):
            cli.ask("question")


class SummaryTest(Fixtures):
    def test_summary_lane_covers_documents_attachments_and_only_long_mail(self):
        self.use_maildir()
        pdf(self.docs / "letter.pdf", "Letter")
        source_pdf = Path(self.tmp.name) / "invoice.pdf"
        pdf(source_pdf, "Rechnung")
        self.message("short:2,", body="anbei", parts=[
            ("Rechnung.pdf", source_pdf.read_bytes(), "application/pdf")])
        self.message("long:2,", body="A long message. " * 150)
        self.ingest()

        with store.connect(cli.DATABASE) as conn:
            short = conn.execute("SELECT hash FROM paths WHERE path LIKE '%/short:2,'").fetchone()[0]
            long = conn.execute("SELECT hash FROM paths WHERE path LIKE '%/long:2,'").fetchone()[0]
            attached = conn.execute("SELECT DISTINCT hash FROM parts").fetchone()[0]
            self.assertIsNone(store.get_summary(conn, short))
            self.assertEqual(store.get_summary(conn, long), "A document summary.")
            self.assertEqual(store.get_summary(conn, attached), "A document summary.")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM summaries").fetchone(), (3,))
            self.assertEqual([row[0] for row in conn.execute(
                "SELECT DISTINCT model FROM summaries")], [models.SUMMARIZER])
        self.assertEqual(len(self.summarized), 3)

    def test_summary_runs_after_embedding_and_ocr(self):
        pdf(self.docs / "letter.pdf", "Letter")
        events = []
        with mock.patch.object(models, "embed_page",
                               lambda png: events.append("embed") or [1.0, 0.0, 0.0, 0.0]), \
                mock.patch.object(cli, "read_page",
                                  lambda content, number: events.append("ocr") or ("L", "text")), \
                mock.patch.object(models, "summarize",
                                  lambda text: events.append("summary") or "Summary"):
            self.ingest()
        self.assertEqual(events, ["embed", "ocr", "summary"])

    def test_summary_input_is_clean_ordered_bounded_and_not_stored_back(self):
        pdf(self.docs / "letter.pdf", "one", "two")

        def padded(content, number):
            tail = "x" * 100 if number == 1 else "€" * 15000
            return "L", (f"page {number}\n+-----+\n| Label | | Value {number} |\n" + tail)

        with mock.patch.object(cli, "read_page", padded):
            self.ingest()
        text = self.summarized[0]
        self.assertEqual(cli.SUMMARY_INPUT_BYTES, 24000)
        self.assertLessEqual(len(text.encode()), cli.SUMMARY_INPUT_BYTES)
        self.assertGreater(len(text.encode()), cli.SUMMARY_INPUT_BYTES - 100)
        self.assertLess(text.index("page 1"), text.index("page 2"))
        self.assertIn("| Label | Value 1 |", text)
        self.assertNotIn("+-----+", text)
        with store.connect(cli.DATABASE) as conn:
            digest = conn.execute("SELECT hash FROM documents").fetchone()[0]
            self.assertIn("| Label | | Value 1 |", store.page_text(conn, digest, 1)[1])
        with mock.patch.object(models, "embed_question", lambda q: [1.0, 1.0, 0.0, 0.0]), \
                mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                redirect_stdout(output := io.StringIO()):
            cli.ask("letter")
        page = json.loads(output.getvalue())["documents"][0]["pages"][0]
        self.assertIn("| Label | | Value 1 |", page["text"])

    def test_one_summary_failure_does_not_stop_the_lane_and_is_resumable(self):
        pdf(self.docs / "a.pdf", "one")
        pdf(self.docs / "b.pdf", "two")
        calls = []

        def fail_first(text):
            calls.append(text)
            if len(calls) == 1:
                raise RuntimeError("refused")
            return "Summary"

        with mock.patch.object(models, "summarize", fail_first):
            output = self.ingest()
            self.assertIn("not done, retried next time:", output)
            with store.connect(cli.DATABASE) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM summaries").fetchone(), (1,))
            self.ingest()
        self.assertEqual(len(calls), 3)
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM summaries").fetchone(), (2,))

    def test_plain_summary_request_does_not_store_a_tool_call_reply(self):
        pdf(self.docs / "letter.pdf", "Letter")
        response = {"choices": [{"finish_reason": "stop", "message": {
            "content": "Do not store",
            "tool_calls": [{"id": "call", "type": "function",
                            "function": {"name": "lookup", "arguments": "{}"}}]}}]}
        with mock.patch.object(models, "request", return_value=response) as request:
            self.ingest()
        self.assertNotIn("tools", request.call_args.args[1])
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM summaries").fetchone(), (0,))

    def test_an_empty_cleaned_summary_is_not_stored(self):
        pdf(self.docs / "letter.pdf", "Letter")
        response = {"choices": [{"finish_reason": "stop",
                                 "message": {"content": "www.example.com"}}]}
        with mock.patch.object(models, "request", return_value=response):
            self.ingest()
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM summaries").fetchone(), (0,))

    def test_ask_and_read_show_the_stored_summary(self):
        pdf(self.docs / "letter.pdf", "Letter")
        self.ingest()
        with redirect_stdout(output := io.StringIO()):
            cli.read("letter")
        self.assertEqual(json.loads(output.getvalue())["summary"], "A document summary.")
        with mock.patch.object(models, "embed_question", lambda q: [1.0, 1.0, 0.0, 0.0]), \
                mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                redirect_stdout(output := io.StringIO()):
            cli.ask("letter")
        self.assertEqual(json.loads(output.getvalue())["documents"][0]["summary"],
                         "A document summary.")

    def test_summarize_command_prints_without_storing(self):
        pdf(self.docs / "letter.pdf", "Letter")
        self.ingest()
        with store.connect(cli.DATABASE) as conn:
            conn.execute("DELETE FROM summaries")
            conn.commit()
        with mock.patch.object(models, "summarize", return_value="Tuned summary") as summarize, \
                redirect_stdout(output := io.StringIO()):
            cli.main(["summarize", "letter"])
        self.assertEqual(output.getvalue(), "Tuned summary\n")
        self.assertEqual(summarize.call_args.args[0], "text of letter.pdf page 1")
        with store.connect(cli.DATABASE) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM summaries").fetchone(), (0,))


class ExportTest(Fixtures):
    def export(self):
        target = Path(self.tmp.name) / "slim.db"
        store.export(cli.DATABASE, target)
        return target

    def vectors(self, conn):
        return {rowid: struct.unpack(f"{len(blob) // 4}f", blob)
                for rowid, blob in conn.execute(
                    "SELECT rowid, embedding FROM page_vectors ORDER BY rowid")}

    def test_export_keeps_tables_and_quantizes_vectors_to_int8(self):
        self.use_maildir()
        self.message("one:2,", body="Mietvertrag", subject="Mietvertrag")
        pdf(self.docs / "letter.pdf", "Mietvertrag als Dokument")
        self.ingest()
        target = self.export()
        with store.connect(cli.DATABASE) as source, store.connect(target) as slim:
            for table in ("documents", "paths", "mails", "parts", "pages", "texts",
                          "summaries"):
                self.assertEqual(
                    source.execute(f"SELECT COUNT(*) FROM {table}").fetchone(),
                    slim.execute(f"SELECT COUNT(*) FROM {table}").fetchone(), table)
            self.assertEqual(
                slim.execute("SELECT value FROM meta WHERE key='vectors'").fetchone(),
                ("int8",))
            self.assertEqual(
                slim.execute("SELECT value FROM meta WHERE key='embedder'").fetchone(),
                source.execute("SELECT value FROM meta WHERE key='embedder'").fetchone())
            self.assertIsNone(
                source.execute("SELECT value FROM meta WHERE key='vectors'").fetchone())
            self.assertEqual(
                source.execute("SELECT vec_length(embedding) FROM page_vectors LIMIT 1").fetchone(),
                (4,))
            self.assertEqual(
                slim.execute("SELECT vec_length(embedding) FROM page_vectors LIMIT 1").fetchone(),
                (4,))
            full = self.vectors(source)
            int8 = {rowid: blob for rowid, blob in slim.execute(
                "SELECT rowid, embedding FROM page_vectors ORDER BY rowid")}
            self.assertEqual(full.keys(), int8.keys())
            for rowid, blob in int8.items():
                self.assertEqual(blob, store.quantized(full[rowid]))

    def test_ask_against_the_export_returns_the_same_best_document(self):
        pdf(self.docs / "letter.pdf", "Mietvertrag Musterstraße")
        pdf(self.docs / "receipt.pdf", "Quittung")
        self.ingest()
        target = self.export()

        def best(database):
            with mock.patch.object(cli, "DATABASE", database), \
                    mock.patch.object(models, "embed_question",
                                      lambda q: [1.0, 2.0, 0.0, 0.0]), \
                    mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"), \
                    redirect_stdout(output := io.StringIO()):
                cli.ask("rechnung")
            return [Path(document["path"]).name
                    for document in json.loads(output.getvalue())["documents"]]

        self.assertEqual(best(cli.DATABASE), best(target))

    def test_rendered_returns_none_for_a_missing_file(self):
        pdf(self.docs / "letter.pdf", "Mietvertrag")
        self.ingest()
        (self.docs / "letter.pdf").unlink()
        with store.connect(cli.DATABASE) as conn:
            digest = conn.execute(
                "SELECT hash FROM documents WHERE kind='file'").fetchone()[0]
            with mock.patch.object(cli, "RENDERS", Path(self.tmp.name) / "renders"):
                self.assertIsNone(cli.rendered(conn, digest, 1))


class ReadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def page(self, text, render_mode=0):
        path = Path(self.tmp.name) / f"mode{render_mode}.pdf"
        document = pymupdf.open()
        document.new_page().insert_text((72, 72), text, render_mode=render_mode)
        document.save(path)
        return path

    def test_visible_layer_is_the_text(self):
        line = "Einkommensteuerbescheid 2025, Finanzamt Musterstadt, Steuernummer 12/345/67890"
        self.assertEqual(read_page(self.page(line), 1), ("L", line))

    def test_white_text_on_a_white_page_is_lost_not_read(self):
        path = Path(self.tmp.name) / "white.pdf"
        document = pymupdf.open()
        document.new_page().insert_text((72, 72), "versteckte Worte " * 10, color=(1, 1, 1))
        document.save(path)
        self.assertEqual(read_page(path, 1), ("X", ""))

    def test_white_text_beside_printed_text_sends_the_page_to_ocr(self):
        path = Path(self.tmp.name) / "mixed.pdf"
        document = pymupdf.open()
        page = document.new_page()
        page.insert_text((72, 72), "Sichtbarer Bescheid " * 6)
        page.insert_text((72, 300), "versteckte Worte " * 6, color=(1, 1, 1))
        document.save(path)
        with mock.patch("ragu.chandra.read_page", lambda path, number: "pixels"):
            self.assertEqual(read_page(path, 1), ("V", "pixels"))

    def test_text_under_a_scan_in_strips_is_never_read(self):
        path = Path(self.tmp.name) / "strips.pdf"
        strip = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 60, 20), False)
        strip.clear_with(200)
        document = pymupdf.open()
        page = document.new_page()
        page.insert_text((72, 72), "Layer unter dem Scan " * 6)
        height = page.rect.height / 4
        for row in range(4):
            page.insert_image(pymupdf.Rect(0, row * height, page.rect.width,
                                           (row + 1) * height), pixmap=strip)
        document.save(path)
        with mock.patch("ragu.chandra.read_page", lambda path, number: "pixels"):
            self.assertEqual(read_page(path, 1), ("V", "pixels"))

    def test_text_printed_over_a_background_image_is_read(self):
        path = Path(self.tmp.name) / "letterhead.pdf"
        band = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 60, 20), False)
        band.clear_with(230)
        document = pymupdf.open()
        page = document.new_page()
        page.insert_image(pymupdf.Rect(0, 40, page.rect.width, 120), pixmap=band)
        line = "Sichtbarer Briefkopf über dem Hintergrund, Rechnung Nummer 4711"
        page.insert_text((72, 80), line)
        document.save(path)
        self.assertEqual(read_page(path, 1), ("L", line))

    def test_hidden_ocr_layer_is_never_read(self):
        route, text = read_page(self.page("Bescheid 2025 " * 10, render_mode=3), 1)
        self.assertEqual((route, text), ("X", ""))


if __name__ == "__main__":
    unittest.main()

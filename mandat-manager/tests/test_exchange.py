from contextlib import closing
from copy import deepcopy
from http.client import HTTPConnection
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest import TestCase
from zipfile import ZipFile

from pypdf import PdfWriter

from ai_exchange import FIELDS, draft, import_results, inventory, prepare
from app import Problem, case_detail, case_list, decide, make_server, review_detail, save_backup, save_case
from storage import Store
from test_import import PDF_LINES, archive, msg, pdf

HTML = """
<html><body><div class="page_header"><div class="text bold">Демонстрационная группа</div></div>
<div class="message service" id="message-1"><div class="body details">date</div></div>
<div class="message default clearfix" id="message1"><div class="body">
<div class="pull_right date details" title="18.11.2026 10:00:00 UTC+03:00"></div>
<div class="from_name">Демо</div><div class="text">Штраф<br>Документ</div>
<div class="media_wrap"><a class="media media_file" href="files/letter%20one.pdf">PDF</a></div>
</div></div><div class="message default clearfix joined" id="message2"><div class="body">
<div class="pull_right date details" title="18.11.2026 10:00:00 UTC+03:00"></div>
<div class="reply_to"><a href="#go_to_message1">reply</a></div>
<div class="text">Передан на оплату</div></div></div></body></html>
"""


def packages(path):
    with ZipFile(path) as z:
        if "manifest.json" in z.namelist():
            return [(json.loads(z.read("manifest.json")), list(z.namelist()))]
        result = []
        for name in z.namelist():
            if name.endswith(".zip"):
                with ZipFile(BytesIO(z.read(name))) as inner:
                    result.append((json.loads(inner.read("manifest.json")), list(inner.namelist())))
        return result


def result_for(entry, fields=None, kind="fine_decision", event=None):
    page = entry["pages"][0]["number"]
    evidence = [{"page": page, "message_id": None, "quote": "Test example"}]
    identity = {key: entry[key] for key in ("entry_id", "document_id", "message_id", "filename", "sha256")}
    fields = fields or {}
    return dict(identity, document_type=kind, type_confidence=.96 if kind != "unknown" else 0,
                type_evidence=evidence if kind != "unknown" else [],
                fields={key: {"value": fields.get(key), "confidence": .96 if key in fields else 0,
                              "evidence": evidence if key in fields else []} for key in FIELDS},
                events=[event] if event else [], suggested_actions=[], possible_links=[], issues=[])


class ExchangeTests(TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.store = Store(self.home / "data")

    def load(self, messages, files=None):
        return self.store.import_zip(archive(self.home / "update.zip", messages, files), "update.zip")

    def prepare(self, ids):
        path = self.home / "package.zip"
        summary = prepare(self.store, ids, path)
        return summary, packages(path)

    @staticmethod
    def payload(manifest, **kwargs):
        return {"schema_version": 1, "batch_id": manifest["batch_id"],
                "results": [result_for(entry, **kwargs) for entry in manifest["documents"]]}

    def test_html_then_json_overlap_and_no_duplicate(self):
        path = self.home / "html.zip"
        doc = pdf(PDF_LINES)
        with ZipFile(path, "w") as z:
            z.writestr("export/messages.html", HTML)
            z.writestr("export/files/letter one.pdf", doc)
        first = self.store.import_zip(path, path.name)
        self.assertEqual((first["format"], first["messages"], first["new_pdfs"]), ("HTML", 2, 1))
        second = self.load([msg(1, "Штраф\nДокумент", file="files/letter one.pdf"), msg(2, "Передан на оплату",
                                                                                      reply_to_message_id=1)],
                           {"files/letter one.pdf": doc})
        self.assertEqual((second["messages"], second["attachments"]), (0, 0))
        with closing(self.store.connect()) as db:
            joined = db.execute("SELECT * FROM messages WHERE id=2").fetchone()
            self.assertEqual((joined["author"], joined["reply"]), ("Демо", 1))

    def test_result_applies_only_after_confirmation_and_reply_marks_stale(self):
        self.load([msg(1, file="files/a.pdf"), msg(2, "Оплата подтверждена", reply_to_message_id=1)],
                  {"files/a.pdf": pdf(PDF_LINES)})
        summary, files = self.prepare([1])
        self.assertEqual((summary["documents"], summary["pages"], summary["errors"]), (1, 1, 0))
        manifest, names = files[0]
        self.assertIn("document-1/page-0001.jpg", names)
        fixture = self.payload(manifest, fields={"number": "25.9356144.8", "authority": "Authority",
                                                 "plate": "CB836ST", "response_deadline": "2026-11-30"},
                               event=dict(status="payment_reported", message_id=2,
                                          quote="Оплата подтверждена", confidence=.99))
        with closing(self.store.connect()) as db, db:
            bad = deepcopy(fixture)
            bad["results"][0]["events"][0]["quote"] = "несуществующая цитата"
            with self.assertRaises(ValueError):
                import_results(db, bad)
            bad = deepcopy(fixture)
            bad["results"][0]["sha256"] = "a" * 64
            with self.assertRaises(ValueError):
                import_results(db, bad)
            self.assertEqual(import_results(db, fixture)["results"], 1)
            self.assertEqual(import_results(db, fixture)["duplicates"], 1)
            self.assertEqual(db.execute("SELECT count(*) FROM cases").fetchone()[0], 0)
            review = review_detail(db, 1)
            self.assertEqual(review["ai"]["events"][0]["message_id"], 2)
            cid = decide(db, 1, {"action": "create", "case": review["proposal"]})["id"]
            self.assertEqual(case_detail(db, cid)["payment"], "unpaid")
            self.assertEqual(case_detail(db, cid)["response_deadline"], "2026-11-30")
        self.load([msg(3, "Новый ответ", reply_to_message_id=2)])
        with closing(self.store.connect()) as db:
            self.assertEqual(inventory(db)[0]["state"], "stale")
            self.assertTrue(draft(db, 1)["stale"])

    def test_repeat_and_unrelated(self):
        original = pdf(PDF_LINES)
        self.load([msg(1, file="files/a.pdf"), msg(2, file="files/b.pdf")],
                  {"files/a.pdf": original, "files/b.pdf": pdf(("Werkstattauftrag",))})
        fields = dict(number="25.9356144.8", authority="Authority", plate="CB836ST")
        _, files = self.prepare([1, 2])
        manifest, _ = files[0]
        result = self.payload(manifest, fields=fields)
        item = next(entry for entry in manifest["documents"] if entry["document_id"] == 2)
        result["results"][result["results"].index(next(r for r in result["results"] if r["document_id"] == 2))] = \
            result_for(item, fields, kind="unrelated")
        with closing(self.store.connect()) as db, db:
            cid = save_case(db, {**fields, "payment": "paid", "note": "ручное поле"})
            import_results(db, result)
            review = review_detail(db, 1)
            self.assertTrue(review["matches"][0]["strong"])
            self.assertEqual(decide(db, 1, {"action": "create", "case": review["proposal"]})["id"], cid)
            with self.assertRaises(Problem):
                decide(db, 2, {"action": "link", "case_id": cid})
            self.assertEqual(len(case_list(db, {})), 1)
            detail = case_detail(db, cid)
            self.assertEqual((detail["payment"], detail["note"]), ("paid", "ручное поле"))

    def test_pdf_all_pages_and_multipart(self):
        writer = PdfWriter()
        for _ in range(20):
            writer.add_blank_page(width=500, height=700)
        content = BytesIO()
        writer.write(content)
        self.load([msg(1, file="files/many.pdf")], {"files/many.pdf": content.getvalue()})
        stats, files = self.prepare([1])
        self.assertEqual((stats["packages"], stats["pages"], stats["errors"]), (2, 20, 0))
        ids = [p["number"] for manifest, _ in files for doc in manifest["documents"] for p in doc["pages"]]
        self.assertEqual(ids, list(range(1, 21)))
        with closing(self.store.connect()) as db, db:
            for i, (manifest, _) in enumerate(files):
                import_results(db, self.payload(manifest, kind="unknown"))
                self.assertEqual(draft(db, 1)["complete"], i == len(files) - 1)

    def test_missing_corrupt_and_rollback_and_backup(self):
        stats = self.load([msg(1, file="files/bad.pdf"), msg(2, file="files/missing.pdf")],
                          {"files/bad.pdf": b"broken"})
        self.assertEqual((stats["missing"], stats["damaged"]), (1, 1))
        existing = set(self.store.files.iterdir())
        with self.assertRaises(ValueError):
            self.load([msg(3, file="files/ok.pdf"), {}], {"files/ok.pdf": pdf(PDF_LINES)})
        self.assertEqual(set(self.store.files.iterdir()), existing)
        target = self.home / "backup.zip"
        save_backup(self.store, target)
        with ZipFile(target) as zip_file:
            self.assertIsNone(zip_file.testzip())
            self.assertEqual(len(zip_file.namelist()), 2)
            self.assertIn("mandat.sqlite3", zip_file.namelist())

    def test_http_pack_result_and_backup(self):
        self.load([msg(1, file="files/a.pdf")], {"files/a.pdf": pdf(PDF_LINES)})
        with make_server(self.store.root, 0) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with closing(HTTPConnection(server.authority, timeout=10)) as browser:
                    def request(method, route, data=None):
                        headers = {}
                        body = None
                        if data is not None:
                            headers = {"Origin": "http://" + server.authority, "X-Mandat": "1",
                                       "Content-Type": "application/json"}
                            body = json.dumps(data).encode()
                        browser.request(method, route, body, headers)
                        response = browser.getresponse()
                        return response.status, response.read()

                    status, binary = request("POST", "/api/ai/package", {"ids": [1]})
                    self.assertEqual(status, 200)
                    with ZipFile(BytesIO(binary)) as package:
                        manifest = json.loads(package.read("manifest.json"))
                    payload = self.payload(manifest, fields={"number": "TEST-1", "city": "Köln"})
                    status, body = request("POST", "/api/ai/results", payload)
                    self.assertEqual((status, json.loads(body)["results"]), (200, 1))
                    _, count = request("GET", "/api/overview")
                    self.assertEqual(json.loads(count)["ai_pending"], 1)
                    _, review = request("GET", "/api/review?ai=1&q=TEST-1")
                    self.assertEqual(json.loads(review)[0]["proposal"]["city"], "Köln")
                    status, backup = request("GET", "/api/backup")
                    self.assertEqual(status, 200)
                    with ZipFile(BytesIO(backup)) as copied:
                        self.assertIsNone(copied.testzip())
            finally:
                server.shutdown()
                thread.join()

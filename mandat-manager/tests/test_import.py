import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, timedelta
from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest import TestCase
from zipfile import ZipFile

from app import Problem, case_detail, case_list, decide, make_server, review_detail, save_case
from storage import Store

TEMPLATE = "25.9356144.8\nHEIDESHEIM\n15.06.2026\nCB836ST\n20 euro\nHRES MIKHAIL"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHCsAAAAASUVORK5CYII=")
PDF_LINES = ("Aktenzeichen: 25.9356144.8", "Kennzeichen: CB-836 ST",
             "Tatort: HEIDESHEIM", "Tatdatum: 15.06.2026", "Gesamtbetrag: 20 EUR")


def pdf(lines):
    escaped = [value.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)") for value in lines]
    stream = ("BT /F1 12 Tf 45 700 Td " + " 0 -18 Td ".join(f"({line}) Tj" for line in escaped) + " ET").encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
    ]
    data = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(b"%d 0 obj\n" % index + obj + b"\nendobj\n")
    table = len(data)
    data.extend(b"xref\n0 6\n0000000000 65535 f \n")
    for offset in offsets:
        data.extend(b"%010d 00000 n \n" % offset)
    return bytes(data) + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % table


def msg(mid, text="", **fields):
    return dict(id=mid, type="message", date="2026-11-18T10:00:00", **{"from": "Демо"}, text=text, **fields)


def archive(path, messages, files=None, chat=123, prefix="Export/"):
    with ZipFile(path, "w") as target:
        target.writestr(prefix + "result.json", json.dumps(
            {"id": chat, "type": "private_supergroup", "name": "Демонстрационная группа", "messages": messages},
            ensure_ascii=False))
        for name, content in (files or {}).items():
            target.writestr(prefix + name, content)
    return path


class ImportTests(TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.store = Store(self.home / "data")

    def load(self, name, messages, files=None, chat=123):
        path = archive(self.home / name, messages, files, chat=chat)
        return self.store.import_zip(path, name)

    def make_case(self, db, **fields):
        return save_case(db, dict(number="25.9356144.8", plate="CB836ST", city="HEIDESHEIM",
                                  violation="2026-06-15", amount="20", **fields))

    def test_reimport_adds_messages_keeps_manual_work_and_telegram_template(self):
        first = msg(1, ["25.9356144.8\n", {"type": "bold", "text": TEMPLATE.split("\n", 1)[1]}],
                    photo="photos/штраф.png")
        files = {"photos/штраф.png": PNG}
        stats = self.load("week1.zip", [first], files)
        self.assertEqual((stats["messages"], stats["new_photos"], stats["review"], stats["linked"]), (1, 1, 1, 0))
        with closing(self.store.connect()) as db, db:
            item = review_detail(db, 1)
            self.assertEqual(item["proposal"]["driver_name"], "HRES MIKHAIL")
            self.assertEqual(item["proposal"]["amount"], "20.00")
            driver = db.execute("INSERT INTO drivers(name) VALUES ('Hres Mikhail')").lastrowid
            case_id = decide(db, 1, {"action": "create", "case": {**item["proposal"], "driver_id": driver,
                                                                  "payment": "paid", "notified": True,
                                                                  "note": "Ручное решение"}})["id"]
        second = msg(2, "Подтверждение", reply_to_message_id=1)
        third = msg(3, file="files/letter.pdf", mime_type="application/pdf", reply_to_message_id=2)
        pdf_bytes = pdf(PDF_LINES)
        weekly = [first, second, third]
        files["files/letter.pdf"] = pdf_bytes
        stats = self.load("week2.zip", weekly, files)
        self.assertEqual((stats["messages"], stats["new_pdfs"], stats["review"], stats["linked"]), (2, 1, 1, 0))
        repeat = self.load("same.zip", weekly, files)
        self.assertEqual((repeat["messages"], repeat["attachments"], repeat["review"]), (0, 0, 0))
        with closing(self.store.connect()) as db:
            decide(db, 2, {"action": "link", "case_id": case_id})
            db.commit()
            detail = case_detail(db, case_id)
            self.assertEqual(detail["telegram"], TEMPLATE)
            self.assertEqual(detail["payment"], "paid")
            self.assertEqual(detail["notified"], 1)
            self.assertEqual(detail["note"], "Ручное решение")
            self.assertEqual([m["id"] for m in detail["messages"]], [1, 2, 3])
            self.assertEqual(detail["messages"][2]["reply"], 2)
            self.assertIn("Aktenzeichen", detail["sources"][1]["extracted"])
            self.assertEqual((self.store.files / detail["sources"][1]["digest"]).read_bytes(), pdf_bytes)
            self.assertEqual(len(detail["history"]), 3)
            for query in ("25 9356-144.8", "cb-836 st"):
                self.assertEqual([c["id"] for c in case_list(db, {"q": [query]})], [case_id])

    def test_conflicting_or_reply_only_material_requires_review(self):
        original = msg(1, TEMPLATE)
        self.load("first.zip", [original])
        with closing(self.store.connect()) as db, db:
            case_id = self.make_case(db)
            decide(db, 1, {"action": "link", "case_id": case_id})
        reply = msg(2, "Посмотрите письмо", photo="photos/a.png", reply_to_message_id=1)
        conflict = msg(3, TEMPLATE.replace("CB836ST", "ZZ000AA"), reply_to_message_id=1)
        split = msg(4, "Kennzeichen: CB836ST", file="files/half.pdf", reply_to_message_id=1)
        contradictory = msg(5, file="files/multi.pdf")
        self.assertEqual(self.load("second.zip", [original, reply, conflict, split, contradictory], {
            "photos/a.png": PNG, "files/half.pdf": pdf(PDF_LINES[:1]),
            "files/multi.pdf": pdf((*PDF_LINES, "Kennzeichen: ZZ000AA")),
        })["review"], 4)
        with closing(self.store.connect()) as db:
            reply_item = review_detail(db, 2)
            self.assertEqual(reply_item["decision"], "pending")
            self.assertEqual(reply_item["proposal"], {})
            self.assertEqual(reply_item["matches"][0]["reasons"], ["цепочка ответов"])
            self.assertEqual(case_detail(db, case_id)["plate"], "CB836ST")

    def test_duplicate_case_number_disables_automatic_linking(self):
        with closing(self.store.connect()) as db, db:
            self.make_case(db)
            self.make_case(db)
        self.assertEqual(self.load("repeat.zip", [msg(1, TEMPLATE)])["review"], 1)
        with closing(self.store.connect()) as db:
            self.assertEqual(len(review_detail(db, 1)["matches"]), 2)

    def test_reopening_an_attachment_preserves_case_and_document(self):
        self.load("review.zip", [msg(1, TEMPLATE, photo="photos/a.png")], {"photos/a.png": PNG})
        with closing(self.store.connect()) as db, db:
            case_id = self.make_case(db, payment="paid")
            decide(db, 1, {"action": "link", "case_id": case_id})
            decide(db, 1, {"action": "reopen"})
            source = review_detail(db, 1)
            self.assertEqual(source["decision"], "pending")
            self.assertEqual((self.store.files / source["digest"]).read_bytes(), PNG)
            case = case_detail(db, case_id)
            self.assertEqual(case["payment"], "paid")
            self.assertEqual(case["sources"], [])
            self.assertEqual(case["history"][0]["event"], "Материал возвращён на проверку")

    def test_missing_attachment_can_arrive_later(self):
        message = msg(7, photo="photos/late.png")
        self.assertEqual(self.load("missing.zip", [message])["missing"], 1)
        update = self.load("complete.zip", [message], {"photos/late.png": PNG})
        self.assertEqual(update["messages"], 0)
        self.assertEqual(update["attachments"], 1)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute("SELECT decision FROM sources WHERE slot='missing'").fetchone()[0], "ignored")
            self.assertEqual(db.execute("SELECT count(*) FROM sources WHERE decision='pending'").fetchone()[0], 1)

    def test_wrong_chat_path_traversal_and_malformed_message_roll_back(self):
        self.load("initial.zip", [msg(1)])
        with self.assertRaises(ValueError):
            self.load("badchat.zip", [msg(2)], chat=456)
        with self.assertRaises(ValueError):
            self.load("badpath.zip", [msg(2)], {"../escape.txt": b"x"})
        with self.assertRaises(ValueError):
            self.load("badmessage.zip", [msg(2), {}])
        with closing(self.store.connect()) as db:
            self.assertEqual([r[0] for r in db.execute("SELECT id FROM messages")], [1])
            self.assertEqual(db.execute("SELECT count(*) FROM imports").fetchone()[0], 1)

    def test_concurrent_identical_imports_have_one_document(self):
        path = archive(self.home / "concurrent.zip", [msg(1, photo="photos/a.png")], {"photos/a.png": PNG})
        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(lambda _: self.store.import_zip(path, path.name), range(2)))
        self.assertEqual(sum(r["messages"] for r in results), 1)
        self.assertEqual(sum(r["attachments"] for r in results), 1)

    def test_dates_and_stale_case_edits(self):
        with closing(self.store.connect()) as db, db:
            old = (date.today() - timedelta(days=1)).isoformat()
            case_id = self.make_case(db, deadline=old)
            before = case_detail(db, case_id)
            self.assertEqual(before["attention"], "late")
            save_case(db, {**before, "payment": "paid", "notified": False}, case_id)
            self.assertEqual(case_list(db, {"attention": ["1"]}), [])
            with self.assertRaises(Problem):
                save_case(db, {**before, "notified": False}, case_id)

    def test_telegram_template_for_incomplete_reviewed_case(self):
        self.load("review.zip", [msg(1, file="files/driver-request.pdf")],
                  {"files/driver-request.pdf": pdf(("Kennzeichen: CB-836 ST",))})
        with closing(self.store.connect()) as db, db:
            case_id = decide(db, 1, {"action": "create", "case": {
                "number": "25.9356144.8", "city": "Heidesheim",
                "violation": "2026-06-15", "plate": "CB-836 ST",
            }})["id"]
            case = case_detail(db, case_id)
            self.assertEqual(case["telegram"].splitlines(), [
                "25.9356144.8", "HEIDESHEIM", "15.06.2026", "CB836ST",
                "СУММА НЕ УКАЗАНА", "ВОДИТЕЛЬ НЕ УСТАНОВЛЕН",
            ])
            save_case(db, {**case, "notified": False, "amount": "20"}, case_id)
            self.assertEqual(case_detail(db, case_id)["telegram"].splitlines()[4], "20 (валюта не указана)")

    def test_http_upload_review_attachment_search_and_report(self):
        fixture = archive(self.home / "http.zip", [msg(1, TEMPLATE, photo="photos/a.png")], {"photos/a.png": PNG})
        with make_server(self.home / "server", 0) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with closing(HTTPConnection(server.authority, timeout=5)) as browser:
                    def request(method, path, body=None, content_type=None):
                        headers = {}
                        if method == "POST":
                            headers = {"Origin": "http://" + server.authority, "X-Mandat": "1"}
                        if content_type:
                            headers["Content-Type"] = content_type
                        browser.request(method, path, body, headers)
                        response = browser.getresponse()
                        return response.status, response.read()

                    self.assertIn(b"Mandat Manager", request("GET", "/")[1])
                    self.assertEqual(request("POST", "/api/import", fixture.read_bytes(), "application/zip")[0], 200)
                    review = json.loads(request("GET", "/api/review/1")[1])
                    self.assertEqual(review["proposal"]["number"], "25.9356144.8")
                    queue = json.loads(request("GET", "/api/review?q=cb-836%20st")[1])
                    self.assertEqual([s["id"] for s in queue], [1])
                    self.assertEqual(json.loads(request("GET", "/api/review?q=missing")[1]), [])
                    self.assertEqual(request("GET", "/api/files/1?download=1")[1], PNG)
                    body = json.dumps({"action": "create", "case": review["proposal"]})
                    self.assertEqual(request("POST", "/api/review/1", body, "application/json")[0], 200)
                    result = json.loads(request("GET", "/api/overview?q=CB-836%20ST")[1])
                    self.assertEqual(len(result["cases"]), 1)
                    self.assertIn("25.9356144.8", request("GET", "/api/report.csv")[1].decode("utf-8-sig"))
            finally:
                server.shutdown()
                thread.join()

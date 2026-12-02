from contextlib import closing
import argparse
import csv
from datetime import date, timedelta
from decimal import Decimal
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
from urllib.parse import urlsplit, quote
import webbrowser
from zipfile import BadZipFile, LargeZipFile, ZIP_STORED, ZipFile

import ai_exchange
from analysis_engine import amount, iso_date, normalized
from case_management import (DOC_TYPES, EXTRA, RESPONSE, TABS, WORKFLOW, attach_details, belongs,
                             duplicate_drafts, extra_fields, persist_details, proposed_form, strong_identity)
from storage import MAX_UPLOAD, Store, event

ROOT = Path(__file__).resolve().parent
PROCESSING = {"new": "Новый", "review": "На проверке", "working": "В работе", "done": "Обработан"}
PAYMENTS = {"unpaid": "Не оплачен", "paid": "Оплачен", "disputed": "Оспаривается"}
CURRENCIES = ("EUR", "CHF", "GBP", "PLN", "CZK", "DKK", "SEK", "NOK", "HUF", "RON", "BGN", "ISK", "RSD")
FIELDS = dict(number="Номер мандата", plate="Госномер", city="Город", violation="Дата нарушения",
              deadline="Срок оплаты", amount="Сумма", currency="Валюта", driver_id="Водитель",
              processing="Обработка", payment="Оплата", notified="Сообщил в группе", note="Заметка")
EXPORT_FIELDS = {**FIELDS, **EXTRA}
CASE_QUERY = """
SELECT c.*, d.name AS driver_name, x.data AS extra_json FROM cases c
LEFT JOIN drivers d ON d.id=c.driver_id LEFT JOIN case_details x ON x.case_id=c.id
"""
SOURCE_QUERY = """
SELECT s.*, m.body, m.author, m.sent_at, m.reply, a.extracted, a.mime
FROM sources s JOIN messages m ON m.id=s.message_id LEFT JOIN assets a ON a.digest=s.digest
"""


class Problem(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def one(db, sql, params):
    row = db.execute(sql, params).fetchone()
    if row is None:
        raise Problem("Запись не найдена.", 404)
    return dict(row)


def rows(db, sql, params=()):
    return [dict(row) for row in db.execute(sql, params)]


def source_item(row):
    row["proposal"] = json.loads(row["proposal"])
    return row


def date_state(case):
    if case.get("workflow") == "closed" and case["payment"] == "paid":
        return ""
    dates = []
    if case["payment"] != "paid" and case["deadline"]:
        dates.append(case["deadline"])
    if case.get("response") not in ("sent", "not_required") and case.get("response_deadline"):
        dates.append(case["response_deadline"])
    if not dates:
        return "unknown" if case["processing"] != "done" and case["payment"] != "paid" else ""
    deadline = min(dates)
    today = date.today()
    if deadline < today.isoformat():
        return "late"
    if deadline <= (today + timedelta(days=7)).isoformat():
        return "soon"
    return ""


def checked_text(data, key, limit, multiline=False):
    value = data.get(key, "")
    if not isinstance(value, str):
        raise Problem(f"Некорректное поле «{FIELDS.get(key, key)}».")
    value = value.strip()
    if len(value) > limit or (not multiline and any(c in value for c in "\r\n\u2028\u2029")):
        raise Problem(f"Проверьте длину и формат поля «{FIELDS.get(key, key)}».")
    return value


def save_case(db, data, case_id=None):
    before = one(db, CASE_QUERY + " WHERE c.id=?", (case_id,)) if case_id else None
    previous_extra = json.loads(before["extra_json"] or "{}") if before else {}
    extra = extra_fields(data, previous_extra)
    values = {key: checked_text(data, key, 160) for key in ("number", "plate", "city")}
    for key in ("violation", "deadline"):
        value = checked_text(data, key, 10)
        values[key] = iso_date(value) if value else ""
    value = checked_text(data, "amount", 16)
    values["amount"] = amount(value) if value else ""
    values["currency"] = data.get("currency", "")
    values["driver_id"] = data.get("driver_id") or None
    if values["driver_id"] is not None:
        if type(values["driver_id"]) is not int:
            raise Problem("Выберите водителя из справочника.")
        one(db, "SELECT id FROM drivers WHERE id=?", (values["driver_id"],))
    values["processing"] = data.get("processing", "new")
    values["payment"] = data.get("payment", "unpaid")
    notified = data.get("notified", False)
    if type(notified) is not bool:
        raise Problem("Некорректная отметка о сообщении.")
    values["notified"] = int(notified)
    values["note"] = checked_text(data, "note", 4000, multiline=True)
    if (not isinstance(values["processing"], str) or not isinstance(values["payment"], str)
            or values["processing"] not in PROCESSING or values["payment"] not in PAYMENTS
            or (values["currency"] and values["currency"] not in CURRENCIES)
            or not isinstance(values["currency"], str)):
        raise Problem("Проверьте валюту и статусы.")
    changes = {}
    if before:
        if type(data.get("revision")) is not int or data["revision"] != before["revision"]:
            raise Problem("Карточка уже изменилась. Откройте её заново.", 409)
        for key, value in values.items():
            if before[key] != value:
                changes[key] = (before[key], value)
        if not changes and previous_extra == extra:
            return case_id
    values.update(number_key=normalized(values["number"]), plate_key=normalized(values["plate"]))
    columns = list(values)
    if case_id:
        assignments = ", ".join(f"{key}=?" for key in columns)
        db.execute(f"UPDATE cases SET {assignments},revision=revision+1 WHERE id=?", (*values.values(), case_id))
        def display(key, value):
            if key == "driver_id":
                return one(db, "SELECT name FROM drivers WHERE id=?", (value,))["name"] if value else "—"
            if key == "notified":
                return "Да" if value else "Нет"
            return PROCESSING.get(value, value) if key == "processing" else PAYMENTS.get(value, value) if key == "payment" else value or "—"
        edits = [f"{FIELDS[k]}: {display(k, old)} → {display(k, new)}" for k, (old, new) in changes.items()]
        for key, label in EXTRA.items():
            old, new = previous_extra.get(key), extra.get(key)
            if old != new:
                enum = {"document_type": DOC_TYPES, "workflow": WORKFLOW, "response": RESPONSE}.get(key, {})
                edits.append(f"{label}: {enum.get(old, old) or '—'} → {enum.get(new, new) or '—'}")
        details = "\n".join(edits)
        event(db, case_id, "Карточка изменена", details)
    else:
        params = ",".join("?" for _ in columns)
        case_id = db.execute(f"INSERT INTO cases({','.join(columns)}) VALUES({params})", tuple(values.values())).lastrowid
        event(db, case_id, "Карточка создана")
    persist_details(db, case_id, extra)
    return case_id


def case_detail(db, case_id):
    case = attach_details(one(db, CASE_QUERY + " WHERE c.id=?", (case_id,)))
    case["attention"] = date_state(case)
    case["sources"] = [source_item(s) for s in rows(db, SOURCE_QUERY + " WHERE s.case_id=? ORDER BY s.id", (case_id,))]
    for source in case["sources"]:
        source["ai"] = ai_exchange.draft(db, source["id"])
    case["messages"] = rows(db, """
        WITH RECURSIVE
        roots(id) AS (SELECT message_id FROM sources WHERE case_id=?),
        parents(id) AS (SELECT id FROM roots UNION SELECT m.reply FROM messages m JOIN parents p ON m.id=p.id
                        WHERE m.reply IS NOT NULL),
        children(id) AS (SELECT id FROM roots UNION SELECT m.id FROM messages m JOIN children c ON m.reply=c.id),
        thread(id) AS (SELECT id FROM parents UNION SELECT id FROM children)
        SELECT m.*, m.id IN (SELECT id FROM roots) AS direct FROM messages m JOIN thread t ON t.id=m.id
        ORDER BY m.sent_at,m.id
        """, (case_id,))
    case["history"] = rows(db, "SELECT * FROM history WHERE case_id=? ORDER BY id DESC", (case_id,))
    number = " ".join(case["number"].splitlines()).strip()
    city = " ".join(case["city"].splitlines()).strip().upper()
    driver = " ".join((case["driver_name"] or "").splitlines()).strip().upper()
    violation = date.fromisoformat(case["violation"]).strftime("%d.%m.%Y") if case["violation"] else ""
    money = ""
    if case["amount"]:
        money = format(Decimal(case["amount"]).normalize(), "f")
        currency = "euro" if case["currency"] == "EUR" else case["currency"]
        money += f" {currency}" if currency else " (валюта не указана)"
    case["telegram"] = "\n".join((number or "НОМЕР НЕ УКАЗАН", city or "ГОРОД НЕ УКАЗАН",
                                   violation or "ДАТА НЕ УКАЗАНА", normalized(case["plate"]) or "ГОСНОМЕР НЕ УКАЗАН",
                                   money or "СУММА НЕ УКАЗАНА", driver or "ВОДИТЕЛЬ НЕ УСТАНОВЛЕН"))
    case["status_text"] = (f"{case['number'] + ' · ' if case['number'] else ''}"
                           f"{PROCESSING[case['processing']]} · {PAYMENTS[case['payment']]}")
    return case


def case_list(db, filters):
    result = []
    query = normalized(filters.get("q", [""])[0])
    for row in rows(db, CASE_QUERY + " ORDER BY c.id DESC"):
        attach_details(row)
        row["attention"] = date_state(row)
        if query and not any(query in val for val in
                             (row["number_key"], row["plate_key"], normalized(row["driver_name"]), normalized(row["city"]))):
            continue
        if any(filters.get(key, [""])[0] not in ("", row[key]) for key in ("processing", "payment")):
            continue
        if filters.get("attention", [""])[0] and not row["attention"]:
            continue
        if not belongs(row, filters.get("tab", ["all"])[0]):
            continue
        result.append(row)
    return result


def review_detail(db, source_id):
    source = source_item(one(db, SOURCE_QUERY + " WHERE s.id=?", (source_id,)))
    analysis = ai_exchange.draft(db, source_id)
    source["ai"] = analysis
    source["context"] = ai_exchange.thread(db, source["message_id"])
    source["proposal"].update(proposed_form(analysis))
    source["related_drafts"] = duplicate_drafts(db, source_id, analysis)
    related = rows(db, """
        WITH RECURSIVE parents(id) AS (
          SELECT reply FROM messages WHERE id=? AND reply IS NOT NULL
          UNION SELECT m.reply FROM messages m JOIN parents p ON m.id=p.id WHERE m.reply IS NOT NULL
        ), children(id) AS (
          SELECT id FROM messages WHERE reply=?
          UNION SELECT m.id FROM messages m JOIN children c ON m.reply=c.id
        )
        SELECT DISTINCT case_id FROM sources WHERE case_id IS NOT NULL
          AND message_id IN (SELECT id FROM parents UNION SELECT id FROM children)
    """, (source["message_id"], source["message_id"]))
    by_reply = {r["case_id"] for r in related}
    by_file = {r["case_id"] for r in rows(db, "SELECT DISTINCT case_id FROM sources WHERE digest=? AND case_id IS NOT NULL",
                                        (source["digest"],))}
    proposal = source["proposal"]
    number, plate = normalized(proposal.get("number")), normalized(proposal.get("plate"))
    source["matches"] = []
    for case in rows(db, CASE_QUERY + " ORDER BY c.id DESC"):
        attach_details(case)
        reasons = []
        if number and case["number_key"] == number:
            reasons.append("номер мандата")
        if plate and case["plate_key"] == plate:
            reasons.append("госномер")
        if case["id"] in by_reply:
            reasons.append("цепочка ответов")
        if case["id"] in by_file:
            reasons.append("тот же файл")
        strong = strong_identity(case, analysis)
        if strong:
            reasons.append("совпали номер, ведомство и госномер или дата")
        if reasons:
            source["matches"].append({**case, "reasons": reasons, "strong": strong})
    return source


def decide(db, source_id, data):
    source = one(db, "SELECT * FROM sources WHERE id=?", (source_id,))
    action = data.get("action")
    if action == "reopen" and source["decision"] != "pending":
        db.execute("UPDATE sources SET case_id=NULL,decision='pending' WHERE id=?", (source_id,))
        if source["case_id"]:
            event(db, source["case_id"], "Материал возвращён на проверку", f"Сообщение Telegram №{source['message_id']}.")
        return {"id": None}
    if source["decision"] != "pending":
        raise Problem("По этому материалу уже принято решение.", 409)
    case_id = None
    if action == "create":
        form = data.get("case")
        if not isinstance(form, dict):
            raise Problem("Заполните карточку.")
        analysis = ai_exchange.draft(db, source_id)
        if (analysis and analysis["complete"] and not analysis["stale"]
                and analysis["type"] == "unrelated" and data.get("override_unrelated") is not True):
            raise Problem("ИИ отметил документ как посторонний. Подтвердите, если это штраф.", 409)
        key = normalized(form.get("number"))
        candidates = [attach_details(c) for c in rows(db, CASE_QUERY + " WHERE c.number_key=?", (key,))] if key else []
        strong = [c for c in candidates if strong_identity(c, analysis)
                  and all(not form.get(field) or not c.get(field) or normalized(form[field]) == normalized(c[field])
                          for field in ("number", "authority", "plate", "violation", "country", "city"))]
        if len(strong) == 1 and len(candidates) == 1 and data.get("force_new") is not True:
            case_id = strong[0]["id"]
            event(db, case_id, "Повторное письмо подтверждено", f"Материал №{source_id}. Реквизиты карточки сохранены.")
        elif candidates and data.get("force_new") is not True:
            raise Problem("Уже есть карточка с этим номером. Выберите её или подтвердите, что это отдельное дело.", 409)
        else:
            if not key and not normalized(form.get("plate")):
                raise Problem("Перед созданием карточки укажите номер дела или госномер.")
            case_id = save_case(db, form)
    elif action == "link":
        case_id = data.get("case_id")
        if type(case_id) is not int:
            raise Problem("Выберите карточку.")
        one(db, "SELECT id FROM cases WHERE id=?", (case_id,))
        analysis = ai_exchange.draft(db, source_id)
        if (analysis and analysis["complete"] and not analysis["stale"]
                and analysis["type"] == "unrelated" and data.get("override_unrelated") is not True):
            raise Problem("ИИ отметил документ как посторонний. Подтвердите, если это штраф.", 409)
    elif action != "ignore":
        raise Problem("Выберите действие.")
    db.execute("UPDATE sources SET case_id=?,decision=? WHERE id=?",
               (case_id, "linked" if case_id else "ignored", source_id))
    if case_id:
        event(db, case_id, "Материал подтверждён вручную", f"Сообщение Telegram №{source['message_id']}.")
    return {"id": case_id}


def save_backup(store, target):
    with tempfile.TemporaryDirectory(dir=store.root) as directory:
        snapshot = Path(directory) / "mandat.sqlite3"
        with closing(store.connect()) as db, closing(sqlite3.connect(snapshot)) as copy:
            db.backup(copy)
            digests = [row[0] for row in copy.execute("SELECT digest FROM assets ORDER BY digest")]
        with ZipFile(target, "w", ZIP_STORED) as archive:
            archive.write(snapshot, "mandat.sqlite3")
            for digest in digests:
                document = store.files / digest
                if not re.fullmatch(r"[0-9a-f]{64}", digest) or not document.is_file():
                    raise ValueError("Копия не создана: в базе есть ссылка на отсутствующий оригинал.")
                archive.write(document, "documents/" + digest)


def spreadsheet_cell(value):
    value = str(value if value is not None else "")
    return "'" + value if value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")) else value


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(180)

    def dispatch(self, method):
        if self.headers.get("Host") != self.server.authority:
            raise Problem("Откройте приложение через адрес запуска.", 403)
        parsed = urlsplit(self.path)
        path = parsed.path
        if method == "POST":
            if self.headers.get("Origin") != "http://" + self.server.authority or self.headers.get("X-Mandat") != "1":
                raise Problem("Запрос отклонён.", 403)
            if path == "/api/import":
                return self.upload()
        if path == "/" and method == "GET":
            return self.send_bytes((ROOT / "static/index.html").read_bytes(), "text/html; charset=utf-8")
        static = {"/style.css": ("style.css", "text/css"), "/ui.js": ("ui.js", "text/javascript")}
        if path in static and method == "GET":
            name, kind = static[path]
            return self.send_bytes((ROOT / "static" / name).read_bytes(), kind + "; charset=utf-8")
        if path == "/api/ai/package" and method == "POST":
            data = self.json_body()
            return self.send_archive("mandat-chatgpt.zip",
                                     lambda target: ai_exchange.prepare(self.server.store, data.get("ids"), target))
        if path == "/api/backup" and method == "GET":
            return self.send_archive(f"mandat-backup-{date.today().isoformat()}.zip",
                                     lambda target: save_backup(self.server.store, target))
        from urllib.parse import parse_qs
        filters = parse_qs(parsed.query)
        with closing(self.server.store.connect()) as db, db:
            data = None
            if method == "POST":
                data = self.json_body(8 * 1024 ** 2 if path == "/api/ai/results" else 100000)
                db.execute("BEGIN IMMEDIATE")
            if path == "/api/overview" and method == "GET":
                all_cases = case_list(db, {})
                return self.send_json({
                    "cases": case_list(db, filters),
                    "total": len(all_cases),
                    "attention": sum(bool(c["attention"]) for c in all_cases),
                    "pending": db.execute("SELECT count(*) FROM sources WHERE decision='pending'").fetchone()[0],
                    "ai_pending": db.execute("""SELECT count(*) FROM sources s WHERE decision='pending'
                                                AND EXISTS(SELECT 1 FROM analysis_results r WHERE r.source_id=s.id)""").fetchone()[0],
                    "processing": PROCESSING, "payments": PAYMENTS, "currencies": CURRENCIES,
                    "tabs": TABS, "counts": {name: sum(belongs(c, name) for c in all_cases) for name in TABS},
                    "workflow": WORKFLOW, "response": RESPONSE, "types": DOC_TYPES,
                    "ai_fields": ai_exchange.FIELDS, "ai_events": ai_exchange.EVENTS,
                })
            if path == "/api/ai" and method == "GET":
                return self.send_json({"documents": ai_exchange.inventory(db),
                                       "batches": db.execute("SELECT count(*) FROM analysis_batches").fetchone()[0],
                                       "results": db.execute("SELECT count(*) FROM analysis_results").fetchone()[0],
                                       "issues": rows(db, "SELECT * FROM attachment_issues ORDER BY message_id DESC")})
            if path == "/api/ai/results" and method == "POST":
                summary = ai_exchange.import_results(db, data)
                sources = {item["document_id"] for item in data["results"]}
                repeats = set()
                for sid in sources:
                    info = review_detail(db, sid)
                    if any(match["strong"] for match in info["matches"]):
                        repeats.add(sid)
                    repeats.update(max(sid, other) for other in info["related_drafts"])
                summary["possible_repeats"] = len(repeats)
                db.commit()
                return self.send_json(summary)
            if path == "/api/report.csv" and method == "GET":
                report = io.StringIO()
                writer = csv.writer(report, delimiter=";")
                writer.writerow([*EXPORT_FIELDS.values(), "Контроль срока"])
                for case in case_list(db, filters):
                    case["driver_id"] = case["driver_name"]
                    case["processing"] = PROCESSING[case["processing"]]
                    case["payment"] = PAYMENTS[case["payment"]]
                    case["notified"] = "Да" if case["notified"] else "Нет"
                    case["amount"] = case["amount"].replace(".", ",")
                    case["workflow"] = WORKFLOW.get(case["workflow"], "")
                    case["response"] = RESPONSE.get(case["response"], "")
                    case["document_type"] = DOC_TYPES.get(case.get("document_type"), "")
                    state = {"late": "Просрочено", "soon": "До 7 дней", "unknown": "Срок не указан", "": ""}
                    writer.writerow([*(spreadsheet_cell(case.get(k)) for k in EXPORT_FIELDS), state[case["attention"]]])
                return self.send_bytes(report.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8",
                                       'attachment; filename="mandat-report.csv"')
            if path == "/api/drivers":
                if method == "GET":
                    return self.send_json(rows(db, "SELECT * FROM drivers ORDER BY name COLLATE NOCASE,id"))
                name = checked_text(data, "name", 160)
                note = checked_text(data, "note", 4000, multiline=True)
                if not name:
                    raise Problem("Введите имя водителя.")
                driver_id = data.get("id")
                if driver_id is None:
                    driver_id = db.execute("INSERT INTO drivers(name,note) VALUES(?,?)", (name, note)).lastrowid
                else:
                    if type(driver_id) is not int:
                        raise Problem("Некорректный водитель.")
                    old = one(db, "SELECT name FROM drivers WHERE id=?", (driver_id,))
                    db.execute("UPDATE drivers SET name=?,note=? WHERE id=?", (name, note, driver_id))
                    if old["name"] != name:
                        for case in rows(db, "SELECT id FROM cases WHERE driver_id=?", (driver_id,)):
                            event(db, case["id"], "Имя водителя изменено", f"{old['name']} → {name}")
                db.commit()
                return self.send_json({"id": driver_id})
            if path == "/api/cases" and method == "POST":
                case_id = save_case(db, data)
                db.commit()
                return self.send_json({"id": case_id})
            if path == "/api/imports" and method == "GET":
                imports = rows(db, "SELECT * FROM imports ORDER BY id DESC LIMIT 30")
                for item in imports:
                    item["summary"] = json.loads(item["summary"])
                return self.send_json(imports)
            if path == "/api/review" and method == "GET":
                state = "ignored" if filters.get("state") == ["ignored"] else "pending"
                query = normalized(filters.get("q", [""])[0])
                items = [source_item(s) for s in rows(db, """
                    SELECT s.id,s.file_name,s.proposal,s.analysis_note,s.message_id,m.sent_at,m.reply
                    FROM sources s JOIN messages m ON m.id=s.message_id
                    WHERE s.decision=? ORDER BY s.id DESC
                """, (state,))]
                if filters.get("ai") == ["1"]:
                    received = {row[0] for row in db.execute("SELECT DISTINCT source_id FROM analysis_results")}
                    items = [s for s in items if s["id"] in received]
                    for item in items:
                        analysis = ai_exchange.draft(db, item["id"])
                        item["proposal"].update(proposed_form(analysis))
                        item["ai_type"] = DOC_TYPES[analysis["type"]]
                if query:
                    items = [s for s in items if any(query in normalized(value) for value in
                             (s["file_name"], s["message_id"], s["proposal"].get("number"), s["proposal"].get("plate"),
                              s["proposal"].get("city"), s["proposal"].get("driver_name")))]
                return self.send_json(items)
            match = re.fullmatch(r"/api/(cases|review|files)/([0-9]{1,12})", path)
            if not match:
                raise Problem("Страница не найдена.", 404)
            group, raw_id = match.groups()
            item_id = int(raw_id)
            if group == "cases":
                if method == "GET":
                    return self.send_json(case_detail(db, item_id))
                case_id = save_case(db, data, item_id)
                db.commit()
                return self.send_json({"id": case_id})
            if group == "review":
                if method == "GET":
                    return self.send_json(review_detail(db, item_id))
                result = decide(db, item_id, data)
                db.commit()
                return self.send_json(result)
            if group == "files" and method == "GET":
                item = one(db, "SELECT s.file_name,s.digest,a.mime FROM sources s JOIN assets a ON a.digest=s.digest "
                           "WHERE s.id=?", (item_id,))
                inline = item["mime"] in ("application/pdf", "image/jpeg", "image/png", "image/webp",
                                          "image/gif", "image/bmp", "image/avif") and "download" not in filters
                disposition = "inline" if inline else "attachment"
                name = quote(item["file_name"], safe="")
                file = self.server.store.files / item["digest"]
                if not file.is_file():
                    raise Problem("Файл отсутствует в папке данных.", 404)
                with file.open("rb") as stream:
                    self.headers_for(200, item["mime"], file.stat().st_size, f"{disposition}; filename*=UTF-8''{name}")
                    shutil.copyfileobj(stream, self.wfile)
                return
            raise Problem("Действие недоступно.", 405)

    def json_body(self, maximum=100000):
        if self.headers.get_content_type() != "application/json":
            raise Problem("Ожидаются данные JSON.")
        size = self.length(maximum)
        data = json.loads(self.rfile.read(size))
        if not isinstance(data, dict):
            raise Problem("Некорректный запрос.")
        return data

    def length(self, maximum):
        value = self.headers.get("Content-Length", "")
        if not value.isascii() or not value.isdigit() or len(value) > 12:
            raise Problem("Не указан размер запроса.", 411)
        size = int(value)
        if size > maximum:
            raise Problem("Допустимый размер превышен.", 413)
        return size

    def upload(self):
        from urllib.parse import unquote
        size = self.length(MAX_UPLOAD)
        name = unquote(self.headers.get("X-Zip-Name", "telegram.zip"))[:255]
        path = None
        try:
            with tempfile.NamedTemporaryFile(dir=self.server.store.root, delete=False) as temporary:
                path = Path(temporary.name)
                remaining = size
                while remaining:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise Problem("Загрузка ZIP прервалась.")
                    temporary.write(chunk)
                    remaining -= len(chunk)
            result = self.server.store.import_zip(path, name)
            return self.send_json(result)
        finally:
            if path is not None:
                path.unlink(missing_ok=True)

    def send_archive(self, filename, generate):
        with tempfile.TemporaryDirectory(dir=self.server.store.root) as directory:
            target = Path(directory) / filename
            summary = generate(target)
            if summary:
                self.archive_summary = json.dumps(summary, ensure_ascii=True)
            self.headers_for(200, "application/zip", target.stat().st_size, f'attachment; filename="{filename}"')
            with target.open("rb") as stream:
                shutil.copyfileobj(stream, self.wfile)

    def headers_for(self, status, kind, length, disposition=None):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'")
        if disposition:
            self.send_header("Content-Disposition", disposition)
        if getattr(self, "archive_summary", None):
            self.send_header("X-Mandat-Summary", self.archive_summary)
        self.end_headers()

    def send_bytes(self, body, kind, disposition=None, status=200):
        self.headers_for(status, kind, len(body), disposition)
        self.wfile.write(body)

    def send_json(self, data, status=200):
        self.send_bytes(json.dumps(data, ensure_ascii=False).encode("utf-8"),
                        "application/json; charset=utf-8", status=status)

    def serve(self, method):
        try:
            self.dispatch(method)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Problem as exc:
            self.send_json({"error": str(exc)}, exc.status)
        except (BadZipFile, LargeZipFile, UnicodeError, json.JSONDecodeError, NotImplementedError) as exc:
            self.send_json({"error": "Не удалось прочитать ZIP или JSON. Проверьте архив и формат экспорта."}, 400)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, 400)
        except (sqlite3.Error, OSError, RuntimeError, TypeError):
            self.send_json({"error": "Операция не выполнена. Проверьте ZIP, свободное место и папку данных."}, 500)

    def do_GET(self):
        self.serve("GET")

    def do_POST(self):
        self.serve("POST")


def make_server(root, port, analyzer=None):
    store = Store(root, analyzer)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.authority = f"127.0.0.1:{server.server_port}"
    server.store = store
    return server


def main():
    parser = argparse.ArgumentParser(description="Локальный Mandat Manager")
    parser.add_argument("--data", type=Path, default=ROOT / "data")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    with make_server(args.data, args.port) as server:
        address = "http://" + server.authority
        print(f"Mandat Manager: {address}\nДанные: {args.data.resolve()}\nДля остановки нажмите Ctrl+C.", flush=True)
        if not args.no_browser:
            webbrowser.open(address)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()

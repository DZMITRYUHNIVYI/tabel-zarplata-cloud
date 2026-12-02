import hashlib
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import tempfile
from zipfile import BadZipFile, ZipFile
from zlib import error as ZipError

from analysis_engine import LocalAnalyzer, inspect_text, normalized
from telegram_html import parse_html

GIB = 1024 ** 3
MAX_UPLOAD = 8 * GIB
MAX_JSON = 128 * 1024 ** 2
MAX_FILE = 64 * 1024 ** 2
MAX_EXPANDED = 16 * GIB
FILES = {
    ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
    ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff",
    ".heic": "image/heic", ".avif": "image/avif",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS cases (
  id INTEGER PRIMARY KEY, number TEXT NOT NULL DEFAULT '', number_key TEXT NOT NULL DEFAULT '',
  plate TEXT NOT NULL DEFAULT '', plate_key TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '', violation TEXT NOT NULL DEFAULT '', deadline TEXT NOT NULL DEFAULT '',
  amount TEXT NOT NULL DEFAULT '', currency TEXT NOT NULL DEFAULT '',
  driver_id INTEGER REFERENCES drivers(id), processing TEXT NOT NULL DEFAULT 'new',
  payment TEXT NOT NULL DEFAULT 'unpaid', notified INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS case_number ON cases(number_key);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, reply INTEGER, sent_at TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS message_reply ON messages(reply);
CREATE TABLE IF NOT EXISTS assets (
  digest TEXT PRIMARY KEY, mime TEXT NOT NULL, extracted TEXT NOT NULL,
  proposal TEXT NOT NULL, analysis_note TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id),
  slot TEXT NOT NULL, file_name TEXT NOT NULL, digest TEXT REFERENCES assets(digest),
  proposal TEXT NOT NULL, analysis_note TEXT NOT NULL,
  case_id INTEGER REFERENCES cases(id), decision TEXT NOT NULL DEFAULT 'pending',
  UNIQUE(message_id,slot)
);
CREATE INDEX IF NOT EXISTS source_case ON sources(case_id);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES cases(id),
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  event TEXT NOT NULL, details TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  filename TEXT NOT NULL, summary TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachment_issues (
  message_id INTEGER NOT NULL REFERENCES messages(id), slot TEXT NOT NULL,
  filename TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(message_id,slot,filename)
);
CREATE TABLE IF NOT EXISTS case_details (
  case_id INTEGER PRIMARY KEY REFERENCES cases(id), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS analysis_batches (
  id TEXT PRIMARY KEY, manifest TEXT NOT NULL, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS analysis_results (
  batch_id TEXT NOT NULL REFERENCES analysis_batches(id), entry_id TEXT NOT NULL,
  source_id INTEGER NOT NULL REFERENCES sources(id), context TEXT NOT NULL,
  data TEXT NOT NULL, PRIMARY KEY(batch_id,entry_id)
);
CREATE INDEX IF NOT EXISTS analysis_source ON analysis_results(source_id);
CREATE TABLE IF NOT EXISTS analysis_failures (
  source_id INTEGER PRIMARY KEY REFERENCES sources(id), context TEXT NOT NULL, reason TEXT NOT NULL
);
"""


def event(db, case_id, title, details=""):
    db.execute("INSERT INTO history(case_id,event,details) VALUES(?,?,?)", (case_id, title, details))


class Store:
    def __init__(self, root, analyzer=None):
        self.root = Path(root)
        self.files = self.root / "documents"
        self.files.mkdir(parents=True, exist_ok=True)
        self.analyzer = analyzer if analyzer is not None else LocalAnalyzer()
        with closing(self.connect()) as db, db:
            db.executescript(SCHEMA)

    def connect(self):
        db = sqlite3.connect(self.root / "mandat.sqlite3", timeout=30)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return db

    @contextmanager
    def import_transaction(self, db):
        db.execute("BEGIN IMMEDIATE")
        new_files = []
        try:
            yield new_files
            db.commit()
        except BaseException:
            # No other importer can reference these files before this write lock is released.
            try:
                for path in new_files:
                    path.unlink(missing_ok=True)
            finally:
                db.rollback()
            raise

    def import_zip(self, path, filename):
        with ZipFile(path) as archive, closing(self.connect()) as db:
            members = {}
            expanded = 0
            for info in archive.infolist():
                expanded += info.file_size
                if expanded > MAX_EXPANDED:
                    raise ValueError("Распакованный архив превышает 16 ГиБ.")
                if info.is_dir():
                    continue
                key = zip_path(info.filename)
                if key is None or key in members:
                    raise ValueError("Небезопасное или повторяющееся имя файла в ZIP.")
                members[key] = info
            results = [key for key in members if PurePosixPath(key).name == "result.json"]
            chat, title, prefix, messages, kind = read_export(archive, members, results)
            stats = dict(messages=0, attachments=0, review=0, linked=0, missing=0, damaged=0,
                         oversized=0, seen_messages=0, photos=0, pdfs=0, other=0,
                         new_photos=0, new_pdfs=0, new_other=0, format=kind, issues=[])
            with self.import_transaction(db) as new_files:
                bind_chat(db, chat, title, messages)
                for message in messages:
                    self._import_message(db, archive, members, prefix, message, stats, new_files)
                db.execute("INSERT INTO imports(filename,summary) VALUES(?,?)", (filename, json.dumps(stats)))
            return stats

    def _import_message(self, db, archive, members, prefix, message, stats, new_files):
        if not isinstance(message, dict) or type(message.get("id")) is not int:
            raise ValueError("В экспорте есть сообщение без числового ID.")
        mid = message["id"]
        reply = message.get("reply_to_message_id")
        body = telegram_text(message.get("text"))
        stats["messages"] += db.execute(
            "INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?)",
            (mid, reply if type(reply) is int else None, str(message.get("date") or ""),
             str(message.get("from") or message.get("actor") or ""), body),
        ).rowcount
        stats["seen_messages"] += 1
        if type(reply) is int:
            db.execute("UPDATE messages SET reply=? WHERE id=? AND reply IS NULL", (reply, mid))
        proposal, ambiguous = inspect_text(body) if message.get("type") == "message" else ({}, False)
        media = message.get("media", []) if isinstance(message.get("media"), list) else []
        media = [tuple(pair) for pair in media if isinstance(pair, (tuple, list)) and len(pair) == 2
                 and pair[0] in ("photo", "file") and isinstance(pair[1], str) and pair[1]]
        media.extend((field, message[field]) for field in ("photo", "file")
                     if isinstance(message.get(field), str) and message[field])
        unavailable = False
        for slot, raw in media:
            path = zip_path(raw)
            member = members.get(str(prefix / path)) if path else None
            mime = FILES.get(PurePosixPath(raw).suffix.lower())
            if mime is None and str(message.get("mime_type")) in FILES.values():
                mime = message["mime_type"]
            mime = mime or "application/octet-stream"
            group = "pdfs" if mime == "application/pdf" else "photos" if slot == "photo" or mime.startswith("image/") else "other"
            stats[group] += 1
            problem = "missing" if member is None else "oversized" if member.file_size > MAX_FILE else ""
            if not problem:
                try:
                    digest, blob = self._save_file(archive, member, new_files)
                except (BadZipFile, ZipError, EOFError, RuntimeError, NotImplementedError):
                    problem = "damaged"
            if problem:
                stats[problem] += 1
                stats["issues"].append(dict(message_id=mid, filename=PurePosixPath(raw).name, reason=problem))
                db.execute("INSERT OR REPLACE INTO attachment_issues VALUES(?,?,?,?)",
                           (mid, slot, PurePosixPath(raw).name, problem))
                unavailable = True
                continue
            db.execute("DELETE FROM attachment_issues WHERE message_id=? AND slot=? AND filename=?",
                       (mid, slot, PurePosixPath(raw).name))
            asset = db.execute("SELECT * FROM assets WHERE digest=?", (digest,)).fetchone()
            if asset is None:
                if mime == "application/octet-stream":
                    extracted, extracted_proposal, note = "", {}, "Связанный файл. Доступен для скачивания."
                else:
                    extracted, extracted_proposal, note = self.analyzer.analyze(blob, mime)
                db.execute("INSERT INTO assets VALUES(?,?,?,?,?)",
                           (digest, mime, extracted, json.dumps(extracted_proposal, ensure_ascii=False), note))
            else:
                extracted_proposal, note = json.loads(asset["proposal"]), asset["analysis_note"]
            proposal_for_file = dict(extracted_proposal)
            if "Не удалось извлечь текст PDF" in note or not valid_header(blob, mime):
                stats["damaged"] += 1
                name = PurePosixPath(raw).name
                stats["issues"].append(dict(message_id=mid, filename=name, reason="damaged"))
                db.execute("INSERT OR REPLACE INTO attachment_issues VALUES(?,?,?,?)", (mid, slot, name, "damaged"))
            if len(media) == 1:
                if ambiguous:
                    note += " Найдены противоречивые реквизиты в сообщении."
                for key, value in proposal.items():
                    if key not in proposal_for_file:
                        proposal_for_file[key] = value
                    elif normalized(proposal_for_file[key]) != normalized(value):
                        proposal_for_file.pop(key)
                        note += " Текст сообщения и документа расходятся."
            new = self._create_source(db, mid, f"{slot}:{digest}", PurePosixPath(path).name,
                                      digest, proposal_for_file, note, stats)
            stats["attachments"] += new
            stats["new_" + group] += new
        if (proposal or ambiguous) and not media:
            note = "Найдены противоречивые реквизиты." if ambiguous else "Данные из сообщения Telegram."
            self._create_source(db, mid, "text", "", None, proposal, note, stats)
        elif unavailable:
            self._create_source(db, mid, "missing", "", None, proposal if len(media) == 1 else {},
                                "Вложение отсутствует, повреждено или превышает 64 МиБ.", stats)
        elif media:
            db.execute("UPDATE sources SET decision='ignored' WHERE message_id=? AND slot='missing' AND decision='pending'",
                       (mid,))

    def _save_file(self, archive, member, new_files):
        digest = hashlib.sha256()
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=self.files, delete=False) as out, archive.open(member) as stream:
                temporary = Path(out.name)
                while chunk := stream.read(1024 * 1024):
                    digest.update(chunk)
                    out.write(chunk)
            key = digest.hexdigest()
            target = self.files / key
            if not target.exists():
                os.replace(temporary, target)
                new_files.append(target)
            return key, target
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    @staticmethod
    def _create_source(db, mid, slot, name, digest, proposal, note, stats):
        if db.execute("SELECT 1 FROM sources WHERE message_id=? AND (slot=? OR (digest IS NOT NULL AND digest=?))",
                      (mid, slot, digest)).fetchone():
            return 0
        db.execute("INSERT INTO sources(message_id,slot,file_name,digest,proposal,analysis_note) "
                   "VALUES(?,?,?,?,?,?)", (mid, slot, name, digest, json.dumps(proposal, ensure_ascii=False), note))
        stats["review"] += 1
        return 1


def telegram_text(value):
    if isinstance(value, str):
        return value
    return "".join(part if isinstance(part, str) else part.get("text", "")
                   for part in value if isinstance(part, str) or
                   (isinstance(part, dict) and isinstance(part.get("text"), str))) if isinstance(value, list) else ""


def zip_path(raw):
    value = raw.replace("\\", "/")
    path = PurePosixPath(value)
    if not path.parts or path.is_absolute() or ".." in path.parts or "\0" in value or ":" in value:
        return None
    return str(path)


def valid_header(path, mime):
    with path.open("rb") as stream:
        header = stream.read(1024)
    if mime == "application/pdf":
        return b"%PDF-" in header
    if mime.startswith("image/"):
        try:
            from PIL import Image
        except ImportError:
            return bool(header)
        try:
            with Image.open(path) as image:
                image.verify()
            return True
        except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
            # Pillow builds without HEIC support can still retain original HEICs.
            return mime == "image/heic" and header[4:8] == b"ftyp"
    return True


def read_export(archive, members, results):
    if results:
        if len(results) != 1 or members[results[0]].file_size > MAX_JSON:
            raise ValueError("Нужен один result.json размером до 128 МиБ.")
        result = results[0]
        with archive.open(members[result]) as stream:
            data = json.load(stream)
        if (not isinstance(data, dict) or not isinstance(data.get("messages"), list)
                or type(data.get("id")) is not int or data["id"] <= 0
                or data.get("type") not in ("private_group", "public_group",
                                            "private_supergroup", "public_supergroup")):
            raise ValueError("Нужен JSON-экспорт одной группы из Telegram Desktop.")
        return str(data["id"]), str(data.get("name") or ""), PurePosixPath(result).parent, data["messages"], "JSON"
    html = [key for key in members if PurePosixPath(key).name == "messages.html"]
    if len(html) != 1:
        raise ValueError("Нужен result.json или messages.html из экспорта одной группы Telegram.")
    prefix = PurePosixPath(html[0]).parent
    pages = []
    for key in members:
        path = PurePosixPath(key)
        page = re.fullmatch(r"messages(\d*)\.html", path.name)
        if page and path.parent == prefix:
            pages.append((int(page[1] or 1), key))
    if (sum(members[key].file_size for _, key in pages) > MAX_JSON
            or [n for n, _ in sorted(pages)] != list(range(1, len(pages) + 1))):
        raise ValueError("HTML-экспорт превышает 128 МиБ или содержит неполную нумерацию страниц.")
    title, author, messages = "", "", []
    for _, key in sorted(pages):
        page_title, entries, author = parse_html(archive.read(members[key]).decode("utf-8-sig"), author)
        if title and page_title and normalized(title) != normalized(page_title):
            raise ValueError("Страницы HTML относятся к разным группам.")
        title = title or page_title
        messages.extend(entries)
    if not title or not messages:
        raise ValueError("В HTML отсутствует заголовок группы или сообщения Telegram Desktop.")
    return None, title, prefix, messages, "HTML"


def bind_chat(db, chat, title, messages):
    metadata = dict(db.execute("SELECT key,value FROM metadata"))
    old_id, old_title = metadata.get("chat"), metadata.get("chat_title")
    if old_id and chat and old_id != chat:
        raise ValueError("Этот архив из другой группы. Используйте отдельную папку данных.")
    same_id = bool(chat and chat == old_id)
    if (old_id or old_title) and not same_id:
        shared, conflicts = 0, 0
        for message in messages:
            if not isinstance(message, dict) or type(message.get("id")) is not int:
                continue
            stamp = str(message.get("date") or "")[:19]
            if not stamp:
                continue
            row = db.execute("SELECT sent_at FROM messages WHERE id=?", (message["id"],)).fetchone()
            if row and row[0]:
                if row[0][:19] == stamp:
                    shared += 1
                else:
                    conflicts += 1
        if conflicts or not (shared or (old_title and title and normalized(old_title) == normalized(title))):
            raise ValueError("Не удалось подтвердить группу HTML. Сначала импортируйте пересекающийся экспорт той же группы.")
    if chat:
        db.execute("INSERT OR IGNORE INTO metadata VALUES('chat',?)", (chat,))
    if title and (same_id or not old_title):
        db.execute("INSERT OR REPLACE INTO metadata VALUES('chat_title',?)", (title,))

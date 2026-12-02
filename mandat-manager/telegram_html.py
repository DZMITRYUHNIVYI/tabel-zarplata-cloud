"""Read single-chat Telegram Desktop HTML exports without executing HTML."""
from datetime import datetime
from html.parser import HTMLParser
import re
from urllib.parse import unquote, urlsplit

VOID = set("area base br col embed hr img input link meta param source track wbr".split())


class Element:
    def __init__(self, tag, attrs=()):
        self.tag = tag
        self.attrs = dict(attrs)
        self.classes = self.attrs.get("class", "").split()
        self.children = []

    def walk(self):
        yield self
        for child in self.children:
            if isinstance(child, Element):
                yield from child.walk()

    def text(self):
        if self.tag == "br":
            return "\n"
        return "".join(child.text() if isinstance(child, Element) else child for child in self.children)

    def find(self, name):
        return next((e for e in self.walk() if name in e.classes), None)


class ExportParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.entries = []
        self.header = None

    def handle_starttag(self, tag, attrs):
        node = Element(tag, attrs)
        if not self.stack:
            if "message" in node.classes:
                self.entries.append(node)
            elif "page_header" in node.classes:
                self.header = node
            else:
                return
        else:
            self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        if self.stack:
            self.stack[-1].children.append(data)


def parse_html(text, author=""):
    parser = ExportParser()
    parser.feed(text)
    parser.close()
    title = parser.header.find("text") if parser.header else None
    entries = []
    for entry in parser.entries:
        identity = re.fullmatch(r"message(\d+)", entry.attrs.get("id", ""))
        if not identity:
            continue  # Telegram's synthetic day separators carry negative IDs.
        date = entry.find("date")
        stamp = date.attrs.get("title", "") if date else ""
        stamp_match = re.match(r"(\d\d\.\d\d\.\d{4} \d\d:\d\d:\d\d)", stamp)
        if stamp_match:
            stamp = datetime.strptime(stamp_match[1], "%d.%m.%Y %H:%M:%S").isoformat()
        name = entry.find("from_name")
        if name is not None:
            author = name.text().strip()
        elif "joined" not in entry.classes and "service" not in entry.classes:
            author = ""
        body = entry.find("body")
        snippet = next((n for n in body.children if isinstance(n, Element) and "text" in n.classes), None) if body else None
        if snippet is None and "service" in entry.classes:
            snippet = body
        reply = entry.find("reply_to")
        reply_id = None
        if reply:
            for anchor in reply.walk():
                if anchor.tag == "a":
                    match = re.search(r"(?:go_to_message|message)(\d+)", anchor.attrs.get("href", ""))
                    if not match:
                        match = re.search(r"GoToMessage\((\d+)\)", anchor.attrs.get("onclick", ""))
                    if match:
                        reply_id = int(match[1])
                        break
        media = []
        for section in (e for e in entry.walk() if "media_wrap" in e.classes):
            for node in section.walk():
                if node.tag != "a":
                    continue
                url = urlsplit(node.attrs.get("href", ""))
                if url.scheme or url.netloc or not url.path or url.path.startswith("#"):
                    continue
                path = unquote(url.path)
                kind = "photo" if "photo_wrap" in node.classes or path.startswith("photos/") else "file"
                media.append((kind, path))
            if not any(node.tag == "a" and node.attrs.get("href") for node in section.walk()):
                stub = section.find("media_file") or section.find("media_photo")
                if stub is not None:
                    label = stub.find("title")
                    media.append(("file", "(Не выгружено) " + (label.text().strip() if label else "Вложение")))
        entries.append(dict(id=int(identity[1]), type="service" if "service" in entry.classes else "message",
                            date=stamp, text=snippet.text().strip() if snippet else "",
                            **{"from": author if "service" not in entry.classes else ""},
                            reply_to_message_id=reply_id, media=list(dict.fromkeys(media))))
    return title.text().strip() if title else "", entries, author

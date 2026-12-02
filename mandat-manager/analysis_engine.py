"""Local document analysis. Replace Analyzer with an adapter implementing analyze()."""
import re
from datetime import date
from pathlib import Path
from typing import Protocol
from decimal import Decimal, InvalidOperation


class Analyzer(Protocol):
    def analyze(self, path: Path, kind: str) -> tuple[str, dict, str]: ...


def normalized(value):
    return "".join(c for c in str(value or "").upper() if c.isalnum())


def iso_date(value):
    value = value.strip()
    if re.fullmatch(r"\d{2}\.\d{2}\.\d{4}", value):
        day, month, year = value.split(".")
        value = f"{year}-{month}-{day}"
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ValueError("Укажите дату в формате ГГГГ-ММ-ДД.")
    return date.fromisoformat(value).isoformat()


def amount(value):
    try:
        number = Decimal(value.strip().replace(",", "."))
        if not number.is_finite() or number < 0 or number > 999999999 or number != number.quantize(Decimal(".01")):
            raise ValueError
        return format(number, ".2f")
    except (InvalidOperation, ValueError):
        raise ValueError("Укажите сумму от 0 до 999999999, до двух знаков после запятой.") from None


LABELS = {
    "number": r"Aktenzeichen|Kassenzeichen|Geschäftszeichen|Vorgangsnummer|Référence du dossier|Numero verbale|Номер мандата",
    "plate": r"Amtliches Kennzeichen|Kennzeichen|Immatriculation|Targa|Госномер",
    "city": r"Tatort|Ort des Verstoßes|Lieu de l'infraction|Место нарушения|Город",
    "violation": r"Tatdatum|Tattag|Date de l'infraction|Дата нарушения",
    "deadline": r"Zahlungsfrist bis|Zahlbar bis|Date limite de paiement|Срок оплаты",
    "amount": r"Verwarnungsgeld|Gesamtbetrag|Montant total|Сумма",
}
IDENTIFIER = r"[A-Z0-9][A-Z0-9 ./-]{2,39}"
PLATE = r"[A-ZА-Я0-9][A-ZА-Я0-9 -]{2,15}"
EUROS = r"(\d{1,9}(?:[,.]\d{1,2})?)\s*(?:€|EUR|euro)"


def inspect_text(text):
    found = {}
    for key, labels in LABELS.items():
        values = re.findall(rf"^[ \t]*(?:{labels})[ \t]*:[ \t]*([^\r\n]+)", text, re.M | re.I)
        if values:
            found[key] = values
    lines = [line.strip() for line in text.strip().splitlines()]
    if (len(lines) == 6 and re.fullmatch(IDENTIFIER, lines[0], re.I)
            and any(c.isdigit() for c in lines[0]) and re.search(r"[^\W\d_]", lines[1])
            and re.fullmatch(r"\d{2}\.\d{2}\.\d{4}", lines[2])
            and re.fullmatch(PLATE, lines[3], re.I) and any(c.isdigit() for c in lines[3])
            and re.fullmatch(EUROS, lines[4], re.I) and re.search(r"[^\W\d_]", lines[5])):
        for key, value in zip(("number", "city", "violation", "plate", "amount", "driver_name"), lines):
            found.setdefault(key, []).append(value)
    result = {}
    ambiguous = False
    for key, values in found.items():
        parsed = set()
        for value in values:
            value = value.strip()
            try:
                if key in ("deadline", "violation"):
                    value = iso_date(value)
                elif key == "amount":
                    match = re.fullmatch(EUROS, value, re.I)
                    if not match:
                        continue
                    value = amount(match[1])
                elif key in ("number", "plate"):
                    pattern = IDENTIFIER if key == "number" else PLATE
                    if not re.fullmatch(pattern, value, re.I) or not any(c.isdigit() for c in value):
                        continue
                elif not value or len(value) > 160:
                    continue
                parsed.add(value)
            except ValueError:
                continue
        if len(parsed) == 1:
            result[key] = parsed.pop()
        elif len(parsed) > 1:
            ambiguous = True
    if "amount" in result:
        result["currency"] = "EUR"
    return result, ambiguous


class LocalAnalyzer:
    def analyze(self, path, kind):
        if kind != "application/pdf":
            return "", {}, "Изображение: требуется ручная проверка."
        try:
            from pypdf import PdfReader
        except ImportError:
            return "", {}, "Для чтения PDF установите pypdf."
        try:
            with path.open("rb") as stream:
                reader = PdfReader(stream)
                if reader.is_encrypted:
                    return "", {}, "PDF защищён паролем."
                limit = min(12, len(reader.pages))
                parts = [(reader.pages[i].extract_text() or "")[:20000] for i in range(limit)]
                value = "\n".join(parts).strip()[:50000]
                if not value:
                    return "", {}, "Текстового слоя нет. Проверьте документ вручную."
                note = "Извлечён текст PDF."
                if len(reader.pages) > limit:
                    note = f"Извлечён текст первых {limit} страниц PDF."
                proposal, ambiguous = inspect_text(value)
                if ambiguous:
                    note += " Найдены противоречивые реквизиты."
                return value, proposal, note
        except Exception:
            return "", {}, "Не удалось извлечь текст PDF. Проверьте документ вручную."

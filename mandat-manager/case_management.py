import json
import re

from analysis_engine import iso_date, normalized
from ai_exchange import DOC_TYPES, FIELDS, dump

WORKFLOW = {
    "new": "Новый", "accepted": "Принят в работу", "driver_pending": "Устанавливаем водителя",
    "response_prepared": "Ответ подготовлен", "response_sent": "Ответ отправлен",
    "payment_forwarded": "Передан на оплату", "closed": "Дело закрыто",
}
RESPONSE = {
    "unknown": "Не указан", "not_required": "Ответ не требуется", "waiting": "Ожидает ответа",
    "prepared": "Ответ подготовлен", "sent": "Ответ отправлен",
}
EXTRA = {
    key: FIELDS[key] for key in ("country", "violation_time", "authority", "letter_date",
                                 "response_deadline", "next_action")
}
EXTRA.update(document_type="Тип документа", workflow="Этап работы", response="Статус ответа")
TABS = {
    "all": "Все мандаты", "new": "Новые", "attention": "Требуют внимания",
    "driver": "Ожидают определения водителя", "response": "Ожидают ответа",
    "payment": "Ожидают оплаты", "late": "Просроченные", "closed": "Закрытые",
}


def extra_fields(data, previous=None):
    previous = previous or {}
    details = {}
    for key in EXTRA:
        value = data.get(key, previous.get(key, ""))
        if not isinstance(value, str):
            raise ValueError(f"Проверьте поле «{EXTRA[key]}».")
        value = value.strip()
        if len(value) > (400 if key == "next_action" else 160) or len(value.splitlines()) > 1:
            raise ValueError(f"Проверьте длину поля «{EXTRA[key]}».")
        if value and key in ("letter_date", "response_deadline"):
            value = iso_date(value)
        if value and key == "violation_time" and not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?", value):
            raise ValueError("Укажите время нарушения в формате ЧЧ:ММ или ЧЧ:ММ:СС.")
        permitted = {"document_type": DOC_TYPES, "workflow": WORKFLOW, "response": RESPONSE}
        if key in permitted and value and value not in permitted[key]:
            raise ValueError(f"Проверьте поле «{EXTRA[key]}».")
        if value:
            details[key] = value
    return details


def attach_details(case):
    extra = json.loads(case.pop("extra_json", None) or "{}")
    case.update(extra)
    case.setdefault("workflow", "new")
    case.setdefault("response", "unknown")
    return case


def persist_details(db, case_id, extra):
    db.execute("INSERT OR REPLACE INTO case_details VALUES(?,?)", (case_id, dump(extra)))


def belongs(case, tab):
    closed = case["workflow"] == "closed"
    return {
        "all": True,
        "new": not closed and case["workflow"] == "new" and case["processing"] == "new",
        "attention": bool(case["attention"]),
        "driver": not closed and (case["workflow"] == "driver_pending" or
                                  (not case["driver_id"] and case.get("document_type") == "driver_request")),
        "response": not closed and case["response"] in ("waiting", "prepared"),
        "payment": not closed and case["payment"] == "unpaid" and
                   bool(case.get("amount") or case.get("deadline") or case["workflow"] == "payment_forwarded"),
        "late": case["attention"] == "late",
        "closed": closed,
    }.get(tab, True)


def proposed_form(result):
    if not result or not result["complete"] or result["stale"]:
        return {}
    if result["type"] not in DOC_TYPES or result["type"] in ("unrelated", "unknown"):
        return {}
    return {"document_type": result["type"],
            **{key: entry["value"] for key, entry in result["fields"].items() if entry["value"] is not None}}


def strong_identity(case, result):
    if (not proposed_form(result) or result["type_confidence"] < 0.80
            or not any(item["page"] is not None for item in result["type_evidence"])):
        return False
    fields = result["fields"]

    def matches(key):
        field = fields[key]
        return (bool(normalized(case.get(key))) and field["confidence"] >= 0.85
                and normalized(case[key]) == normalized(field["value"])
                and any(item["page"] is not None for item in field["evidence"]))

    if not matches("number") or not matches("authority"):
        return False
    if not any(matches(key) for key in ("plate", "violation")):
        return False
    return all(not (case.get(key) and fields[key]["value"] and
                    normalized(case[key]) != normalized(fields[key]["value"]))
               for key in ("plate", "violation", "country", "city"))


def duplicate_drafts(db, source_id, result):
    from ai_exchange import draft

    current = proposed_form(result)
    if not current.get("number"):
        return []
    matches = []
    for row in db.execute("""SELECT DISTINCT r.source_id FROM analysis_results r JOIN sources s ON s.id=r.source_id
                             WHERE r.source_id<>? AND s.decision='pending'""", (source_id,)):
        other = draft(db, row["source_id"])
        other_fields = proposed_form(other)
        if other_fields and strong_identity(current, other) and strong_identity(other_fields, result):
            matches.append(row["source_id"])
    return matches

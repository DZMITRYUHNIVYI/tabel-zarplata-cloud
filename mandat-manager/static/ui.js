"use strict";

if (window.self !== window.top) document.documentElement.classList.add('embedded');

const main = document.querySelector("#main");
const notice = document.querySelector("#notice");
const labels = {
  number: "Номер мандата", plate: "Госномер", city: "Город", violation: "Дата нарушения",
  deadline: "Срок оплаты", amount: "Сумма", currency: "Валюта", driver_name: "Водитель"
};
const attentionLabels = {late: "Просрочено", soon: "До 7 дней", unknown: "Срок не указан"};
let navigation = 0;
let noticeTimer;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
}
const e = escapeHtml;

async function api(url, options) {
  const response = await fetch("./api/" + url, options);
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.error || "Операция не выполнена.");
  }
  return response.json();
}

function post(url, data) {
  return api(url, {
    method: "POST", headers: {"X-Mandat": "1", "Content-Type": "application/json"},
    body: JSON.stringify(data)
  });
}

function inform(text, error = false) {
  clearTimeout(noticeTimer);
  notice.textContent = text;
  notice.classList.toggle("error", error);
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 9500 : 4200);
}

function run(button, work) {
  if (button.disabled) return;
  button.disabled = true;
  Promise.resolve().then(work).catch(error => inform(error.message, true))
    .finally(() => { button.disabled = false; });
}

function heading(title, description = "", actions = "") {
  return '<header class="pagehead"><div><h1>' + e(title) + "</h1>" +
    (description ? '<p class="muted">' + e(description) + "</p>" : "") +
    '</div><div class="actions">' + actions + "</div></header>";
}
function back(text, href) {
  return '<a class="back" href="' + href + '">← ' + e(text) + "</a>";
}
function empty(text, action = "") {
  return '<div class="panel empty"><p class="muted">' + e(text) + "</p>" + action + "</div>";
}
function options(values, selected, blank) {
  return (blank === undefined ? "" : '<option value="">' + e(blank) + "</option>") +
    Object.entries(values).map(([value, label]) => '<option value="' + e(value) + '"' +
      (String(selected ?? "") === value ? " selected" : "") + ">" + e(label) + "</option>").join("");
}
function formatDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split("-").reverse().join(".") : (value || "—");
}
function time(value) {
  if (!value) return "Дата не указана";
  const parsed = new Date(value);
  return isNaN(parsed) ? value : parsed.toLocaleString("ru", {dateStyle: "short", timeStyle: "short"});
}
function pill(text, style = "") {
  return '<span class="pill ' + e(style) + '">' + e(text) + "</span>";
}

function table(cases, config, filtered) {
  if (!cases.length) {
    return empty(filtered ? "По выбранным условиям мандаты не найдены." :
      "Здесь появятся подтверждённые мандаты. Импортируйте ZIP или создайте карточку вручную.",
      filtered ? '<a href="#/">Сбросить фильтры</a>' : '<a href="#/import">Импортировать ZIP</a>');
  }
  return '<div class="panel tablewrap"><table><thead><tr><th>Мандат / госномер</th><th>Нарушение</th>' +
    '<th>Водитель</th><th>Сумма</th><th>Статусы</th><th>Сроки</th></tr></thead><tbody>' +
    cases.map(c => '<tr><td><a href="#/case/' + c.id + '"><strong>' + e(c.number || "Карточка №" + c.id) +
      '</strong></a><span class="muted">' + e(c.plate || "—") + '</span></td><td>' + e(c.city || "—") +
      '<span class="muted">' + e(formatDate(c.violation)) + '</span></td><td>' + e(c.driver_name || "—") +
      '</td><td>' + (c.amount ? e([c.amount.replace(".", ","), c.currency].filter(Boolean).join(" ")) : "—") + '</td><td>' +
      pill(config.workflow[c.workflow]) + pill(config.payments[c.payment], c.payment === "paid" ? "paid" : "") +
      '</td><td>' + (c.deadline ? '<span class="muted">Оплата ' + e(formatDate(c.deadline)) + '</span>' : '') +
      (c.response_deadline ? '<span class="muted">Ответ ' + e(formatDate(c.response_deadline)) + '</span>' : '') +
      (c.attention ? pill(attentionLabels[c.attention], c.attention) : "") +
      "</td></tr>").join("") + "</tbody></table></div>";
}

async function overview(query, version) {
  const params = new URLSearchParams(query);
  const config = await api("overview?" + params);
  if (version !== navigation) return;
  const tab = params.get("tab") || "all";
  const tabs = Object.entries(config.tabs).map(([key,label]) =>
    '<a class="button ' + (tab === key ? "primary" : "") + '" href="#/?tab=' + e(key) + '">' +
    e(label) + ' <span class="count">' + config.counts[key] + '</span></a>').join("");
  main.innerHTML = heading("Мандаты", "", '<a class="button primary" href="#/new">Создать мандат</a>') +
    '<div class="stats">' +
    '<a class="stat" href="#/"><strong>' + config.total + '</strong><span>Всего мандатов</span></a>' +
    '<a class="stat" href="#/?tab=attention"><strong>' + config.attention + '</strong><span>Требуют внимания</span></a>' +
    '<a class="stat" href="#/review"><strong>' + config.pending + '</strong><span>Материалы на проверке</span></a></div>' +
    '<div class="dashboard-tabs" aria-label="Разделы">' + tabs +
    '<a class="button" href="#/review?ai=1">Требуют проверки ИИ <span class="count">' + config.ai_pending +
    '</span></a></div>' +
    '<form class="panel filters" id="filters"><label>Номер, госномер, водитель или город<input type="search" name="q" placeholder="Например, CB836ST" value="' +
    e(params.get("q")) + '"></label><label>Обработка<select name="processing">' +
    options(config.processing, params.get("processing"), "Все статусы") + '</select></label>' +
    '<label>Оплата<select name="payment">' + options(config.payments, params.get("payment"), "Все статусы") + '</select></label>' +
    '<label class="check"><input type="checkbox" name="attention" value="1"' +
    (params.get("attention") ? " checked" : "") + '> Требуют внимания</label><button class="button primary">Найти</button></form>' +
    '<div class="actions"><p class="muted">Найдено: ' + config.cases.length +
    '</p><p><a href="./api/report.csv?' + e(params.toString()) + '">Скачать отчёт CSV</a></p>' +
    '<p><a href="./api/backup">Резервная копия</a></p></div>' +
    table(config.cases, config, tab !== "all" || Boolean(params.get("q") || params.get("processing") || params.get("payment")));
  document.querySelector("#filters").addEventListener("submit", event => {
    event.preventDefault();
    const values = new URLSearchParams([...new FormData(event.target)].filter(([, value]) => value.trim()));
    if (tab !== "all") values.set("tab", tab);
    location.hash = values.size ? "/?" + values : "/";
  });
}

function input(label, name, value, attrs = "") {
  return '<label>' + e(label) + '<input name="' + name + '" value="' + e(value) + '" ' + attrs + '></label>';
}
function select(label, name, values, chosen, blank) {
  return '<label>' + e(label) + '<select name="' + name + '">' + options(values, chosen, blank) + '</select></label>';
}

function caseForm(data, drivers, config, button, reviewControls = "") {
  return '<form id="case-form" class="gridform">' +
    input("Номер мандата", "number", data.number, 'maxlength="160"') +
    input("Госномер", "plate", data.plate, 'maxlength="160"') +
    input("Город", "city", data.city, 'maxlength="160"') +
    input("Страна", "country", data.country, 'maxlength="160"') +
    select("Водитель", "driver_id", Object.fromEntries(drivers.map(d => [d.id, d.name])), data.driver_id, "Не указан") +
    input("Дата нарушения", "violation", data.violation, 'type="date"') +
    input("Время нарушения", "violation_time", data.violation_time, 'type="time" step="1"') +
    input("Ведомство", "authority", data.authority, 'maxlength="160"') +
    input("Дата письма", "letter_date", data.letter_date, 'type="date"') +
    input("Срок ответа", "response_deadline", data.response_deadline, 'type="date"') +
    input("Срок оплаты", "deadline", data.deadline, 'type="date"') +
    input("Сумма", "amount", data.amount, 'inputmode="decimal" maxlength="16"') +
    select("Валюта", "currency", Object.fromEntries(config.currencies.map(c => [c, c])), data.currency, "Не указана") +
    select("Обработка", "processing", config.processing, data.processing || "new") +
    select("Оплата", "payment", config.payments, data.payment || "unpaid") +
    select("Тип документа", "document_type", config.types, data.document_type, "Не определён") +
    select("Этап работы", "workflow", config.workflow, data.workflow || "new") +
    select("Статус ответа", "response", config.response, data.response || "unknown") +
    input("Следующее действие", "next_action", data.next_action, 'maxlength="400"') +
    '<label class="wide">Заметка<textarea name="note" maxlength="4000">' + e(data.note) + '</textarea></label>' +
    '<label class="check wide"><input name="notified" type="checkbox"' + (data.notified ? " checked" : "") +
    '> Сообщил в группе</label>' + reviewControls +
    '<div class="actions wide"><button class="button primary">' + e(button) + "</button></div></form>";
}

function formCase(form, data) {
  const values = Object.fromEntries(new FormData(form));
  values.driver_id = Number(values.driver_id) || null;
  values.notified = form.elements.notified.checked;
  values.revision = data.revision;
  return values;
}

function documentPreview(source) {
  if (!source.digest) return "";
  const url = "./api/files/" + source.id;
  let preview = "";
  const allowedImages = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/avif"];
  const show = source.mime === "application/pdf" || allowedImages.includes(source.mime);
  if (show) {
    preview = source.mime === "application/pdf" ?
      '<iframe class="doc" loading="lazy" src="' + url + '" title="PDF: ' + e(source.file_name) + '"></iframe>' :
      '<img class="doc" loading="lazy" src="' + url + '" alt="' + e(source.file_name) + '">';
  }
  return '<div class="actions">' + (show ? '<a href="' + url + '" target="_blank" rel="noopener">Открыть отдельно</a>' : "") +
    '<a href="' + url + '?download=1">Скачать оригинал</a></div>' + preview;
}
function extracted(source) {
  return source.extracted ? '<details><summary>Извлечённый текст</summary><pre>' + e(source.extracted) + "</pre></details>" : "";
}
function messageBlock(message, context = false) {
  return '<div class="item" id="message-' + message.id + '"><small>№' + message.id + ' · ' + e(time(message.sent_at)) +
    (message.reply ? ' · Ответ на №' + message.reply : "") + (context ? " · Контекст переписки" : "") +
    '</small><p><strong>' + e(message.author || "Telegram") + '</strong></p>' +
    (message.body ? '<p class="pre">' + e(message.body) + "</p>" : "") + '</div>';
}

async function casePage(id, version) {
  const [data, drivers, config] = await Promise.all([id ? api("cases/" + id) : {}, api("drivers"), api("overview")]);
  if (version !== navigation) return;
  const docs = id ? '<section class="panel"><h2>Документы</h2>' +
    (data.sources.length ? data.sources.map(s => '<div class="item"><h3><a href="#/review/' + s.id + '">' +
     e(s.file_name || "Сообщение Telegram") + '</a></h3><small>№' + s.message_id + ' · ' + e(s.analysis_note) +
     "</small>" + (s.ai ? '<p>' + pill(config.types[s.ai.type]) +
         (s.ai.stale ? pill("Появилась новая переписка", "soon") : "") + '</p>' : "") +
     documentPreview(s) + extracted(s) + "</div>").join("") :
     '<p class="muted">Вложения появятся после привязки материалов.</p>') + "</section>" : "";
  const thread = id ? '<section class="panel"><h2>Переписка</h2>' +
    (data.messages.length ? data.messages.map(m => messageBlock(m, !m.direct)).join("") :
     '<p class="muted">Связанных сообщений пока нет.</p>') + "</section>" : "";
  const history = id ? '<section class="panel"><h2>История</h2>' +
    data.history.map(h => '<div class="item"><small>' + e(time(h.timestamp)) + '</small><p><strong>' +
      e(h.event) + '</strong></p><p class="pre">' + e(h.details) + "</p></div>").join("") + "</section>" : "";
  const statusChoices = Object.fromEntries(Object.entries(config.workflow).filter(([key]) => key !== "new"));
  if (data.payment === "paid") statusChoices.paid = "Оплачено";
  const selectedStatus = data.payment === "paid" ? "paid" : data.workflow;
  const telegram = id ? '<section class="panel"><h2>Сообщение для Telegram</h2>' +
     '<pre id="telegram-preview">' + e(data.telegram) + '</pre>' +
     '<div class="actions"><button class="button" id="copy-message">Скопировать для Telegram</button></div>' +
     '<div class="copy-status">' +
     select("Текст статуса", "copy_choice", statusChoices, selectedStatus, "Текущие статусы карточки") +
     '<button class="button" id="copy-status">Скопировать статус</button></div></section>' : "";
  main.innerHTML = back("К списку мандатов", "#/") +
    heading(id ? data.number || "Карточка №" + id : "Новый мандат", id ? data.plate : "",
      data.attention ? pill(attentionLabels[data.attention], data.attention) : "") +
    '<div class="columns"><div class="stack"><section class="panel"><h2>Данные мандата</h2>' +
    caseForm(data, drivers, config, "Сохранить карточку") + "</section>" + telegram + history +
    '</div><div class="stack">' + docs + thread + "</div></div>";
  const form = document.querySelector("#case-form");
  form.addEventListener("submit", event => {
    event.preventDefault();
    run(form.querySelector("button"), async () => {
      const result = await post(id ? "cases/" + id : "cases", formCase(form, data));
      inform("Карточка сохранена.");
      openCase(result.id);
    });
  });
  if (id) {
    document.querySelector("#copy-message").onclick = () => copyText(data.telegram);
    document.querySelector("#copy-status").onclick = () => {
      const choice = document.querySelector('[name="copy_choice"]').value;
      return copyText(statusChoices[choice] || data.status_text);
    };
  }
}

function openCase(id) {
  const hash = "#/case/" + id;
  if (location.hash === hash) render(); else location.hash = hash;
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    inform("Скопировано.");
  } catch {
    inform("Браузер не дал доступ к буферу обмена. Выделите и скопируйте текст вручную.", true);
  }
}

async function reviewList(query, version) {
  const params = new URLSearchParams(query);
  const list = await api("review?" + params);
  if (version !== navigation) return;
  const ignored = params.get("state") === "ignored";
  main.innerHTML = heading(ignored ? "Исключённые материалы" :
    params.get("ai") ? "Требуют проверки ИИ" : "Материалы на проверке", "",
    ignored ? '<a class="button" href="#/review">К очереди проверки</a>' :
      '<a class="button" href="#/review?ai=1">Результаты ИИ</a><a class="button" href="#/review?state=ignored">Исключённые материалы</a>') +
    '<form id="review-search" class="panel filters review-filters"><label>Номер, госномер или имя файла' +
    '<input type="search" name="q" value="' + e(params.get("q")) + '"></label>' +
    '<button class="button primary">Найти</button></form>' +
    (list.length ? '<div class="panel tablewrap"><table><thead><tr><th>Материал</th><th>Номер / госномер</th>' +
     '<th>Сообщение</th><th>Анализ</th></tr></thead><tbody>' + list.map(s =>
      '<tr><td><a href="#/review/' + s.id + '"><strong>' + e(s.file_name || "Сообщение №" + s.message_id) +
      '</strong></a></td><td>' + e(s.proposal.number || "—") + '<span class="muted">' + e(s.proposal.plate || "") +
      '</span></td><td>' + e(time(s.sent_at)) + (s.reply ? '<span class="muted">Ответ на №' + s.reply + '</span>' : "") +
      '</td><td>' + e(s.ai_type || s.analysis_note) + '</td></tr>').join("") + "</tbody></table></div>" :
      empty(params.get("q") ? "По этому запросу материалы не найдены." :
        ignored ? "Исключённых материалов пока нет." : "Материалов для ручной проверки пока нет."));
  document.querySelector("#review-search").onsubmit = event => {
    event.preventDefault();
    const value = event.target.elements.q.value.trim();
    if (value) params.set("q", value); else params.delete("q");
    location.hash = params.size ? "/review?" + params : "/review";
  };
}

function caseOption(c) {
  return [c.number || "Карточка №" + c.id, c.plate, c.city, formatDate(c.violation)].filter(Boolean).join(" · ");
}

function evidenceItems(items) {
  return items.map(proof => '<li>' + (proof.page ? "Страница " + proof.page : "Сообщение №" + proof.message_id) +
    " · " + e(proof.quote) + '</li>').join("");
}

function analysisPanel(analysis, config, related) {
  if (!analysis) return "";
  const pct = value => Math.round(value * 100) + "%";
  const content = Object.entries(analysis.fields).map(([key, field]) =>
    '<dt>' + e(config.ai_fields[key]) + '</dt><dd>' + (field.value === null ? '<span class="muted">Уточнить</span>' :
      e(field.value) + ' ' + pill(pct(field.confidence)) +
      '<ul class="evidence">' + evidenceItems(field.evidence) + '</ul>') + '</dd>').join("");
  return '<section class="panel"><h2>Предварительная карточка ИИ</h2><p>' +
    pill(config.types[analysis.type]) + ' ' + pill(pct(analysis.type_confidence)) +
    (analysis.stale ? ' ' + pill("Появились новые сообщения", "soon") : "") +
    (!analysis.complete ? ' ' + pill("Получено частей " + analysis.parts + "/" + analysis.expected, "soon") : "") +
    '</p><ul class="evidence">' + evidenceItems(analysis.type_evidence) + '</ul>' +
    '<dl class="proposal">' + content + '</dl>' +
    (analysis.events.length ? '<h3>Предлагаемые статусы из переписки</h3><ul class="evidence">' +
      analysis.events.map(event => '<li><strong>' + e(config.ai_events[event.status]) +
        '</strong> · №' + event.message_id + ' · ' + e(event.quote) + ' ' + pill(pct(event.confidence)) + '</li>').join("") +
      '</ul><p class="muted">Установите подтверждённый этап и статус ответа вручную. Оплата подтверждается в карточке.</p>' : "") +
    (analysis.actions.length ? '<h3>Предлагаемые действия</h3><ul class="evidence">' +
      analysis.actions.map(action => '<li>' + e(action) + '</li>').join("") + '</ul>' : "") +
    (analysis.links.length ? '<h3>Возможные связи по версии ИИ</h3><ul class="evidence">' +
      analysis.links.map(link => '<li>' + e([link.document_id ? "Документ №" + link.document_id : "",
        link.case_number, link.reason, pct(link.confidence)].filter(Boolean).join(" · ")) +
        '<ul class="evidence">' + evidenceItems(link.evidence) + '</ul></li>').join("") + '</ul>' : "") +
    (related.length ? '<h3>Вероятные повторы среди черновиков</h3><ul class="evidence">' +
      related.map(id => '<li><a href="#/review/' + id + '">Материал №' + id + '</a></li>').join("") + '</ul>' : "") +
    (analysis.issues.length ? '<h3>Неопределённости</h3><ul class="evidence">' +
      analysis.issues.map(issue => '<li>' + e(issue) + '</li>').join("") + '</ul>' : "") + "</section>";
}

async function reviewPage(id, version) {
  const [source, drivers, config] = await Promise.all([api("review/" + id), api("drivers"), api("overview")]);
  if (version !== navigation) return;
  const data = {...source.proposal};
  if (data.driver_name) {
    const exact = drivers.filter(d => d.name.trim().toUpperCase() === data.driver_name.trim().toUpperCase());
    if (exact.length === 1) data.driver_id = exact[0].id;
  }
  const matching = source.matches.map(c => '<div class="item"><a href="#/case/' + c.id +
    '" target="_blank" rel="noopener">' + e(caseOption(c)) + '</a><p class="muted">' + e(c.reasons.join(", ")) +
    '</p><button type="button" class="button pick" data-id="' + c.id + '">Выбрать</button></div>').join("");
  const active = source.decision === "pending";
  const unrelated = source.ai?.complete && !source.ai.stale && source.ai.type === "unrelated";
  const sameNumber = source.matches.some(candidate => candidate.reasons.includes("номер мандата"));
  const related = source.related_drafts || [];
  const override = unrelated ? '<section class="panel"><label class="check"><input type="checkbox" id="override-unrelated">' +
    ' Проверил оригинал: документ относится к штрафу</label></section>' : "";
  const force = sameNumber ? '<label class="check wide"><input type="checkbox" name="force_new">' +
    ' Подтверждаю, что это отдельное дело с тем же номером</label>' : "";
  const driverNote = data.driver_name && !data.driver_id ? '<p>Предложенный водитель: <strong>' +
    e(data.driver_name) + '</strong>. <a target="_blank" rel="noopener" href="#/drivers?name=' +
    e(encodeURIComponent(data.driver_name)) + '">Открыть форму справочника</a></p>' : "";
  const actions = active ?
    override + '<section class="panel"><h2>Привязать к существующему мандату</h2>' +
    (matching || '<p class="muted">Совпадения по номеру, госномеру, файлу или цепочке ответов не найдены.</p>') +
    '<form id="link-form" class="stack"><label>Карточка<select name="case_id" required>' +
    '<option value="">Выберите мандат</option>' + config.cases.map(c => '<option value="' + c.id + '">' +
      e(caseOption(c)) + '</option>').join("") +
    '</select></label><div><button class="button primary">Подтвердить привязку</button></div></form></section>' +
    '<section class="panel"><h2>Подтвердить карточку</h2><p class="muted">Сверьте поля с оригиналом. ' +
    'При однозначном совпадении материал добавится к существующему делу.</p>' + driverNote +
    caseForm(data, drivers, config, "Подтвердить карточку", force) + '</section>' +
    '<section class="panel"><button class="button" id="ignore">Исключить из очереди</button></section>' :
    '<section class="panel"><p>Материал уже проверен.</p><div class="actions">' +
    (source.case_id ? '<a href="#/case/' + source.case_id + '">Открыть карточку</a>' : "") +
    '<button class="button" id="reopen">Вернуть на проверку</button></div></section>';
  const facts = Object.entries(source.proposal).filter(([key]) => key in labels).map(([key,value]) =>
    '<dt>' + e(labels[key]) + '</dt><dd>' + e(value) + '</dd>').join("");
  main.innerHTML = back("К очереди проверки", "#/review") + heading(source.file_name || "Сообщение №" + source.message_id) +
    '<div class="columns"><div class="stack"><section class="panel"><h2>Оригинал</h2><p class="muted">' +
    e(source.analysis_note) + "</p>" + documentPreview(source) + extracted(source) +
    '</section>' + analysisPanel(source.ai, config, related) + '<section class="panel"><h2>Поля формы</h2>' +
    (facts ? '<dl class="proposal">' + facts + '</dl>' : '<p class="muted">Заполните поля по оригиналу вручную.</p>') +
    '</section><section class="panel"><h2>Переписка Telegram</h2>' +
    source.context.map(message => messageBlock(message, message.id !== source.message_id)).join("") +
    '</section></div><div class="stack">' + actions + "</div></div>";
  async function decide(data) {
    const result = await post("review/" + id, data);
    inform("Решение сохранено.");
    if (result.id) openCase(result.id); else location.hash = "/review";
  }
  if (!active) {
    document.querySelector("#reopen").onclick = event =>
      run(event.currentTarget, () => decide({action: "reopen"}));
    return;
  }
  const link = document.querySelector("#link-form");
  const form = document.querySelector("#case-form");
  link.onsubmit = event => {
    event.preventDefault();
    run(link.querySelector("button"), () => decide({action: "link", case_id: Number(link.elements.case_id.value),
      override_unrelated: Boolean(document.querySelector("#override-unrelated")?.checked)}));
  };
  document.querySelectorAll(".pick").forEach(button => {
    button.onclick = () => { link.elements.case_id.value = button.dataset.id; link.elements.case_id.focus(); };
  });
  form.onsubmit = event => {
    event.preventDefault();
    run(form.querySelector("button"), () => decide({action: "create", case: formCase(form, data),
      force_new: Boolean(form.elements.force_new?.checked),
      override_unrelated: Boolean(document.querySelector("#override-unrelated")?.checked)}));
  };
  document.querySelector("#ignore").onclick = event => {
    if (confirm("Исключить материал из очереди проверки? Исходное сообщение и файл останутся в базе.")) {
      run(event.currentTarget, () => decide({action: "ignore"}));
    }
  };
}

async function driverPage(id, version, suggested = "") {
  const drivers = await api("drivers");
  if (version !== navigation) return;
  const selected = drivers.find(driver => driver.id === id) || {};
  main.innerHTML = heading("Водители") + '<div class="columns"><section class="panel"><h2>Справочник</h2>' +
    (drivers.length ? drivers.map(d => '<div class="item"><a href="#/drivers/' + d.id +
      '"><strong>' + e(d.name) + '</strong></a><p class="pre muted">' + e(d.note) + "</p></div>").join("") :
      '<p class="muted">Добавьте первого водителя.</p>') +
    '</section><section class="panel"><h2>' + (selected.id ? "Редактирование" : "Добавить водителя") +
    '</h2><form class="stack" id="driver-form">' + input("Имя и фамилия", "name", selected.name || suggested, 'required maxlength="160"') +
    '<label>Заметка<textarea name="note" maxlength="4000">' + e(selected.note) + '</textarea></label>' +
    '<div class="actions"><button class="button primary">Сохранить</button>' +
    (selected.id ? '<a class="button" href="#/drivers">Добавить другого</a>' : "") + "</div></form></section></div>";
  const form = document.querySelector("#driver-form");
  form.onsubmit = event => {
    event.preventDefault();
    run(form.querySelector("button"), async () => {
      await post("drivers", {...Object.fromEntries(new FormData(form)), id: selected.id});
      inform("Водитель сохранён.");
      if (location.hash === "#/drivers") await render(); else location.hash = "/drivers";
    });
  };
}

function importSummary(result) {
  if (result.format) return result.format + " · сообщений " + result.seen_messages +
    " (новых " + result.messages + ") · PDF " + result.pdfs + " · фото " + result.photos +
    " · другие файлы " + result.other + " · новых вложений " + result.attachments +
    " · на проверку " + result.review + " · отсутствуют " + result.missing +
    " · повреждены " + result.damaged + " · превышают лимит " + result.oversized;
  return "Новых сообщений: " + result.messages + " · вложений: " + result.attachments +
    " · на проверку: " + result.review + " · привязано автоматически: " + result.linked +
    " · отсутствующих или слишком больших вложений: " + result.missing;
}

function importIssues(items) {
  const reasons = {missing: "Отсутствует", damaged: "Повреждён", oversized: "Превышает 64 МиБ"};
  return items?.length ? '<details><summary>Проблемы с вложениями (' + items.length + ')</summary>' +
    '<ul class="evidence">' + items.map(item => '<li>№' + item.message_id + ' · ' + e(item.filename) +
      ' · ' + e(reasons[item.reason]) + '</li>').join("") + '</ul></details>' : "";
}

async function importPage(version) {
  const imports = await api("imports");
  if (version !== navigation) return;
  main.innerHTML = heading("Импорт ZIP", "Выберите архив одной группы Telegram Desktop с result.json или messages.html и вложениями.") +
    '<div class="stack"><section class="panel"><form id="upload" class="stack"><label>Архив Telegram' +
    '<input name="zip" type="file" accept=".zip,application/zip" required></label>' +
    '<div class="actions"><button class="button primary">Загрузить и обработать</button>' +
    '<a href="#/ai">Подготовить анализ</a> <a href="#/review">Открыть очередь проверки</a></div><p class="muted" id="upload-result" role="status"></p>' +
    '</form></section><section class="panel"><h2>Последние импорты</h2>' +
    (imports.length ? imports.map(item => '<div class="item"><small>' + e(time(item.timestamp)) + '</small>' +
     '<p><strong>' + e(item.filename) + '</strong></p><p class="muted">' + e(importSummary(item.summary)) +
     '</p>' + importIssues(item.summary.issues) + '</div>').join("") :
     '<p class="muted">Архивы ещё не загружались.</p>') + "</section></div>";
  const form = document.querySelector("#upload");
  const status = document.querySelector("#upload-result");
  form.onsubmit = event => {
    event.preventDefault();
    const file = form.elements.zip.files[0];
    if (!file) return;
    run(form.querySelector("button"), async () => {
      status.textContent = "Архив загружается и обрабатывается…";
      try {
        const result = await api("import", {method: "POST", body: file, headers: {
          "X-Mandat": "1", "X-Zip-Name": encodeURIComponent(file.name)
        }});
        inform(importSummary(result));
        if (version === navigation) await render();
      } catch (error) {
        status.textContent = error.message;
        throw error;
      }
    });
  };
}

const analysisStates = {
  new: "Ждёт анализа", waiting: "Пакет подготовлен", stale: "Новая переписка",
  done: "Есть результат", error: "Ошибка подготовки",
};

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function aiPage(query, version) {
  const data = await api("ai");
  if (version !== navigation) return;
  const params = new URLSearchParams(query);
  const state = params.get("state") || "need";
  const search = (params.get("q") || "").trim().toLowerCase();
  const pageSize = 50;
  const listing = data.documents.filter(doc => (!search ||
    (doc.filename + " " + doc.message_id + " " + doc.document_id).toLowerCase().includes(search)) &&
    (state === "all" || (state === "need" && ["new", "stale", "error"].includes(doc.state)) || state === doc.state));
  const pages = Math.max(1, Math.ceil(listing.length / pageSize));
  const page = Math.max(1, Math.min(pages, Number(params.get("page")) || 1));
  const shown = listing.slice((page - 1) * pageSize, page * pageSize);
  const stateOptions = {need: "Новые, обновлённые и с ошибкой", all: "Все документы", ...analysisStates};
  const pageLink = (n, label) => {
    const target = new URLSearchParams(params);
    target.set("page", n);
    return '<a class="button" href="#/ai?' + e(target.toString()) + '">' + e(label) + '</a>';
  };
  const count = value => data.documents.filter(doc => doc.state === value).length;
  main.innerHTML = heading("Анализ документов", "", '<a class="button" href="#/review?ai=1">Проверить результаты ИИ</a>') +
    '<div class="stats"><div class="stat"><strong>' + count("new") + '</strong><span>Ждут первого анализа</span></div>' +
    '<div class="stat"><strong>' + count("waiting") + '</strong><span>Ожидают JSON из ChatGPT</span></div>' +
    '<div class="stat"><strong>' + count("stale") + '</strong><span>Нужен повторный анализ</span></div></div>' +
    '<div class="stack"><section class="panel"><h2>Импорт результата</h2>' +
    '<form id="result-form" class="actions"><label>Файл JSON из ChatGPT<input name="json" type="file" accept=".json,application/json" required>' +
    '</label><button class="button primary">Проверить и загрузить JSON</button></form></section>' +
    '<section class="panel"><h2>Подготовка ZIP для ChatGPT</h2>' +
    '<p class="muted">Выберите до 10 документов. Пакет содержит читаемые страницы, манифест, схему, инструкцию и связанную переписку. ' +
    'Сохраните пакет локально и загрузите его в ChatGPT вручную.</p>' +
    '<form id="ai-filter" class="filters review-filters"><label>Имя файла или № сообщения<input name="q" type="search" value="' +
    e(search) + '"></label>' + select("Состояние", "state", stateOptions, state) + '<button class="button">Найти</button></form>' +
    '<div class="actions"><button class="button" id="first-ten"' + (shown.length ? "" : " disabled") +
    '>Выбрать до 10 с этой страницы</button><button class="button primary" id="make-pack" disabled>Скачать ZIP для ChatGPT</button>' +
    '<span id="selected-count" class="muted">Выбрано 0 / 10</span></div>' +
    '<p id="ai-progress" role="status" class="muted"></p>' +
    (shown.length ? '<div class="tablewrap"><table><thead><tr><th>Выбор</th><th>Документ</th><th>Сообщение</th><th>Анализ</th>' +
    '</tr></thead><tbody>' + shown.map(doc => {
      const label = doc.filename || "Документ №" + doc.document_id;
      return '<tr><td><input type="checkbox" class="analysis-select" aria-label="' + e("Выбрать " + label) +
        '" value="' + doc.document_id + '"></td><td><a href="#/review/' + doc.document_id + '">' + e(label) +
        '</a></td><td>№' + doc.message_id + '<span class="muted">' + e(time(doc.sent_at)) +
        '</span></td><td>' + pill(analysisStates[doc.state], doc.state === "error" ? "late" : "") +
        (doc.expected > 1 ? ' ' + doc.received + '/' + doc.expected : "") +
        (doc.error ? '<span class="muted">' + e(doc.error) + '</span>' : "") + '</td></tr>';
    }).join("") + '</tbody></table></div>' : '<p class="muted">Документы по этому фильтру отсутствуют.</p>') +
    '<div class="actions paging">' + (page > 1 ? pageLink(page - 1, "Назад") : "") +
    '<span class="muted">Найдено ' + listing.length + ' · Страница ' + page + ' / ' + pages + '</span>' +
    (page < pages ? pageLink(page + 1, "Далее") : "") + '</div></section>' +
    (data.issues.length ? '<section class="panel"><h2>Проблемы импорта</h2>' + importIssues(data.issues) + '</section>' : "") +
    '</div>';
  document.querySelector("#ai-filter").onsubmit = event => {
    event.preventDefault();
    const next = new URLSearchParams(new FormData(event.target));
    location.hash = "/ai?" + next;
  };
  const selections = [...document.querySelectorAll(".analysis-select")];
  const make = document.querySelector("#make-pack");
  const status = document.querySelector("#ai-progress");
  function update() {
    const n = selections.filter(box => box.checked).length;
    document.querySelector("#selected-count").textContent = "Выбрано " + n + " / 10";
    make.disabled = n === 0 || n > 10;
  }
  selections.forEach(box => box.onchange = update);
  document.querySelector("#first-ten").onclick = () => {
    selections.forEach((box,index) => { box.checked = index < 10; });
    update();
  };
  make.onclick = () => run(make, async () => {
    const ids = selections.filter(box => box.checked).map(box => Number(box.value));
    status.textContent = "Подготавливаю все страницы выбранных документов…";
    try {
      const result = await fetch("./api/ai/package", {method: "POST",
        headers: {"X-Mandat":"1", "Content-Type":"application/json"}, body: JSON.stringify({ids})});
      if (!result.ok) throw new Error((await result.json()).error);
      const summary = JSON.parse(result.headers.get("X-Mandat-Summary") || "{}");
      downloadBlob(await result.blob(), "mandat-chatgpt.zip");
      const message = "Пакетов: " + summary.packages + " · документов: " + summary.documents +
        " · страниц: " + summary.pages + " · ошибок: " + summary.errors;
      inform(message, summary.errors > 0);
      if (navigation === version) await render();
    } catch (error) {
      status.textContent = error.message;
      throw error;
    }
  });
  const form = document.querySelector("#result-form");
  form.onsubmit = event => {
    event.preventDefault();
    run(form.querySelector("button"), async () => {
      const file = form.elements.json.files[0];
      if (!file || file.size > 8 * 1024 * 1024) throw new Error("Выберите JSON размером до 8 МиБ.");
      let payload;
      try { payload = JSON.parse(await file.text()); }
      catch { throw new Error("Файл не является JSON. Сохраните ответ ChatGPT как JSON без блока Markdown."); }
      const summary = await post("ai/results", payload);
      inform("Новых частей: " + summary.results + " · повторов загрузки: " + summary.duplicates +
        " · предварительных мандатов: " + summary.drafts + " · вероятных повторов писем: " + summary.possible_repeats +
        " · посторонних: " + summary.unrelated);
      if (navigation === version) location.hash = "/review?ai=1";
    });
  };
}

async function render() {
  const version = ++navigation;
  const hash = location.hash.slice(1) || "/";
  const [path, query = ""] = hash.split("?", 2);
  const route = path.match(/^\/(case|review|drivers)\/([0-9]{1,12})$/);
  const section = path.startsWith("/review") ? "review" :
    path.startsWith("/drivers") ? "drivers" : path === "/import" ? "import" : path === "/ai" ? "ai" : "cases";
  document.querySelectorAll("[data-nav]").forEach(link => {
    if (link.dataset.nav === section) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  main.innerHTML = '<p class="muted" role="status">Загрузка…</p>';
  try {
    if (path === "/") await overview(query, version);
    else if (path === "/new") await casePage(null, version);
    else if (path === "/import") await importPage(version);
    else if (path === "/review") await reviewList(query, version);
    else if (path === "/drivers") await driverPage(null, version, new URLSearchParams(query).get("name") || "");
    else if (path === "/ai") await aiPage(query, version);
    else if (route) {
      const id = Number(route[2]);
      if (route[1] === "case") await casePage(id, version);
      if (route[1] === "drivers") await driverPage(id, version);
      if (route[1] === "review") await reviewPage(id, version);
    } else if (version === navigation) main.innerHTML = empty("Страница не найдена.", '<a href="#/">К списку мандатов</a>');
    if (version === navigation) main.focus({preventScroll: true});
  } catch (error) {
    if (version === navigation) main.innerHTML = empty(error.message, '<a href="#/">К списку мандатов</a>');
  }
}

window.addEventListener("hashchange", () => { window.scrollTo(0, 0); render(); });
render();

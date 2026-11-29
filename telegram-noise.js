'use strict';

// Only unambiguous conversational messages are ignored; attachments always pass.
function isObviousTelegramNoise(text, hasAttachment) {
  if (hasAttachment) return false;
  const normalized = String(text || '').normalize('NFKC').toLocaleLowerCase('ru-RU')
    .trim().replace(/[.!?,…\s]+$/u, '').trim();
  return /^(?:тест|test|тестовое сообщение|проверка связи|ку-ку|куку|привет|здравствуйте|добрый день|доброе утро|добрый вечер|спасибо|благодарю|ок|окей|okay|ok)$/u.test(normalized);
}

function shouldKeepTelegramMessage(kind, text, hasAttachment) {
  if (hasAttachment) return true;
  if (isObviousTelegramNoise(text, false)) return false;
  const value = String(text || '').normalize('NFKC').toLowerCase();
  const money = /\d\s*(?:€|\$|eur\b|pln\b|zl\b|евро|злот)/u.test(value)
    || /(?:€|\$)\s*\d/u.test(value);
  const account = /\b[a-z]{2}\d{2}(?:[ -]?[a-z\d]){11,30}\b|(?:\d[ -]?){20,34}/u.test(value);
  const hours = /\d\s*(?:ч(?:ас[а-я]*)?(?![а-я])|std\b|stunden\b|godz\b|hours?\b)/u.test(value);
  const calculation = /\d\s*[×*xх]\s*\d/u.test(value);
  const payroll = /(?:ставк|аванс|на оплату|к оплате|зарплат|выплат|оплачен|перевод|iban|реквизит)/u.test(value);
  if (kind === 'approval') return false;
  if (kind === 'timesheet') return hours || calculation || /(?:табел|stundenzettel|anwesenheitsliste)/u.test(value) && /\d/u.test(value);
  if (kind === 'mandate') return /(?:мандат|штраф|bußgeld|bussgeld|mandat)/u.test(value) && /\d/u.test(value);
  return money || account || hours || calculation || payroll && /\d/u.test(value);
}

module.exports = { isObviousTelegramNoise, shouldKeepTelegramMessage };

'use strict';

const MONTHS = 'ЯНВАРЬ ФЕВРАЛЬ МАРТ АПРЕЛЬ МАЙ ИЮНЬ ИЮЛЬ АВГУСТ СЕНТЯБРЬ ОКТЯБРЬ НОЯБРЬ ДЕКАБРЬ'.split(' ');
const normalize = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toUpperCase();
const accountKey = value => normalize(value).replace(/\s/g, '');
const nameKey = value => normalize(value).split(' ').sort().join(' ');
const amount = value => Number(String(value).replace(',', '.'));
const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.000001;
const monthKey = index => `${Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, '0')}`;

function paymentMonths(text, sentAt) {
  const [period, yearText, ...extra] = normalize(text).replace(/\s*[-–—]\s*/g, '-').split(' ');
  if (extra.length || (yearText && !/^20\d{2}$/.test(yearText))) return null;
  const parts = period.split('-');
  if (parts.length > 2) return null;
  const start = MONTHS.indexOf(parts[0]), end = MONTHS.indexOf(parts.at(-1));
  if (start < 0 || end < 0) return null;
  const sent = sentAt && new Date(sentAt);
  const knownDate = sent && Number.isFinite(sent.getTime());
  if (!yearText && !knownDate) return null;
  const sentMonth = knownDate ? sent.getUTCFullYear() * 12 + sent.getUTCMonth() : null;
  let endMonth = (yearText ? Number(yearText) : sent.getUTCFullYear()) * 12 + end;
  if (!yearText && endMonth > sentMonth) endMonth -= 12;
  if (knownDate && (endMonth > sentMonth || (!yearText && sentMonth - endMonth > 5))) return null;
  const length = (end - start + 12) % 12 + 1;
  return Array.from({ length }, (_, index) => monthKey(endMonth - length + 1 + index));
}

function planRussoSettlement(state, message) {
  const review = reason => ({ status: 'needs_review', reason });
  const lines = String(message?.source?.caption || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 6 && lines.length !== 7) return review('Сообщение не в формате печатного расчёта.');
  const [projectLine, monthLine, entity, formula] = lines;
  const [recipient, account] = lines.slice(-2);
  const employee = lines.length === 7 ? lines[4] : null;
  const months = paymentMonths(monthLine, message.source.sentAt);
  if (!months) return review('Месяц или год выплаты не определён однозначно.');
  const number = '[0-9]+(?:[.,][0-9]{1,2})?';
  const match = formula.match(new RegExp(`^(\\(${number}(?:\\s*\\+\\s*${number})+\\)|${number})\\s*[*×]\\s*(${number})\\s*=\\s*(${number})\\s*(?:euro|EUR|€)$`, 'i'));
  if (!match) return review('Не удалось сверить формулу часов, ставки и суммы.');
  const declaredHours = match[1].replace(/[()]/g, '').split('+').map(value => amount(value.trim()));
  const projects = projectLine.split('/').map(normalize);
  if (projects.length !== declaredHours.length || new Set(projects).size !== projects.length || declaredHours.some(hours => hours <= 0)) return review('Число объектов и слагаемых часов не совпадает.');
  const projectIds = projects.map(name => (state.projects || []).filter(project => normalize(project.name) === name));
  if (projectIds.some(matches => matches.length !== 1)) return review('Не удалось однозначно сопоставить все объекты.');
  const bank = accountKey(account);
  if (!/^(?:[A-Z]{2})?[0-9A-Z]{12,40}$/.test(bank)) return review('Нет номера счёта для сверки получателя.');
  const candidates = (state.people || []).filter(person => accountKey(person.bankAccount) === bank &&
    (!employee || nameKey(person.name) === nameKey(employee)) &&
    nameKey(person.accountOwnerType === 'other' ? person.accountOwnerName : person.accountOwnerName || person.name) === nameKey(recipient));
  if (candidates.length !== 1) return review('ФИО получателя и счёт не определяют одного сотрудника.');
  const person = candidates[0];
  if (!near(amount(match[2]), amount(person.rate)) || amount(person.rate) <= 0 || !['EUR', '€'].includes(normalize(person.currency)) ||
      normalize(person.legalEntity || 'V&V') !== normalize(entity)) return review('Ставка, валюта или юрлицо не совпадает с программой.');
  const idToIndex = new Map(projectIds.map(([project], index) => [project.id, index]));
  const sums = projects.map(() => 0);
  const targets = new Map();
  function add(month, projectId, hours) {
    const index = idToIndex.get(projectId);
    if (index === undefined || !months.includes(month) || !Number.isFinite(hours) || hours <= 0) return;
    sums[index] += hours;
    targets.set(month + '|' + projectId, { month, projectId, personId: person.id });
  }
  for (const sheet of state.timesheets || []) {
    const month = String(sheet.month || sheet.weekStart || '').slice(0, 7);
    for (const row of sheet.entries || []) {
      if (row.personId === person.id) add(month, sheet.projectId, (row.hours || []).reduce((sum, hours) => sum + Number(hours || 0), 0));
    }
  }
  for (const row of state.monthlyHours || []) {
    if (row.personId === person.id) add(row.month, row.projectId, Number(row.hours));
  }
  if (!months.every(month => [...targets.values()].some(target => target.month === month)) ||
      !sums.every((hours, index) => near(hours, declaredHours[index]))) return review('Часы по объектам и указанным месяцам не совпадают.');
  const exact = sums.reduce((total, hours) => total + hours, 0) * amount(person.rate);
  if (!near(amount(match[3]), exact) && !(projects.length > 1 && near(amount(match[3]), Math.round(exact)))) return review('Сумма выплаты не совпадает с часами и ставкой.');
  if ((state.advances || []).some(row => row.personId === person.id && months.includes(row.deductionMonth)) ||
      (state.expenses || []).some(row => row.personId === person.id && row.paymentSource === 'employee' &&
        row.status !== 'reimbursed' && months.includes(row.reimbursementMonth))) return review('В периоде есть авансы или компенсации.');
  const rows = [...targets.values()];
  const existing = new Set((state.settlements || []).filter(row => row.personId === person.id).map(row => row.month + '|' + row.projectId));
  const paid = rows.filter(row => existing.has(row.month + '|' + row.projectId)).length;
  if (paid === rows.length) return { status: 'duplicate', reason: 'Все выплаты по расчёту уже отмечены.' };
  if (paid) return review('Часть выплат уже отмечена. Сверьте остаток вручную.');
  return { status: 'applied', reason: 'Выплата отмечена после сверки расчёта.', rows };
}

module.exports = { paymentMonths, planRussoSettlement };

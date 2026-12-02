const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');

const digest = key => createHash('sha256').update(key).digest('hex');
const cookieName = 'tabel_viewer';
const validKey = key => typeof key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(key);

function createViewerAccess(directory, secure) {
  const file = path.join(directory, 'viewer-access.json');
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
  }
  function save(records) {
    fs.mkdirSync(directory, { recursive: true });
    const temporary = file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  function issue(personId, projectIds) {
    const key = randomBytes(32).toString('base64url');
    const record = { id: randomUUID(), personId, projectIds, hash: digest(key) };
    save([...read().filter(item => item.personId !== personId), record]);
    return key;
  }
  function authenticate(key) {
    if (!validKey(key)) return null;
    const hash = digest(key);
    return read().find(record => record.hash === hash) || null;
  }
  return {
    issue, authenticate,
    session(req) {
      const key = (req.headers.cookie || '').split(';').map(value => value.trim())
        .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
      return authenticate(key);
    },
    cookie(key = '') {
      return `${cookieName}=${key}; HttpOnly; SameSite=Strict; Path=/api/viewer; Max-Age=${key ? 604800 : 0}${secure ? '; Secure' : ''}`;
    },
    list: () => read().map(({ id, personId, projectIds }) => ({ id, personId, projectIds })),
    update(personId, projectIds) {
      const records = read();
      const record = records.find(item => item.personId === personId);
      if (!record) return false;
      record.projectIds = projectIds;
      save(records);
      return true;
    },
    revoke: id => save(read().filter(record => record.id !== id)),
  };
}

function viewerTimesheets(state, access) {
  const person = (state?.people || []).find(item => item.id === access.personId);
  if (!person) return null;
  const projects = new Map((state.projects || []).filter(item => access.projectIds.includes(item.id))
    .map(item => [item.id, item.name]));
  const sheets = (state.timesheets || []).flatMap(sheet => {
    const month = String(sheet.month || sheet.weekStart || '').slice(0, 7);
    if (!projects.has(sheet.projectId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
    const row = (sheet.entries || []).find(entry => entry.personId === person.id);
    if (!row) return [];
    const days = new Date(Number(month.slice(0, 4)), Number(month.slice(5)), 0).getDate();
    return [{ project: projects.get(sheet.projectId), month, hours: Array.from({ length: days }, (_, day) => {
      const hours = Number(row.hours?.[day]);
      return Number.isFinite(hours) && hours > 0 && hours <= 24 ? hours : 0;
    }) }];
  });
  sheets.sort((a, b) => b.month.localeCompare(a.month) || String(a.project).localeCompare(String(b.project)));
  return { name: person.name, sheets };
}

module.exports = { createViewerAccess, viewerTimesheets };

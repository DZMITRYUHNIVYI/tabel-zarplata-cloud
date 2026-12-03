const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID, createHash, createPublicKey, verify } = require('node:crypto');

const issuer = 'https://oauth.telegram.org';
const token = () => randomBytes(32).toString('base64url');
const hash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding);
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const cookieValue = (req, name) => (req.headers.cookie || '').split(';').map(value => value.trim())
  .find(value => value.startsWith(name + '='))?.slice(name.length + 1);
const publicGrant = ({ id, name, projectIds, mandates, subject }) => ({ id, name, projectIds, mandates, linked: Boolean(subject) });

function verifyTelegramToken(jwt, keys, clientId, now = Date.now()) {
  if (typeof jwt !== 'string' || jwt.length > 16000) throw Error('Invalid token');
  const [header, payload, signature, ...rest] = jwt.split('.');
  if (!header || !payload || !signature || rest.length) throw Error('Invalid token');
  const decode = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const meta = decode(header);
  const key = keys.find(item => item.kid === meta.kid && item.kty === 'RSA' && (!item.use || item.use === 'sig'));
  if (meta.alg !== 'RS256' || typeof meta.kid !== 'string' || !key ||
      !verify('RSA-SHA256', Buffer.from(header + '.' + payload), createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'))) throw Error('Invalid signature');
  const claims = decode(payload);
  const time = Math.floor(now / 1000);
  if (claims.iss !== issuer || claims.aud !== clientId || (claims.azp && claims.azp !== clientId) ||
      !Number.isInteger(claims.exp) || claims.exp <= time || !Number.isInteger(claims.iat) || claims.iat > time + 60 ||
      (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > time)) ||
      typeof claims.sub !== 'string' || !/^[0-9]{1,40}$/.test(claims.sub)) throw Error('Invalid claims');
  return claims.sub;
}

function createStaffAccess({ directory, baseUrl, clientId, clientSecret, secure }) {
  const file = path.join(directory, 'staff-access.json');
  const enabled = /^https:\/\//.test(baseUrl) && /^\d+$/.test(clientId || '') && Boolean(clientSecret);
  const callback = baseUrl + '/staff/auth/callback';
  const flows = new Map(), sessions = new Map();
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  function save(records) {
    fs.mkdirSync(directory, { recursive: true });
    const temporary = file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  function cookie(name, value, lifetime, sameSite) {
    return `${name}=${value}; HttpOnly; SameSite=${sameSite}; Path=/staff; Max-Age=${lifetime}${secure ? '; Secure' : ''}`;
  }
  function prune(map, max) {
    for (const [id, entry] of map) if (entry.expires <= Date.now()) map.delete(id);
    if (map.size >= max) map.delete(map.keys().next().value);
  }
  function change(input, allowedIds) {
    const records = read();
    const record = records.find(item => item.id === input.id);
    if (input.action === 'revoke' && record) {
      save(records.filter(item => item !== record));
      for (const [id, session] of sessions) if (session.id === record.id) sessions.delete(id);
      return {};
    }
    if (input.action === 'invite' && record && !record.subject && enabled) {
      const code = token();
      record.invite = hash(code);
      record.inviteExpires = Date.now() + 86400000;
      save(records);
      return { invitation: baseUrl + '/staff#invite=' + code };
    }
    if (!['create', 'update'].includes(input.action) || (input.action === 'update' && !record)) return null;
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const projectIds = Array.isArray(input.projectIds) ? [...new Set(input.projectIds)] : [];
    if (!name || name.length > 120 || typeof input.mandates !== 'boolean' || (!projectIds.length && !input.mandates) ||
        !projectIds.every(id => allowedIds.has(id))) return null;
    const target = record || { id: randomUUID() };
    Object.assign(target, { name, projectIds, mandates: input.mandates });
    if (!record) records.push(target);
    save(records);
    return { grant: publicGrant(target) };
  }
  function start(invite) {
    if (!enabled) return null;
    const hasInvite = invite != null && invite !== '';
    if (hasInvite && (!validToken(invite) || !read().some(item => item.invite === hash(invite) && item.inviteExpires > Date.now()))) return null;
    const state = token(), verifier = token(), browser = token();
    prune(flows, 500);
    flows.set(state, { verifier, browser, invite: hasInvite ? hash(invite) : null, expires: Date.now() + 600000 });
    const url = new URL(issuer + '/auth');
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code', scope: 'openid',
      state, code_challenge_method: 'S256', code_challenge: hash(verifier, 'base64url') }).toString();
    return { url: url.href, cookie: cookie('staff_flow', browser, 600, 'Lax') };
  }
  async function finish(req, params) {
    const state = params.get('state'), code = params.get('code');
    const flow = flows.get(state);
    if (!enabled || !flow || flow.expires <= Date.now() || flow.browser !== cookieValue(req, 'staff_flow') || !code || code.length > 4096) return null;
    flows.delete(state);
    const response = await fetch(issuer + '/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: callback, code_verifier: flow.verifier }),
    });
    if (!response.ok) return null;
    const { id_token } = await response.json();
    const jwks = await fetch(issuer + '/.well-known/jwks.json', { redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!jwks.ok) return null;
    const subject = verifyTelegramToken(id_token, (await jwks.json()).keys, clientId);
    const records = read();
    let record = records.find(item => item.subject === subject);
    if (flow.invite) {
      const invited = records.find(item => item.invite === flow.invite && !item.subject && item.inviteExpires > Date.now());
      if (record || !invited) return null;
      invited.subject = subject;
      delete invited.invite;
      delete invited.inviteExpires;
      save(records);
      record = invited;
    }
    if (!record) return null;
    const sessionId = token();
    prune(sessions, 2000);
    sessions.set(hash(sessionId), { id: record.id, expires: Date.now() + 8 * 3600000 });
    return [cookie('staff_session', sessionId, 8 * 3600, 'Strict'), cookie('staff_flow', '', 0, 'Lax')];
  }
  return { enabled, change, start, finish, list: () => read().map(publicGrant),
    session(req) {
      const id = cookieValue(req, 'staff_session');
      const active = validToken(id) && sessions.get(hash(id));
      return active && active.expires > Date.now() ? read().find(item => item.id === active.id && item.subject) : null;
    },
    logout(req) {
      const id = cookieValue(req, 'staff_session');
      if (validToken(id)) sessions.delete(hash(id));
      return cookie('staff_session', '', 0, 'Strict');
    }
  };
}

function staffData(state, grant) {
  const people = new Map((state?.people || []).map(person => [person.id, person.name]));
  const projects = new Map((state?.projects || []).filter(project => grant.projectIds.includes(project.id)).map(project => [project.id, project.name]));
  const sheets = (state?.timesheets || []).flatMap(sheet => {
    const month = String(sheet.month || sheet.weekStart || '').slice(0, 7);
    if (!projects.has(sheet.projectId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
    const days = new Date(Number(month.slice(0, 4)), Number(month.slice(5)), 0).getDate();
    return [{ month, projectId: sheet.projectId, project: projects.get(sheet.projectId), rows: (sheet.entries || []).filter(row => people.has(row.personId))
      .map(row => ({ personId: row.personId, name: people.get(row.personId), hours: Array.from({ length: days }, (_, day) => {
        const hours = Number(row.hours?.[day]);
        return Number.isFinite(hours) && hours > 0 && hours <= 24 ? hours : 0;
      }) })) }];
  });
  sheets.sort((a, b) => b.month.localeCompare(a.month) || String(a.project).localeCompare(String(b.project)));
  const mandates = grant.mandates ? (state?.mandates || []).map(({ number, plate, city, violation, deadline, amount, currency, processing, payment, personName }) =>
    ({ number, plate, city, violation, deadline, amount, currency, processing, payment, personName })) : undefined;
  return { name: grant.name, sheets, mandates };
}

module.exports = { createStaffAccess, staffData, verifyTelegramToken };

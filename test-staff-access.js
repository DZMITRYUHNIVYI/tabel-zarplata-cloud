const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStaffAccess, staffData, verifyTelegramToken } = require('./staff-access');

test('Telegram invitation binds once, live permissions update and revocation ends the session', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-staff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig' };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://oauth.telegram.org', aud: '123', sub: '123456789', iat: now, exp: now + 60 };
  function jwt(input) {
    const data = encode({ kid: 'fixture', alg: 'RS256' }) + '.' + encode(input);
    return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
  }
  assert.throws(() => verifyTelegramToken(jwt({ ...claims, aud: 'other' }), [key], '123'));
  assert.throws(() => verifyTelegramToken(jwt({ ...claims, exp: now - 1 }), [key], '123'));
  assert.throws(() => verifyTelegramToken(jwt(claims) + 'x', [key], '123'));
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/token')) return Response.json({ id_token: jwt(claims) });
    if (url.endsWith('/jwks.json')) return Response.json({ keys: [key] });
    throw Error('Unexpected request');
  });
  const access = createStaffAccess({ directory: dir, baseUrl: 'https://example.test', clientId: '123', clientSecret: 'test-secret', secure: true });
  const allowed = new Set(['p1', 'p2']);
  const complete = (flow, cookie = flow.cookie) => access.finish({ headers: { cookie: cookie.split(';')[0] } },
    new URLSearchParams({ state: new URL(flow.url).searchParams.get('state'), code: 'test-code' }));
  assert.equal(await complete(access.start()), null);
  assert.equal(access.change({ action: 'create', name: 'Test Admin', projectIds: ['unknown'], mandates: true }, allowed), null);
  const { grant } = access.change({ action: 'create', name: 'Test Admin', projectIds: ['p1'], mandates: false }, allowed);
  const invite = new URL(access.change({ action: 'invite', id: grant.id }, allowed).invitation).hash.slice(8);
  const flow = access.start(invite);
  assert.equal(await complete(flow, 'staff_flow=invalid'), null);
  const [cookie] = await complete(flow);
  const request = { headers: { cookie: cookie.split(';')[0] } };
  assert.equal(access.start(invite), null);
  assert.equal(access.session(request).mandates, false);
  assert.equal(access.list()[0].linked, true);
  access.change({ action: 'update', id: grant.id, name: grant.name, projectIds: ['p2'], mandates: true }, allowed);
  assert.equal(access.session(request).mandates, true);
  assert.deepEqual(access.session(request).projectIds, ['p2']);
  assert.ok(await complete(access.start()));
  access.change({ action: 'revoke', id: grant.id }, allowed);
  assert.equal(access.session(request), null);
  assert.equal(await complete(access.start()), null);
});

test('staff receives all workers on allowed projects, without payroll or originals', () => {
  const data = {
    people: [{ id: 'a', name: 'Alice', rate: 10, bankAccount: 'private' }, { id: 'b', name: 'Bob' }],
    projects: [{ id: 'p1', name: 'Allowed' }, { id: 'p2', name: 'Private' }],
    timesheets: [
      { projectId: 'p1', month: '2026-11', entries: [{ personId: 'a', hours: [8] }, { personId: 'b', hours: [9] }] },
      { projectId: 'p2', month: '2026-11', entries: [{ personId: 'a', hours: [10] }] }
    ],
    mandates: [{ number: '123', sourceIncomingId: 'private' }], advances: [{ amount: 999 }],
  };
  const grant = { name: 'Test Admin', projectIds: ['p1'], mandates: false };
  const output = staffData(data, grant);
  assert.deepEqual(output.sheets.map(sheet => sheet.project), ['Allowed']);
  assert.deepEqual(output.sheets[0].rows.map(row => row.name), ['Alice', 'Bob']);
  assert.equal(output.mandates, undefined);
  assert.equal(staffData(data, { ...grant, mandates: true }).mandates[0].number, '123');
  assert.ok(!JSON.stringify(staffData(data, { ...grant, mandates: true })).includes('private'));
});

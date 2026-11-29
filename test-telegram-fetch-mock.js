'use strict';
const realFetch = global.fetch;
global.fetch = async (url, options) => {
  const target = String(url);
  if (target.includes('/getFile?')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/test.pdf' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (target.startsWith('https://api.telegram.org/file/')) return new Response(Buffer.from('%PDF-test-original'), { status: 200, headers: { 'Content-Type': 'application/pdf' } });
  if (target === 'https://api.openai.com/v1/responses') {
    if (Number(process.env.TEST_OPENAI_FAIL) >= 400) return new Response(JSON.stringify({ error: { message: 'test failure' } }), { status: Number(process.env.TEST_OPENAI_FAIL), headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ output_text: JSON.stringify({ documentType: 'mandate', number: 'TEST-1', plate: 'TEST', city: 'Test', violation: '2026-11-01', deadline: '2026-12-01', amount: 50, currency: 'EUR', summary: 'Test draft' }) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(url, options);
};

'use strict';
const realFetch = global.fetch;
global.fetch = async (url, options) => {
  const target = String(url);
  if (target.includes('/getFile?')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/test.pdf' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (target.startsWith('https://api.telegram.org/file/')) return new Response(Buffer.from('%PDF-test-original'), { status: 200, headers: { 'Content-Type': 'application/pdf' } });
  return realFetch(url, options);
};

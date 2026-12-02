const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const cwd = path.join(__dirname, 'mandat-manager');
const python = () => process.env.MANDAT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const pythonEnv = () => {
  const dependencies = path.join(cwd, '.runtime');
  return fs.existsSync(dependencies)
    ? { ...process.env, PYTHONPATH: [dependencies, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) }
    : process.env;
};
const execute = promisify(execFile);

function createMandatBridge(directory) {
  let starting;
  let restoring = false;
  const exists = () => fs.existsSync(directory);
  function start() {
    if (starting) return starting;
    if (!fs.existsSync(path.join(directory, 'mandat.sqlite3'))) {
      return Promise.reject(new Error('Mandat Manager database has not been restored'));
    }
    starting = new Promise((resolve, reject) => {
      const child = spawn(python(),
        ['-B', '-X', 'utf8', path.join(cwd, 'app.py'), '--no-browser', '--port', '0', '--data', directory],
        { cwd, env: pythonEnv(), stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
      const lines = createInterface({ input: child.stdout });
      const timeout = setTimeout(() => { child.kill(); reject(new Error('Mandat Manager startup timed out')); }, 15000);
      lines.on('line', line => {
        const address = line.match(/^Mandat Manager: http:\/\/127\.0\.0\.1:(\d+)$/);
        if (address) { clearTimeout(timeout); resolve(Number(address[1])); }
      });
      const cleanup = () => child.kill();
      process.once('exit', cleanup);
      function stopped() {
        clearTimeout(timeout);
        process.removeListener('exit', cleanup);
        starting = null;
        reject(new Error('Mandat Manager could not start'));
      }
      child.once('error', stopped);
      child.once('exit', stopped);
    });
    return starting;
  }
  async function restore(req) {
    if (restoring || exists()) return { status: 409, message: 'База уже восстановлена или перенос выполняется.' };
    const bytes = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/zip' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 1024 ** 3) {
      return { status: 400, message: 'Выберите архив переноса ZIP размером до 1 ГБ.' };
    }
    restoring = true;
    let staging;
    try {
      const parent = path.dirname(directory);
      await fs.promises.mkdir(parent, { recursive: true });
      const disk = await fs.promises.statfs(parent);
      if (disk.bavail * disk.bsize < 2 * bytes + 512 * 1024 ** 2) {
        return { status: 507, message: 'Недостаточно места для архива, восстановления и резерва диска.' };
      }
      await execute(python(), ['-B', '-c', 'import PIL, pypdfium2'], { cwd, env: pythonEnv(), timeout: 15000 });
      staging = await fs.promises.mkdtemp(path.join(parent, '.mandat-restore-'));
      const archive = path.join(staging, 'transfer.zip');
      await pipeline(req, fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
      if ((await fs.promises.stat(archive)).size !== bytes) throw new Error('Incomplete upload');
      await execute(python(), ['-B', '-X', 'utf8', path.join(cwd, 'migrate.py'), 'restore', archive, directory],
        { cwd, env: pythonEnv(), timeout: 240000 });
      return { status: 201, message: 'База восстановлена.' };
    } catch (error) {
      console.error('Mandat Manager restore failed:', error.code || error.name);
      return { status: 422, message: 'Перенос не завершён. Проверьте архив и настройки среды Mandat Manager.' };
    } finally {
      restoring = false;
      if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  async function proxy(req, res, url) {
    const target = url.pathname.slice('/mandat-manager'.length) + url.search;
    const headers = {};
    for (const name of ['content-type', 'content-length', 'x-mandat']) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    const port = await start();
    const authority = `127.0.0.1:${port}`;
    headers.host = authority;
    if (req.method === 'POST') headers.origin = 'http://' + authority;
    const upstream = http.request({ hostname: '127.0.0.1', port, path: target, method: req.method, headers }, response => {
      const result = {};
      for (const name of ['content-type', 'content-length', 'content-disposition', 'content-security-policy',
        'x-content-type-options', 'x-frame-options', 'referrer-policy']) {
        if (response.headers[name] !== undefined) result[name] = response.headers[name];
      }
      res.writeHead(response.statusCode, { ...result, 'Cache-Control': 'no-store' });
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else { res.writeHead(502, { 'Cache-Control': 'no-store' }); res.end('Mandat Manager unavailable'); }
    });
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  }
  return { proxy, restore, exists };
}

module.exports = { createMandatBridge };

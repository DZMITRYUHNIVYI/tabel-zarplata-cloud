const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.env.RENDER === 'true') {
  const result = spawnSync(process.env.MANDAT_PYTHON || 'python3', [
    '-m', 'pip', 'install', '--disable-pip-version-check', '--no-cache-dir',
    '--target', path.join(__dirname, '.runtime'), '-r', path.join(__dirname, 'requirements.txt'),
  ], { stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exitCode = result.status || 1;
}

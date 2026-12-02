# Табели и зарплаты — облачная версия

Эта папка подготовлена для приватного GitHub-репозитория и публикации через Render.

Постоянные данные хранятся на диске Render в `/var/data`. Начальная копия данных находится в `data/tabel-state.json`; при первой публикации она переносится на этот диск.

В Render добавляются секреты `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `OPENAI_API_KEY` и `PUBLIC_BASE_URL`. Их нельзя помещать в GitHub или отправлять в группы Telegram.

## Read-only employee access

- Sign in as owner on the web app, then open `/viewer-admin`. Select one
  employee and the projects they may see. Send the resulting key privately and
  share the common `/view` link.
- A new key for the same employee replaces the old key. Revoking a grant
  invalidates the key and any existing viewer cookies.
- Viewers only receive their own daily hours for permitted projects. There is
  no viewer write endpoint or access to rates, payments, backups or originals.
- Viewer grants are stored separately in `DATA_DIR/viewer-access.json` and
  are not included in the application backup. Treat the grant file as private.
- This feature requires configured, enforced owner authentication.

## Mandat Manager

The existing «Мандаты» tab opens the complete Mandat Manager UI. Native
timesheet mandate records remain in their original panel; Mandat Manager keeps
its own SQLite database, document store, import history and analysis records.
Every manager request uses the existing owner session. The Python process binds
to loopback only; viewer keys do not grant manager access.

The Docker image installs the Python dependencies. Render's native Node build
also installs them through npm when `RENDER=true`. For other deployments,
provide a Python environment with `mandat-manager/requirements.txt` installed
and optionally set `MANDAT_PYTHON` to its Python executable.

1. Make a private migration bundle:
   `python mandat-manager/migrate.py pack <source-data-directory> <bundle.zip>`.
2. Sign in as owner and open «Мандаты» → «Открыть Mandat Manager». On first use
   select the private migration archive and submit it. Do not put it in Git.
3. For an offline server migration, use
   `python mandat-manager/migrate.py restore <bundle.zip> <DATA_DIR>/mandat-manager`
   instead. Both paths verify integrity and refuse to replace an existing base.
4. Sign in as owner and open «Мандаты». Verify source counts and a few documents
   before stopping use of the original installation.

Back up this data separately using Mandat Manager's «Резервная копия» command.
The timesheet backup does not include the Mandat Manager database or originals.

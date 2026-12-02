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

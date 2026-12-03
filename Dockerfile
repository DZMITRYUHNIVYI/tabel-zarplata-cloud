FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv && rm -rf /var/lib/apt/lists/*
COPY mandat-manager/requirements.txt ./mandat-manager/requirements.txt
RUN python3 -m venv /opt/mandat-runtime && /opt/mandat-runtime/bin/pip install --no-cache-dir -r mandat-manager/requirements.txt
ENV MANDAT_PYTHON=/opt/mandat-runtime/bin/python
COPY mandat-manager ./mandat-manager
COPY mandat-bridge.js ./
COPY package.json package-lock.json ./
COPY mandat-manager/install-render.js ./mandat-manager/install-render.js
RUN npm ci --omit=dev
COPY timesheet-photo.js ./
COPY viewer-access.js viewer.html viewer-admin.html ./
COPY staff-access.js staff.html ./
COPY russo-settlement.js ./
COPY package.json tabel-server.js telegram-noise.js shared-timesheet.js russo-reactions.js owner-auth.js owner-login.html backup-bundle.js tabel-zarplata-app.html ./
COPY data ./data
ENV PORT=8765
ENV HOST=0.0.0.0
EXPOSE 8765
CMD ["node", "tabel-server.js"]

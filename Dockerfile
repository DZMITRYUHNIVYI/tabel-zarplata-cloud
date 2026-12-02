FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY timesheet-photo.js ./
COPY viewer-access.js viewer.html viewer-admin.html ./
COPY package.json tabel-server.js telegram-noise.js shared-timesheet.js russo-reactions.js owner-auth.js owner-login.html backup-bundle.js tabel-zarplata-app.html ./
COPY data ./data
ENV PORT=8765
ENV HOST=0.0.0.0
EXPOSE 8765
CMD ["node", "tabel-server.js"]

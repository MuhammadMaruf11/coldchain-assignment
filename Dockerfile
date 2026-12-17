# ---- frontend build (Vite + React + TS) ----
FROM node:20-alpine AS frontend-build
WORKDIR /fe
COPY frontend/package.json ./
RUN npm install --no-audit --no-fund
COPY frontend ./
RUN npm run build

# ---- backend build (Fastify + TS) — also the image used by the e2e `tests` service ----
FROM node:20-alpine AS backend-build
WORKDIR /be
COPY backend/package.json ./
RUN npm install --no-audit --no-fund
COPY backend ./
RUN npm run build

# ---- runtime: one small image serving API + built console on :8080 ----
FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY backend/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --from=backend-build /be/dist ./dist
COPY --from=frontend-build /fe/dist ./public
EXPOSE 8080
CMD ["node", "dist/index.js"]

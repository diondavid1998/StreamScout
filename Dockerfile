# The server, built from the repository root. Railway uses this when the
# service's Root Directory is the repository. backend/Dockerfile is the same
# image for a service whose Root Directory is backend/; keep the two in step.
#
# A Dockerfile rather than an automatic builder, so the Node version is the one
# written here: the server needs node:sqlite, which older versions lack.
FROM node:24-slim
WORKDIR /app/backend
ENV NODE_ENV=production
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY backend/ ./
WORKDIR /app
# node directly, not npm, so the stop signal reaches the server.
CMD ["node", "backend/index.js"]

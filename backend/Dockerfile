# The server, for a Railway service whose Root Directory is backend/. The
# Dockerfile at the repository root is the same image; keep the two in step.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . ./
CMD ["node", "index.js"]

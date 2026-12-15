FROM node:22.24.0-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/backend/package.json packages/backend/package.json
COPY packages/frontend/package.json packages/frontend/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/mcp/package.json packages/mcp/
RUN npm ci

COPY . .

EXPOSE 3001
EXPOSE 5173

ENV CHOKIDAR_USEPOLLING=true

CMD ["npm", "run", "dev"]

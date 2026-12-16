# One image for all six Node services. compose.yaml picks the service with its command.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY lib ./lib
COPY assets ./assets
COPY hr-server ./hr-server
COPY it-server ./it-server
COPY hr-agent ./hr-agent
COPY it-agent ./it-agent
COPY portal ./portal
COPY log-console ./log-console
USER node

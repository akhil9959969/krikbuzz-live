# Same image runs on Render, Cloud Run, or any container host.
# No build step: the app is plain Node, so the image is just Node plus the code.
FROM node:20-alpine

WORKDIR /app

# Dependencies first, so a code change does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# The host decides the port through PORT; the app reads it.
CMD ["node", "src/server.js"]

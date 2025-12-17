FROM node:20-alpine
WORKDIR /app

COPY server/package.json /app/server/package.json
RUN cd /app/server && npm ci --omit=dev

COPY server /app/server
COPY frontend /app/frontend

ENV NODE_ENV=production
ENV PORT=3000
ENV STATIC_DIR=/app/frontend

EXPOSE 3000
CMD ["node", "/app/server/index.js"]

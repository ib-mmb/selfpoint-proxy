# Plain Node image — no browser needed; the managed unblocker handles Cloudflare.
FROM node:20-slim

ENV NODE_ENV=production
ENV PORT=8080

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

EXPOSE 8080

CMD ["node", "server.js"]

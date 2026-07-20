# Official Playwright image ships Chromium + all system deps preinstalled.
# Pin to a version that matches the "playwright" dependency in package.json.
FROM mcr.microsoft.com/playwright:v1.47.0-jammy

ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

# Install deps first for better layer caching.
COPY package.json ./
# Browsers already exist in the base image, so skip the postinstall download.
RUN npm install --omit=dev --ignore-scripts

COPY server.js ./

EXPOSE 3000

# Run as the non-root user provided by the Playwright base image.
USER pwuser

CMD ["node", "server.js"]

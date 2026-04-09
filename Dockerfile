FROM node:22-alpine

WORKDIR /app

# Install dependencies first (layer cache)
COPY package*.json ./
RUN npm ci --omit=dev

# Copy app source
COPY . .

# Ensure app files are owned by non-root user and run in production mode
RUN chown -R node:node /app
ENV NODE_ENV=production
USER node

# Expose HTTP and HTTPS ports
EXPOSE 7599
EXPOSE 7580

CMD ["node", "mobius4.js"]

FROM node:22-alpine
WORKDIR /app
COPY server.js core.js package.json ./
COPY public ./public
RUN mkdir /data && chown node:node /data
ENV DATA_DIR=/data
VOLUME /data
USER node
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]

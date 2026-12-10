FROM node:22-bookworm-slim

ARG CODEX_CLI_VERSION=0.175.0
ARG CODEX_PROXY_COMMIT=da828dafa0bb98a932e022edb608e6b35f0a8d9b

RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

RUN npm install --global "@openai/codex@${CODEX_CLI_VERSION}"
COPY proxy-model-evidence.patch /tmp/proxy-model-evidence.patch

RUN git clone https://github.com/mehdic/codex-proxy.git /opt/codex-proxy \
    && cd /opt/codex-proxy \
    && git checkout "${CODEX_PROXY_COMMIT}" \
 && git apply --check /tmp/proxy-model-evidence.patch \
 && git apply /tmp/proxy-model-evidence.patch \
    && npm ci \
    && npm run build \
 && node --test dist/__tests__/ours-model.test.js \
    && npm prune --omit=dev \
    && rm -rf /root/.npm /opt/codex-proxy/.git

WORKDIR /app
COPY gateway.mjs /app/gateway.mjs
COPY auth-store.mjs /app/auth-store.mjs

ENV NODE_ENV=production \
    CODEX_HOME=/data/codex \
    CODEX_PROXY_HOST=127.0.0.1 \
    CODEX_PROXY_PORT=3466 \
    CODEX_PROXY_INIT_POOL=0 \
    CODEX_PROXY_RUNTIME=oneshot \
    CODEX_PROXY_DEBUG=0 \
    CODEX_PROXY_SANDBOX=read-only \
    CODEX_PROXY_APPROVAL_POLICY=never

EXPOSE 10000
CMD ["node", "/app/gateway.mjs"]

# Build context = src/web (azd remoteBuild)
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . ./
RUN npm run build

FROM nginxinc/nginx-unprivileged:alpine
# Runtime env: BACKEND_URL (pathless origin), PROXY_SHARED_SECRET (both required; startup fails without them),
# EASYAUTH_ENABLED (default false; "true" forwards X-MS-CLIENT-PRINCIPAL-NAME).
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --chmod=755 nginx/05-validate-env.envsh /docker-entrypoint.d/05-validate-env.envsh
# Defensive: strip CRLF in case the repo was checked out on Windows without .gitattributes applied.
USER root
RUN sed -i 's/\r$//' /docker-entrypoint.d/05-validate-env.envsh /etc/nginx/templates/default.conf.template && \
    chmod 755 /docker-entrypoint.d/05-validate-env.envsh && chmod 644 /etc/nginx/templates/default.conf.template
USER 101
COPY --from=build /app/dist /usr/share/nginx/html
ENV EASYAUTH_ENABLED=false
ENV NGINX_ENVSUBST_FILTER="^(BACKEND_URL|PROXY_SHARED_SECRET|EASYAUTH_ENABLED)$"
EXPOSE 8080

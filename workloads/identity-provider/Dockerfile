# syntax=docker/dockerfile:1
# The invitation service (src/invite-service.ts) as a container image. Built from this directory:
#
#   docker build workloads/identity-provider
#
# The workload has no runtime dependencies, and Node 24 runs its TypeScript directly, as `npm run cli`
# does, so the image is the sources and the realm definitions on a Node base. It carries no
# configuration of a deployment: Keycloak's address, the client secret, the caller secret and the
# journal's directory come from the environment (src/invites.ts). The journal must be a volume.

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    IDP_STATE_DIR=/var/lib/invites
# The sources sit at their repository path: the journal refuses a state directory inside the
# repository, which it finds three levels above src/, so a shallower path would make that the root.
WORKDIR /app/workloads/identity-provider
COPY package.json tsconfig.json ./
COPY src/ src/
COPY realm/ realm/
RUN mkdir -p /var/lib/invites && chown node:node /var/lib/invites
USER node
EXPOSE 8080
VOLUME ["/var/lib/invites"]
CMD ["node", "src/invites.ts"]

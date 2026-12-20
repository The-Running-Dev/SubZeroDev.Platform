# syntax=docker/dockerfile:1
# Keycloak with this workload's theme (themes/subzerodev): the branded enrolment email. Built from
# this directory:
#
#   docker build -f workloads/identity-provider/keycloak.Dockerfile workloads/identity-provider
#
# Only the theme is added. Keycloak reads /opt/keycloak/themes at runtime, so no `kc.sh build` is
# needed and `start` behaves exactly as it does on the stock image. The base stays pinned by digest;
# a Keycloak upgrade is a change to this line, and docker-compose.yml builds from this file, so the
# tests run the same Keycloak the deployment does. The realm selects the theme (`emailTheme` in
# realm/members.json); a Keycloak without it falls back to the stock email.
FROM quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332 AS runtime
COPY --chown=1000:0 themes/ /opt/keycloak/themes/

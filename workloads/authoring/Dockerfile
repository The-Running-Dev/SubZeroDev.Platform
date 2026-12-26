# syntax=docker/dockerfile:1
# The authoring service as a container image. Built from the repository root, because it references
# src/ projects:
#
#   docker build -f workloads/authoring/Dockerfile --build-arg REVISION=$(git rev-parse HEAD) .
#
# REVISION is the commit, reported at /health/deployed. Configuration comes from the environment
# (README.md), and its keys from the base64 variables docker-entrypoint.sh decodes.

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /source
COPY Directory.Build.props ./
COPY src/ src/
COPY workloads/authoring/SubZeroDev.Platform.Authoring/ workloads/authoring/SubZeroDev.Platform.Authoring/
RUN dotnet publish workloads/authoring/SubZeroDev.Platform.Authoring/SubZeroDev.Platform.Authoring.csproj \
      --configuration Release --output /app -p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0 AS runtime
ARG REVISION=""
ENV Authoring__Revision=$REVISION \
    ASPNETCORE_ENVIRONMENT=Production \
    ASPNETCORE_URLS=http://+:8080 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1
WORKDIR /app
COPY --from=build /app ./
COPY --chmod=0755 workloads/authoring/docker-entrypoint.sh /usr/local/bin/authoring-entrypoint
# Volumes mounted here keep the app user's ownership: the file log, and the keys that protect the
# page's session cookies, so that a deploy does not sign every member out.
RUN install -d -o app -g app -m 0700 /app/logs /home/app/.aspnet /home/app/.aspnet/DataProtection-Keys
USER app
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/authoring-entrypoint"]

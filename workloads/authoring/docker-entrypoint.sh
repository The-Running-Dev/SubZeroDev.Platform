#!/bin/sh
# Starts the authoring service. Its keys arrive as base64 stack values, are written to files under
# /run/authoring (a tmpfs in the stack) and are removed from the environment. It then applies its
# tables and serves.
set -eu
umask 077

# decode NAME FILE SETTING: when NAME is set, write it decoded to FILE and point SETTING at FILE.
decode() {
  eval "value=\${$1:-}"
  [ -n "$value" ] || return 0
  printf '%s' "$value" | base64 -d > "/run/authoring/$2"
  export "$3=/run/authoring/$2"
  unset "$1"
}

decode AUTHORING_SIGNING_KEY_PEM_B64 game-signing.pem Authoring__GameService__SigningKeyPath
decode AUTHORING_ANTHROPIC_API_KEY_B64 anthropic-api-key Authoring__Generation__AnthropicApiKeyPath
decode AUTHORING_MEMBER_KEY_SECRET_B64 member-key-secret Authoring__MemberKeys__SecretPath
decode AUTHORING_WEB_CLIENT_SECRET_B64 web-client-secret SubZeroDev__SignIn__Web__ClientSecretPath
unset value

if [ "${1:-}" != "serve-only" ]; then
  dotnet SubZeroDev.Platform.Authoring.dll migrate
fi
exec dotnet SubZeroDev.Platform.Authoring.dll

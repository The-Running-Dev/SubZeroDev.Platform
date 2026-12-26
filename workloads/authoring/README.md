# Authoring

The service behind AI-assisted authoring (`design/ai-authoring/10-design.md`). It holds minted ids,
candidates and publication records, and speaks to game-service as the `authoring` authority. A
member's own AI client reaches it over MCP at `/mcp`. Its own web page at `/` describes a campaign,
runs the generation the platform pays for, plays the result,
cancels a run and deletes the member's authoring data.

| Setting | Meaning |
|---|---|
| `Authoring:GameService:BaseAddress` | game-service, reached directly |
| `Authoring:GameService:Issuer`, `Audience` | As game-service's `GAME_SERVICE_AUTHORING_*` |
| `Authoring:GameService:KeyId` | Names the public key game-service holds as `<key id>.pem` |
| `Authoring:GameService:SigningKeyPath` | The P-256 private key, PEM |
| `Authoring:Mcp:PublicUrl` | The address an AI client reaches this service at |
| `Platform:Identity:Bearer:Assistant:*` | `Issuer`, `Audiences`, `Algorithms`, `Discovery` for the member realm's `authoring-assistant` tokens |
| `SubZeroDev:SignIn:Web:*` | The page's sign-in: `Issuer` (the same), `ClientId` `authoring-web`, `RedirectPath` `/signin-callback`, `ClientSecretPath`. Without this section there is no page |
| `Authoring:Web:Audience` | The page's audience, also listed in the bearer provider's `Audiences` |
| `Authoring:HourlyLimits:*` | Per member: `Checks` 30, `Publishes` 10, `IdRequests` 60, `Runs` 5 |
| `Authoring:Generation:*` | `AnthropicApiKeyPath` (without it there is no generation), `Model`, `MaxTokens`, `Prices`, the monthly caps and the owner's identity (`design/ai-authoring/20-contract.md`, S7) |
| `Authoring:MemberKeys:*` | `SecretPath`, a file of at least 32 bytes that members' own keys are encrypted under (without it none is taken; changing it means members enter keys again), and `OpenAiModel` |
| `Authoring:Candidates:*` | `PerMember` 20, `PerMemberBytes` 20 MiB, `TotalBytes` 500 MiB, `Lifetime` 30 days |

The image (`Dockerfile`, built from the repository root) takes its keys as base64 values that
`docker-entrypoint.sh` writes to files; the deployment is [`deploy/authoring`](../../deploy/authoring/README.md).

`dotnet SubZeroDev.Platform.Authoring.dll migrate` applies its tables. The Postgres test starts a
container, or uses the server `AUTHORING_TEST_POSTGRES` names.

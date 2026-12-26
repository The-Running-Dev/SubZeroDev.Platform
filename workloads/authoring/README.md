# Authoring

The service behind AI-assisted authoring (`design/ai-authoring/10-design.md`). It holds minted ids,
candidates and publication records, and speaks to game-service as the `authoring` authority. A
member's own AI client reaches it over MCP at `/mcp`. It also runs the generation the platform pays
for; the web page that starts it comes in a later slice. Run one instance.

| Setting | Meaning |
|---|---|
| `Authoring:GameService:BaseAddress` | game-service, reached directly |
| `Authoring:GameService:Issuer`, `Audience` | As game-service's `GAME_SERVICE_AUTHORING_*` |
| `Authoring:GameService:KeyId` | Names the public key game-service holds as `<key id>.pem` |
| `Authoring:GameService:SigningKeyPath` | The P-256 private key, PEM |
| `Authoring:Mcp:PublicUrl` | The address an AI client reaches this service at |
| `Platform:Identity:Bearer:Assistant:*` | `Issuer`, `Audiences`, `Algorithms`, `Discovery` for the member realm's `authoring-assistant` tokens |
| `Authoring:HourlyLimits:*` | Per member: `Checks` 30, `Publishes` 10, `IdRequests` 60, `Runs` 5 |
| `Authoring:Generation:*` | `AnthropicApiKeyPath` (without it there is no generation), `Model`, `MaxTokens`, `Prices`, the monthly caps and the owner's identity (`design/ai-authoring/20-contract.md`, S7) |
| `Authoring:Candidates:*` | `PerMember` 20, `PerMemberBytes` 20 MiB, `TotalBytes` 500 MiB, `Lifetime` 30 days |

`dotnet SubZeroDev.Platform.Authoring.dll migrate` applies its tables. The Postgres test starts a
container, or uses the server `AUTHORING_TEST_POSTGRES` names.

# Authoring

The service behind AI-assisted authoring (`design/ai-authoring/10-design.md`). It holds minted ids,
candidates and publication records, and speaks to game-service as the `authoring` authority. It
serves no authoring routes yet: the MCP server and the web page come in later slices.

| Setting | Meaning |
|---|---|
| `Authoring:GameService:BaseAddress` | game-service, reached directly |
| `Authoring:GameService:Issuer`, `Audience` | As game-service's `GAME_SERVICE_AUTHORING_*` |
| `Authoring:GameService:KeyId` | Names the public key game-service holds as `<key id>.pem` |
| `Authoring:GameService:SigningKeyPath` | The P-256 private key, PEM |
| `Authoring:Candidates:*` | `PerMember` 20, `PerMemberBytes` 20 MiB, `TotalBytes` 500 MiB, `Lifetime` 30 days |

`dotnet SubZeroDev.Platform.Authoring.dll migrate` applies its tables. The Postgres test starts a
container, or uses the server `AUTHORING_TEST_POSTGRES` names.

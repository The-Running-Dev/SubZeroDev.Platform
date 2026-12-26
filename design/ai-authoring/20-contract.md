# Contract — AI-assisted authoring

Grows a section with each slice of [`30-slices.md`](30-slices.md). Types and signatures are in the
tree; what is here is what the tree cannot say.

## S1 — the authoring trust set

| Setting | Meaning |
|---|---|
| `GAME_SERVICE_AUTHORING_KEYS_DIR` | One P-256 `<key id>.pem` per key, as for the edge's set |
| `GAME_SERVICE_AUTHORING_ISSUER` | The assertion's `iss` |
| `GAME_SERVICE_AUTHORING_AUDIENCE` | The assertion's `aud` |

- All three or none. None means no assertion can carry the `authoring` authority.
- A key, key id or issuer also in the edge's set stops startup.
- An authoring assertion is the edge's handoff assertion (`design/g3/20-contract.md`) plus `tid`,
  the tenant, which must be the one tenant game-service serves. Without it the refusal is
  `wrong_tenant`, answered as every other refusal is.
- Clock tolerance and lifetime bound are the edge set's.
- The authority comes from the set whose key id verified. No claim can set it.
- `authoring` is refused ahead of routing with the unrouted answer. A route reaches it only by being
  named in that gate.

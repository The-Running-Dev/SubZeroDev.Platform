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

## S2 — the check workload

`POST /check` with `{ "admissionKey": string, "pack": { id, version, kindId, campaigns, strings } }`.
The admission key names the member; one check per key is running or queued.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{ passed, findings: [{ code, campaignId?, detail? }] }` | The verdict |
| 422 | `check_refused`, `reason` | Out of time or memory: this candidate is refused |
| 503 | `check_busy` | Retry; nothing was checked |
| 413 | `pack_too_large` | Over 1 MiB |
| 400 | `request_malformed` | |

- Findings stop at the first stage that fails: shape, schema, engine validator, then play.
- A simulation or world trial takes 20 moves. A game that ends by playing before then passes; one
  that is over at the start, throws, or accepts no move fails.
- One seed is used, so the same candidate gets the same verdict.
- The limits are starting values. The host's spare capacity is unmeasured.

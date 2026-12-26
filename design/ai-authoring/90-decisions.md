# Decisions — AI-assisted authoring

Recommendations made in [`10-design.md`](10-design.md). Entries marked as owner rulings are the
owner's; the rest are not. The owner approved building on 2026-12-26.

### 2026-12-26 — Authoring is its own workload
Context: the web page, the MCP server, model calls, money and member keys need a home.
Chosen: a new .NET workload on Platform's packages, calling game-service.
Rejected: putting it all in game-service, which puts keys, spend and minutes-long calls in the
process that serves play, and rebuilds sign-in and MCP that Platform already has.
Reversibility: expensive

### 2026-12-26 — The AI client never holds a game-api token
Context: a member token reaches every account route, and RT-02 keeps visibility with the member.
Chosen: a token for the authoring MCP server only; the authoring service calls game-service with its
own narrowly accepted signing key.
Rejected: giving the client a game-api token and offering only safe tools, which the client can
bypass by calling game-api itself. Forwarding or exchanging the member's token, which puts the limit
in identity-provider configuration instead of in game-service.
Reversibility: expensive

### 2026-12-26 — Pre-registered identity client for AI clients
Chosen: one public client registered in Keycloak.
Rejected: client ID metadata documents and resource indicators, experimental in Keycloak. Open
dynamic registration, which lets anyone create clients on the members realm.
Reversibility: cheap

### 2026-12-26 — Publish takes a candidate id
Chosen: check stores the pack; publish names it and re-runs the checks on the stored bytes.
Rejected: publish taking a pack body, where the body can differ from the one checked and a retry can
differ from the first attempt.
Reversibility: expensive

### 2026-12-26 — Schema and trial play in addition to the engine's validator
Context: the validator accepts world-graph content that throws during play.
Chosen: the platform adds both checks in the authoring publish route. No engine change.
Rejected: waiting for a stricter engine validator, which blocks the release on engine work.
Reversibility: cheap

### 2026-12-26 — Checks run in a bounded worker process
Context: one story reachability search took 16 seconds and about 1.2 GB.
Chosen: a separate process with time and memory limits.
Rejected: running in the request process, which stops play meanwhile.
Reversibility: cheap

### 2026-12-26 — Money is held per model call
Chosen: a worst-case hold before each call, settled from reported usage.
Rejected: one hold per run, which ties up money for tries that may not happen. Charging after the
fact, which lets concurrent runs pass the cap.
Reversibility: cheap

### 2026-12-26 — Anthropic's C# SDK for generation
Context: a new dependency needs its alternatives recorded.
Chosen: the official `Anthropic` package, when building is approved.
Rejected: hand-written HTTP calls, which re-implement streaming and retries.
Reversibility: cheap

### 2026-12-26 — Owner ruling: the page has a play view
Context: a campaign authored on the web page had no web player to be played in.
Chosen: a plain play view on the authoring page.
Rejected: authoring only, which leaves page users needing an AI client or other tools to play.
Reversibility: cheap

### 2026-12-26 — Owner ruling: monthly spending caps
Context: generation on the owner's model account needs a per-member cap and a total ceiling (RT-04).
Chosen: $10 a member and $50 in total, each month.
Rejected: $5 and $20, which may allow a member only one full three-try run a month. $25 and $150,
for the higher possible bill.
Reversibility: cheap

### 2026-12-26 — Owner ruling: the owner's own use has no per-member cap
Context: the owner is a member and pays for the account.
Chosen: the owner's use counts toward the $50 total only.
Rejected: the same $10 cap as any member.
Reversibility: cheap

### 2026-12-26 — Owner ruling: the AI may update visible packs, and the update goes live
Context: the brief had the AI publish only private campaigns (RT-02).
Chosen: a new version of the member's own shared, unlisted or public pack keeps its visibility and
reaches its players. The brief is revised.
Rejected: private packs only, with the member making a pack private first.
Reversibility: cheap

### 2026-12-26 — A visible pack gains no new campaign through the AI
Context: with the ruling above, a new version could otherwise add a campaign others see at once.
Chosen: refused. New campaigns start private.
Rejected: allowing it, which makes a new campaign visible without the member ever choosing that.
Reversibility: cheap

### 2026-12-26 — Owner ruling: an undecided story check fails
Context: the reachability search stops at a limit and can leave an ending unproven.
Chosen: fail, and the story is made simpler.
Rejected: passing when nothing is proven unreachable, which can publish an ending no player reaches.
Reversibility: cheap

### 2026-12-26 — Owner ruling: two providers, Anthropic and OpenAI
Context: which providers the first release supports, on the owner's account and with members' keys.
Chosen: OpenAI as the second provider. Read as: for members' own keys, with the owner's account
staying on Anthropic.
Rejected: Anthropic only. Google Gemini. Any OpenAI-style endpoint, which has more to secure.
Reversibility: cheap

### 2026-12-26 — OpenAI's C# SDK for members' OpenAI keys
Context: a new dependency needs its alternatives recorded.
Chosen: the official `OpenAI` package, when building is approved.
Rejected: hand-written HTTP calls. A multi-provider abstraction library, more than two calls need.
Reversibility: cheap

### 2026-12-26 — Owner ruling: Claude Sonnet 5.6 on the owner's account
Context: which model generation on the owner's account uses.
Chosen: `claude-sonnet-5-6`.
Rejected: `claude-opus-5-6`, stronger at twice the price per token.
Reversibility: cheap

### 2026-12-26 — Which key signed decides what a request may do
Context: review finding RT-D01. `verifyHandoff` returns only an owner, so an authoring signature
cannot be told from the edge's.
Chosen: two disjoint trust sets, an authority carried on the verified principal, and one
default-deny gate before routing.
Rejected: a claim naming the authority, which the signer chooses. Limits expressed only in the MCP
tools. A check inside each route, which a new route can forget.
Reversibility: expensive

### 2026-12-26 — Authoring ids are minted, and no hidden pack is consulted
Context: RT-D04. Refusing a campaign id another pack uses discloses that pack. Supersedes the
"built-in or another pack already provides" refusal.
Chosen: random ids in a reserved format for new packs and campaigns; collision tested only against
what the publisher sees.
Rejected: a generic refusal, which is still an existence test. Collision enforcement across all
packs.
Reversibility: cheap

### 2026-12-26 — The expected revision is the latest publish sequence
Context: RT-D03. A pinned pack's current version does not move when a publish lands.
Chosen: compare the latest publish sequence, and refuse when visibility or pin differ from what the
author saw, all inside the activation lane.
Rejected: comparing the current version. Publishing despite a visibility or pin change, which makes
the content reach people the author was not told about.
Reversibility: cheap

### 2026-12-26 — Attempts are reserved against an upper bound and never resent
Context: RT-D05.
Chosen: a durable attempt per request, a hold from request bytes and `max_tokens`, serialized on the
month's total, SDK retries off.
Rejected: holding from a token count, which the provider calls an estimate. SDK retries under one
hold.
Reversibility: cheap

### 2026-12-26 — Publication state is separate from the receipt
Context: RT-D06. The catalogue commits before it activates, and stores the receipt before the
outcome is known.
Chosen: a publication-state read and a publication record that outlives the candidate.
Rejected: treating a receipt as proof of activation. Changing the stored receipt, which invariant
197 replays as written.
Reversibility: cheap

### 2026-12-26 — Checks run in their own workload
Context: RT-D07. Supersedes the worker process inside game-service: one container's limits would be
shared with play.
Chosen: a check workload with its own limits, a bounded queue and no database or keys.
Rejected: child processes of game-service. Running checks in the activation lane.
Reversibility: cheap

### 2026-12-26 — A pack authoring cannot write in full is not revised
Context: RT-D08. Existing packs can carry dependencies, attachments and experiment gates.
Chosen: refuse, leaving the pack unchanged.
Rejected: publishing without them. Preserving them, which is new scope.
Reversibility: cheap

### 2026-12-26 — Cancellation and deletion fence stale workers
Context: RT-D09.
Chosen: lease tokens, a per-member data generation, key versions, a 24-hour run limit, and money
records kept to month end.
Rejected: checking only when a run starts. Removing money records with the data, which resets caps.
Reversibility: cheap

### 2026-12-26 — Owner ruling: an AI revision removes no campaign
Context: removing a campaign from a visible pack withdraws it from its players.
Chosen: refused. The member can still remove one by uploading the pack.
Rejected: allowing it through authoring.
Reversibility: cheap

### 2026-12-26 — Slices are ordered by risk, and nothing is exposed before the deploy slice
Context: the owner approved building, and every merge to `main` redeploys game-api.
Chosen: eleven slices, the authority boundary first. No authoring key or new workload reaches
production until S11.
Rejected: building one route end to end first, which exposes it before the other, against RT-12.
Reversibility: cheap

### 2026-12-26 — The authoring assertion names its tenant in `tid`
Context: the design requires a tenant on an authoring assertion and names no claim.
Chosen: `tid`, compared with the one tenant game-service serves.
Rejected: a setting for the expected tenant, which could disagree with the store's.
Reversibility: cheap

### 2026-12-26 — The check workload is game-service's image with another entry point
Context: the design builds it from game-service's engine and check code.
Chosen: one codebase and image; each candidate is a forked process.
Rejected: a separate package, which would pin a second copy of the engine that could differ from the
one that publishes. Worker threads, which do not contain a memory overrun.
Reversibility: cheap

### 2026-12-26 — The publication question carries the pack
Context: the design names pack, version and digest, and the digest is the catalogue's canonical one.
Chosen: the caller sends the pack and game-service digests it.
Rejected: the caller computing the digest, a second implementation in .NET that must agree byte for
byte.
Reversibility: cheap

### 2026-12-26 — A revision states what its author was shown
Context: candidates arrive with S5, so game-service is given the expectation by its caller.
Chosen: `expect` on publish: revision, an audience token and the pin. A new campaign in a visible
pack answered `campaign_added`, a code the design did not name (removed by the ruling below).
Rejected: sending the recipients, which authoring has no use for.
Reversibility: cheap

### 2026-12-26 — A lost publish reply is resolved by sending again
Context: the design asks for publication state first, then sends again if not committed.
Chosen: send the same bytes; game-service answers a committed publish with its first receipt before
any check, so one call covers both cases.
Rejected: two calls with a window between them.
Reversibility: cheap

### 2026-12-26 — An expired candidate keeps its row
Context: the design removes expired candidates and still tells their owner `candidate_expired`.
Chosen: the daily sweep drops the bytes and keeps the row. A candidate evicted at the member's limit
is deleted and then unknown.
Rejected: deleting the row, which makes an expired id answer as one never issued.
Reversibility: cheap

### 2026-12-26 — Owner ruling: the AI may add a campaign to a visible pack
Context: supersedes "A visible pack gains no new campaign through the AI".
Chosen: a revision may add a campaign to the member's own shared, unlisted or public pack. It takes
the pack's visibility, so the pack's players see it once it is current.
Rejected: refusing it (`campaign_added`), which kept every new campaign private until the member
chose otherwise.
Reversibility: cheap

### 2026-12-26 — The format for a kind is served by game-service
Context: the MCP server offers a schema, an example and notes, and the engine is in game-service.
Chosen: `/authoring/format`, its examples tested against the same check that refuses packs.
Rejected: files in the authoring service, a second copy of the engine's schema that could drift.
Reversibility: cheap

### 2026-12-26 — Asking for ids has an hourly limit too
Context: the design limits runs, checks and publishes; each id request also stores rows.
Chosen: 60 id requests a member an hour.
Rejected: no limit, which lets one signed-in member grow the database without end.
Reversibility: cheap

### 2026-12-26 — The authoring service composes as Operated
Context: a tool call needs a permission and a required audit, which the other profiles do not allow
beside persistence.
Chosen: `Operated`, with Platform's Audit module and one permission every signed-in member holds.
Rejected: a hand-built MCP endpoint without Platform's gate.
Reversibility: cheap

### 2026-12-26 — Anthropic's official C# SDK
Context: the owner ruled that the official SDKs are used.
Chosen: the `Anthropic` package, streamed, with its retries off.
Rejected: raw HTTP.
Reversibility: cheap

### 2026-12-26 — A run is given its campaign kind
Context: the format sent to the model is one kind's; all three together are several times larger and
are paid for on every try.
Chosen: the caller names the kind. The page decides how the member picks it.
Rejected: sending every kind and letting the model choose.
Reversibility: cheap

### 2026-12-26 — One worker process runs generations
Context: recovery settles every open request as lost, which is only true if no other process sent it.
Chosen: one instance of the authoring service until the leases of S10.
Rejected: leases now, which S10 builds with cancellation.
Reversibility: cheap

### 2026-12-26 — A rejected request ends the run
Context: a request the provider rejects is not billed, and sending it again is unlikely to differ.
Chosen: end the run with `provider_rejected`, or `provider_busy` for a rate limit.
Rejected: spending the run's other tries on it.
Reversibility: cheap

### 2026-12-26 — Owner ruling: Platform's sign-in gains a client secret
Context: the page's client is confidential and built on Platform's sign-in, which had no secret.
Chosen: an optional secret file on a sign-in method (`design/d5/90-decisions.md`, same date).
Rejected: a public client for the page.
Reversibility: cheap

### 2026-12-26 — The page signs in again when its token ends
Context: the realm's access token lasts 5 minutes and `Platform.SignIn` keeps no refresh token.
Chosen: the page goes to the sign-in server, which still knows the member, and comes back. It keeps
the typed description and the play session for the visit.
Rejected: a longer token for this client, which changes the realm's session decision; refresh tokens
in the sign-in module.
Reversibility: cheap

### 2026-12-26 — The play view is the same for every kind
Context: the design asks for a plain play view over the play operations.
Chosen: the scene's text, its actions, a JSON field for an action's parameters, and the state as
JSON. A run publishes by itself; the page has no separate publish step.
Rejected: a view built for each kind.
Reversibility: cheap

### 2026-12-26 — OpenAI's official C# SDK and `gpt-6.1-terra`
Context: the design leaves the OpenAI model to be chosen when built.
Chosen: the `OpenAI` package, streamed chat completions, retries off, nothing stored. The model is a
setting, `gpt-6.1-terra` ($1 and $5 a million tokens, list, 2026-12-26), a mid-priced one because
the member pays.
Rejected: the flagship, which costs the member more for each try.
Reversibility: cheap

### 2026-12-26 — Ending a run is how a key's deletion reaches a worker
Context: a deleted key must lead to no further call and no publish, and leases come in S10.
Chosen: deleting or replacing ends the run in the same transaction; a worker's next write of it is
refused.
Rejected: waiting for S10's fencing.
Reversibility: cheap

### 2026-12-26 — The run is the fence, with no separate data generation
Context: the design makes a worker's writes conditional on the lease token, the run not being
cancelled and the member's data generation.
Chosen: one condition, that the run exists, has not ended and carries the worker's token. Deleting
data removes the run, and deleting or replacing a key ends it.
Rejected: a per-member generation counter, which adds an identity row that outlives deletion and
refuses nothing the run condition does not.
Reversibility: cheap

### 2026-12-26 — The tunnel reaches authoring directly, with no edge
Context: the design puts authoring behind Platform's edge in `PassThrough`. The edge forwards no
`Authorization` header in either mode, so every page route and every MCP call would be refused; it
also drops `Accept` and the `WWW-Authenticate` challenge an AI client signs in from.
Chosen: Cloudflare's tunnel to the service, forwarded headers trusted from it. Sign-in and the
per-member hourly limits are the service's own. Anonymous requests have no limit of ours.
Rejected: teaching the edge to pass these headers, a change to a contract game-api also runs.
Reversibility: cheap

### 2026-12-26 — New networks on the host name their own subnets
Context: game-api's deploy failed because the host's default Docker address pools are full.
Chosen: every new network in these stacks names a /28 from 10.213.83 to 10.213.87.
Rejected: taking the check workload back out; widening the host's pools, a change to every stack on it.
Reversibility: cheap

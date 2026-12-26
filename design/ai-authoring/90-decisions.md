# Decisions — AI-assisted authoring

Recommendations made in [`10-design.md`](10-design.md). Entries marked as owner rulings are the
owner's; the rest are not. Nothing here approves building.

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

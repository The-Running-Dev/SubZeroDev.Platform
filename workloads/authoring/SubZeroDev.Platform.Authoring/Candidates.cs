using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Authoring;

/// <summary>What a revision's author was shown when they read the pack.</summary>
internal sealed record Expectation(long Revision, string Audience, string? PinnedVersion);

/// <summary>A revision's target: the pack, and what its author was shown.</summary>
internal sealed record Revises(string PackId, Expectation Shown);

/// <summary>An answer to the author: an HTTP-shaped status and a body, which the MCP server and the
/// web page both render.</summary>
internal sealed record Reply(int Status, JsonObject Body)
{
    public static Reply Refusal(int status, string code) => new(status, new JsonObject { ["code"] = code });
}

/// <summary>Mints ids, holds candidates and publishes them (design, "Checks and publishing").</summary>
internal sealed class CandidateService(
    AuthoringStore store, IGameService game, CandidateOptions limits, HourlyLimits hourly, IClock clock)
{
    public const int MaxMint = 20;

    public async Task<IReadOnlyList<string>> MintAsync(Member member, int count, CancellationToken cancellationToken)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(count, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(count, MaxMint);
        var ids = Enumerable.Range(0, count).Select(_ => NewId()).ToList();
        await store.SaveMintedAsync(member, ids, Now, cancellationToken).ConfigureAwait(false);
        return ids;
    }

    /// <summary>Mints ids an author asked for, within the hourly limit. A check mints its own pack id
    /// outside it, having a limit of its own.</summary>
    public async Task<Reply> NewIdsAsync(Member member, int count, CancellationToken cancellationToken)
    {
        if (count is < 1 or > MaxMint)
        {
            return Reply.Refusal(400, "request_malformed");
        }

        if (!await store.TryUseAsync(member, "ids", hourly.IdRequests, Now, cancellationToken).ConfigureAwait(false))
        {
            return HourlyLimit();
        }

        var ids = await MintAsync(member, count, cancellationToken).ConfigureAwait(false);
        return new Reply(200, new JsonObject { ["ids"] = new JsonArray([.. ids.Select(id => (JsonNode)id)]) });
    }

    /// <summary>Sets the pack's id and next version, has game-service check it, and stores those
    /// bytes. The author supplies neither.</summary>
    public async Task<Reply> CheckAsync(Member member, JsonObject authored, Revises? revises, CancellationToken cancellationToken)
    {
        if (!await store.TryUseAsync(member, "check", hourly.Checks, Now, cancellationToken).ConfigureAwait(false))
        {
            return HourlyLimit();
        }

        var pack = (JsonObject)authored.DeepClone();
        var held = new HashSet<string>(StringComparer.Ordinal);
        string packId;
        string version;
        if (revises is null)
        {
            packId = (await MintAsync(member, 1, cancellationToken).ConfigureAwait(false))[0];
            version = "1.0.0";
        }
        else
        {
            var read = await game.PostAsync(
                member, "/authoring/pack", new JsonObject { ["packId"] = revises.PackId }.ToJsonString(), cancellationToken)
                .ConfigureAwait(false);
            if (read is not { Status: 200 })
            {
                return Passed(read);
            }

            packId = revises.PackId;
            version = NextVersion(
                read.Body["latestVersion"]!.GetValue<string>(),
                [.. read.Body["versions"]!.AsArray().Select(entry => entry!.GetValue<string>())]);
            // Read at the latest version, so these are the ids a revision may keep.
            held.UnionWith(CampaignIds((JsonObject)read.Body["pack"]!).OfType<string>());
        }

        pack["id"] = packId;
        pack["version"] = version;

        var campaigns = CampaignIds(pack);
        var added = campaigns.Where(id => id is null || !held.Contains(id)).ToList();
        var minted = await store.MintedAsync(member, [.. added.OfType<string>()], cancellationToken).ConfigureAwait(false);
        var foreign = added.Where(id => id is null || !minted.Contains(id)).ToList();
        if (foreign.Count > 0)
        {
            // Refused alike whether or not such an id exists anywhere: only this member's mints count.
            return new Reply(200, new JsonObject
            {
                ["passed"] = false,
                ["findings"] = new JsonArray(
                    [.. foreign.Select(id => (JsonNode)new JsonObject { ["code"] = "id_not_minted", ["detail"] = id })]),
            });
        }

        var bytes = pack.ToJsonString();
        var checkedAnswer = await game.PostAsync(member, "/authoring/check", Wrap(bytes, null), cancellationToken).ConfigureAwait(false);
        if (checkedAnswer is not { Status: 200 })
        {
            return Passed(checkedAnswer);
        }

        var candidate = new Candidate(
            NewId(), packId, version, Digest(bytes), revises?.Shown, bytes, Now + (long)limits.Lifetime.TotalSeconds);
        if (await store.AddAsync(member, candidate, Now, limits, cancellationToken).ConfigureAwait(false) is { } refusal)
        {
            return Reply.Refusal(429, refusal);
        }

        var body = (JsonObject)checkedAnswer.Body.DeepClone();
        body["candidateId"] = candidate.Id;
        body["packId"] = packId;
        body["version"] = version;
        return new Reply(200, body);
    }

    /// <summary>Publishes a candidate's stored bytes. The record is written before the call, so a
    /// lost answer is resolved by sending the same bytes again, which game-service replays.</summary>
    public async Task<Reply> PublishAsync(Member member, string candidateId, CancellationToken cancellationToken)
    {
        var (candidate, publication) = await store.FindAsync(member, candidateId, cancellationToken).ConfigureAwait(false);
        if (publication is { Outcome: Outcomes.Published })
        {
            return new Reply(200, Parse(publication.Answer!));
        }

        if (candidate is null)
        {
            return Unknown();
        }

        var unresolved = publication is { Outcome: Outcomes.Unknown };
        if (candidate.Pack is null || (candidate.ExpiresAt <= Now && !unresolved))
        {
            return publication is { Outcome: Outcomes.Refused }
                ? new Reply(409, Parse(publication.Answer!))
                : Reply.Refusal(410, "candidate_expired");
        }

        // Sending again to resolve a lost answer is not a new publish.
        if (!unresolved && !await store.TryUseAsync(member, "publish", hourly.Publishes, Now, cancellationToken).ConfigureAwait(false))
        {
            return HourlyLimit();
        }

        await store.RecordAsync(member, candidate, Outcomes.Unknown, null, Now, cancellationToken).ConfigureAwait(false);
        var answer = await game.PostAsync(member, "/authoring/publish", Wrap(candidate.Pack, candidate.Expect), cancellationToken)
            .ConfigureAwait(false);

        // The caller may have gone; what is now known is still written.
        if (answer is { Status: 200 or 201 })
        {
            await store.RecordAsync(member, candidate, Outcomes.Published, answer.Body.ToJsonString(), Now, CancellationToken.None)
                .ConfigureAwait(false);
        }
        else if (answer is { Status: >= 400 and < 500 })
        {
            await store.RecordAsync(member, candidate, Outcomes.Refused, answer.Body.ToJsonString(), Now, CancellationToken.None)
                .ConfigureAwait(false);
        }
        else if (answer?.Code == "check_busy" && !unresolved)
        {
            // Nothing was sent to the lane, and no earlier call is in doubt.
            await store.ForgetAsync(member, candidateId, CancellationToken.None).ConfigureAwait(false);
        }
        else if (answer?.Code != "check_busy")
        {
            return Reply.Refusal(503, "outcome_unknown");
        }

        return Passed(answer);
    }

    /// <summary>What became of a candidate's publish.</summary>
    public async Task<Reply> StateAsync(Member member, string candidateId, CancellationToken cancellationToken)
    {
        var (candidate, publication) = await store.FindAsync(member, candidateId, cancellationToken).ConfigureAwait(false);
        if (publication is null)
        {
            return candidate is null ? Unknown() : State("not_committed");
        }

        if (publication.Outcome == Outcomes.Refused)
        {
            return State("not_committed");
        }

        if (candidate?.Pack is not { } bytes)
        {
            // Expired and swept: what was recorded when it published is all there is.
            return publication.Outcome == Outcomes.Published ? new Reply(200, Parse(publication.Answer!)) : State("unknown");
        }

        var answer = await game.PostAsync(member, "/authoring/publication", Wrap(bytes, null), cancellationToken).ConfigureAwait(false);
        return answer is { Status: 200 } ? Passed(answer) : State("unknown");
    }

    private long Now => clock.UtcNow.ToUnixTimeSeconds();

    private static Reply HourlyLimit() => Reply.Refusal(429, "hourly_limit");

    private static Reply Unknown() => Reply.Refusal(404, "unknown_candidate");

    private static Reply State(string state) => new(200, new JsonObject { ["state"] = state });

    private static Reply Passed(GameAnswer? answer) =>
        answer is null ? Reply.Refusal(503, "game_unavailable") : new Reply(answer.Status, (JsonObject)answer.Body.DeepClone());

    private static JsonObject Parse(string json) => (JsonObject)JsonNode.Parse(json)!;

    private static string NewId() => "ai-" + RandomNumberGenerator.GetHexString(32, lowercase: true);

    private static string Digest(string bytes) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(bytes)));

    /// <summary>The request body around the stored bytes, which are sent as they are.</summary>
    private static string Wrap(string pack, Expectation? expect)
    {
        if (expect is null)
        {
            return $"{{\"pack\":{pack}}}";
        }

        var shown = new JsonObject
        {
            ["revision"] = expect.Revision,
            ["audience"] = expect.Audience,
            ["pinnedVersion"] = expect.PinnedVersion,
        };
        return $"{{\"pack\":{pack},\"expect\":{shown.ToJsonString()}}}";
    }

    private static List<string?> CampaignIds(JsonObject pack) =>
        pack["campaigns"] is JsonArray campaigns
            ? [.. campaigns.Select(campaign => campaign is JsonObject entry && entry["id"] is JsonValue id && id.TryGetValue<string>(out var text) ? text : null)]
            : [];

    /// <summary>The latest version with its last number raised, past any the pack already has.</summary>
    internal static string NextVersion(string latest, IReadOnlyCollection<string> taken)
    {
        var dot = latest.LastIndexOf('.');
        var numbered = long.TryParse(latest.AsSpan(dot + 1), NumberStyles.None, CultureInfo.InvariantCulture, out var last);
        var stem = numbered ? latest[..(dot + 1)] : latest + ".";
        var next = numbered ? last : 0;
        string version;
        do
        {
            version = stem + (++next).ToString(CultureInfo.InvariantCulture);
        }
        while (taken.Contains(version));

        return version;
    }
}

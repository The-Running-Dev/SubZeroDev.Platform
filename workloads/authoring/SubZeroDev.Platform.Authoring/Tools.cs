using System.Text.Json;
using System.Text.Json.Nodes;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Mcp;

namespace SubZeroDev.Platform.Authoring;

/// <summary>Any signed-in member may author. What they may reach is decided per call, by the account
/// the token names.</summary>
internal sealed class AuthoringPermissions : IPermissionCatalog, IPermissionProvider
{
    public static PermissionName Use { get; } = new("Authoring.Use");

    public PermissionProviderName Name { get; } = new("Authoring");

    public IReadOnlyCollection<PermissionName> Declares { get; } = [Use];

    public Task<Result<IReadOnlySet<PermissionName>, AuthorizationError>> GrantsAsync(
        Principal principal, TenantId tenant, ResourceRef? resource, CancellationToken cancellationToken)
    {
        IReadOnlySet<PermissionName> granted = principal.Kind == PrincipalKind.Account
            ? new HashSet<PermissionName> { Use }
            : new HashSet<PermissionName>();
        return Task.FromResult(Result<IReadOnlySet<PermissionName>, AuthorizationError>.Success(granted));
    }
}

/// <summary>The member a signed-in principal is to the authoring service and to game-service.</summary>
internal static class Members
{
    /// <summary>The one tenant game-service serves, as it spells it.</summary>
    public const string Tenant = "implicit-tenant";

    public static Member From(Principal principal) =>
        principal.Kind == PrincipalKind.Account
            ? new Member(Tenant, principal.Id.Issuer, principal.Id.Subject)
            : throw new InvalidOperationException("No member is signed in.");
}

/// <summary>What a member's own AI client can do (design, "The member's own AI client"). Nothing here
/// changes who sees a pack, or deletes one.</summary>
internal sealed class AuthoringTools(CandidateService candidates, IGameService game, ICurrentPrincipal principal)
    : IToolProducer, IToolInvoker
{
    internal static readonly string[] PlayOperations =
        ["create-session", "get-scene", "get-view", "get-strings", "preview-action", "submit-action", "resume-session"];

    private static readonly (string Name, string Description, string Schema)[] Tools =
    [
        ("authoring_format",
            "How to write a campaign pack of one kind: the campaign schema, an example and writing notes. "
            + "kind is story-graph, simulation or world-graph (a world map).",
            """{"type":"object","properties":{"kind":{"type":"string"}},"required":["kind"]}"""),
        ("authoring_new_ids",
            "New campaign ids, 1 to 20. Every campaign a pack did not have before takes one of these.",
            """{"type":"object","properties":{"count":{"type":"integer"}},"required":["count"]}"""),
        ("authoring_check",
            "Check a pack ({ kindId, campaigns, strings }). A passing check answers a candidateId to publish. "
            + "To revise one of your packs, also give revises with the packId, revision, audience and "
            + "pinnedVersion that reading the pack answered.",
            """{"type":"object","properties":{"pack":{"type":"object"},"revises":{"type":"object"}},"required":["pack"]}"""),
        ("authoring_publish",
            "Publish a checked candidate. A new pack is private. A new version of your shared, unlisted or "
            + "public pack reaches its players.",
            """{"type":"object","properties":{"candidateId":{"type":"string"}},"required":["candidateId"]}"""),
        ("authoring_publication_state",
            "What became of publishing a candidate.",
            """{"type":"object","properties":{"candidateId":{"type":"string"}},"required":["candidateId"]}"""),
        ("authoring_list_packs",
            "Your own packs and the campaigns in them.",
            """{"type":"object","properties":{}}"""),
        ("authoring_read_pack",
            "Read one of your packs, the start of a new version of it.",
            """{"type":"object","properties":{"packId":{"type":"string"},"version":{"type":"string"}},"required":["packId"]}"""),
        ("authoring_play",
            "Play a campaign of one of your packs. operation is create-session ({ campaignId, seed? }), "
            + "get-scene, get-view, get-strings or resume-session ({ sessionId }), or preview-action or "
            + "submit-action ({ sessionId, actionId, params? }); request is that operation's body.",
            """{"type":"object","properties":{"operation":{"type":"string"},"request":{"type":"object"}},"required":["operation","request"]}"""),
    ];

    public static IReadOnlySet<ToolName> Names { get; } = Tools.Select(tool => new ToolName(tool.Name)).ToHashSet();

    public ToolProducerName Name { get; } = new("authoring");

    public ValueTask<IReadOnlyCollection<ToolDefinition>> ProduceAsync(CancellationToken cancellationToken) =>
        ValueTask.FromResult<IReadOnlyCollection<ToolDefinition>>(
        [
            .. Tools.Select(tool => new ToolDefinition(
                new ToolName(tool.Name),
                tool.Description,
                JsonDocument.Parse(tool.Schema).RootElement,
                AuthoringPermissions.Use,
                RequiredFeature: null)),
        ]);

    public async ValueTask<ToolInvocationResult> InvokeAsync(
        ToolName tool, IDictionary<string, JsonElement> arguments, CancellationToken cancellationToken)
    {
        var reply = await AnswerAsync(Members.From(principal.Current), tool.Value, arguments, cancellationToken)
            .ConfigureAwait(false);
        var text = reply.Body.ToJsonString();
        return reply.Status < 400 ? ToolInvocationResult.Success(text) : ToolInvocationResult.Failure(text);
    }

    private async Task<Reply> AnswerAsync(
        Member member, string tool, IDictionary<string, JsonElement> arguments, CancellationToken cancellationToken)
    {
        switch (tool)
        {
            case "authoring_format" when Text(arguments, "kind") is { } kind:
                return await AskAsync(member, "/authoring/format", new JsonObject { ["kindId"] = kind }, cancellationToken)
                    .ConfigureAwait(false);
            case "authoring_new_ids" when arguments.TryGetValue("count", out var count) && count.TryGetInt32(out var wanted):
                return await candidates.NewIdsAsync(member, wanted, cancellationToken).ConfigureAwait(false);
            case "authoring_check" when Object(arguments, "pack") is { } pack:
                Revises? revises = null;
                if (arguments.ContainsKey("revises") && (revises = Revision(arguments)) is null)
                {
                    break;
                }

                return await candidates.CheckAsync(member, pack, revises, cancellationToken).ConfigureAwait(false);
            case "authoring_publish" when Text(arguments, "candidateId") is { } candidate:
                return await candidates.PublishAsync(member, candidate, cancellationToken).ConfigureAwait(false);
            case "authoring_publication_state" when Text(arguments, "candidateId") is { } candidate:
                return await candidates.StateAsync(member, candidate, cancellationToken).ConfigureAwait(false);
            case "authoring_list_packs":
                return await AskAsync(member, "/authoring/packs", [], cancellationToken).ConfigureAwait(false);
            case "authoring_read_pack" when Text(arguments, "packId") is { } packId:
                var read = new JsonObject { ["packId"] = packId };
                if (Text(arguments, "version") is { } version)
                {
                    read["version"] = version;
                }

                return await AskAsync(member, "/authoring/pack", read, cancellationToken).ConfigureAwait(false);
            case "authoring_play" when Text(arguments, "operation") is { } operation
                && PlayOperations.Contains(operation, StringComparer.Ordinal)
                && Object(arguments, "request") is { } request:
                return await AskAsync(member, "/v1/" + operation, request, cancellationToken).ConfigureAwait(false);
        }

        return Reply.Refusal(400, "request_malformed");
    }

    private async Task<Reply> AskAsync(Member member, string path, JsonObject body, CancellationToken cancellationToken)
    {
        var answer = await game.PostAsync(member, path, body.ToJsonString(), cancellationToken).ConfigureAwait(false);
        return answer is null ? Reply.Refusal(503, "game_unavailable") : new Reply(answer.Status, answer.Body);
    }

    private static string? Text(IDictionary<string, JsonElement> arguments, string name) =>
        arguments.TryGetValue(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static JsonObject? Object(IDictionary<string, JsonElement> arguments, string name) =>
        arguments.TryGetValue(name, out var value) && value.ValueKind == JsonValueKind.Object
            ? JsonObject.Create(value)
            : null;

    private static Revises? Revision(IDictionary<string, JsonElement> arguments) =>
        arguments.TryGetValue("revises", out var value) ? Revision(value) : null;

    /// <summary>What a revision replaces, as reading the pack answered it; <see langword="null"/>
    /// when it is not that.</summary>
    internal static Revises? Revision(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        string? Member(string name) =>
            value.TryGetProperty(name, out var member) && member.ValueKind == JsonValueKind.String ? member.GetString() : null;

        if (Member("packId") is not { } packId
            || Member("audience") is not { } audience
            || !value.TryGetProperty("revision", out var revision)
            || revision.ValueKind != JsonValueKind.Number
            || !revision.TryGetInt64(out var shown)
            || !value.TryGetProperty("pinnedVersion", out var pinned)
            || pinned.ValueKind is not (JsonValueKind.Null or JsonValueKind.String))
        {
            return null;
        }

        return new Revises(packId, new Expectation(shown, audience, pinned.GetString()));
    }
}

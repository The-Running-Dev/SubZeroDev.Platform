using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.SignIn;

namespace SubZeroDev.Platform.Authoring;

/// <summary>The web page and the routes it calls (design, "The web page's generation"). The routes
/// take the token the page's sign-in obtained, and no other: an AI client's token is refused here, and
/// the page's is refused at the MCP endpoint.</summary>
internal static class WebApi
{
    public const string SignInMethod = "Web";

    private const string Page = "The page's own files, which hold nothing of any member's.";

    public static void Map(WebApplication app, string audience, string issuer)
    {
        // The issuer is named in form-action because signing out posts a form that redirects there.
        var policy = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; "
            + $"form-action 'self' {new Uri(issuer).GetLeftPart(UriPartial.Authority)}";
        MapFile(app, "/", "index.html", "text/html; charset=utf-8", policy);
        MapFile(app, "/app.js", "app.js", "text/javascript; charset=utf-8", policy);
        MapFile(app, "/app.css", "app.css", "text/css; charset=utf-8", policy);
        app.MapPlatformSignIn();

        var api = app.MapGroup("/api");
        api.AddEndpointFilter(async (context, next) =>
            context.HttpContext.RequestServices.GetRequiredService<ICurrentPrincipal>().Current.IsFor(audience)
                ? await next(context).ConfigureAwait(false)
                : Results.StatusCode(StatusCodes.Status401Unauthorized));
        // After it, so a caller with no token of this kind hears 401, which sends the page to sign in.
        api.RequiresPlatformAuthorization(AuthoringPermissions.Use, feature: null);

        api.MapGet("/packs", (ICurrentPrincipal principal, IGameService game, CancellationToken token) =>
            AskAsync(game, principal, "/authoring/packs", [], token));
        api.MapGet("/pack", (string packId, ICurrentPrincipal principal, IGameService game, CancellationToken token) =>
            AskAsync(game, principal, "/authoring/pack", new JsonObject { ["packId"] = packId }, token));
        api.MapPost("/play", (JsonElement body, ICurrentPrincipal principal, IGameService game, CancellationToken token) =>
            Text(body, "operation") is { } operation
            && AuthoringTools.PlayOperations.Contains(operation, StringComparer.Ordinal)
            && body.TryGetProperty("request", out var request)
            && request.ValueKind == JsonValueKind.Object
                ? AskAsync(game, principal, "/v1/" + operation, JsonObject.Create(request)!, token)
                : Task.FromResult(Answer(Reply.Refusal(400, "request_malformed"))));

        api.MapGet("/keys", async (ICurrentPrincipal principal, KeyService keys, CancellationToken token) =>
        {
            var stored = await keys.ListAsync(Members.From(principal.Current), token).ConfigureAwait(false);
            var list = new JsonArray(stored.Select(key => (JsonNode)new JsonObject { ["provider"] = key.Provider }).ToArray());
            return Answer(new Reply(200, new JsonObject { ["available"] = keys.Available, ["keys"] = list }));
        });
        api.MapPut("/keys/{provider}", async (string provider, JsonElement body, ICurrentPrincipal principal, KeyService keys, CancellationToken token) =>
            Text(body, "key") is { } key
                ? Answer(await keys.SetAsync(Members.From(principal.Current), provider, key, token).ConfigureAwait(false))
                : Answer(Reply.Refusal(400, "request_malformed")));
        api.MapDelete("/keys/{provider}", async (string provider, ICurrentPrincipal principal, KeyService keys, CancellationToken token) =>
            Answer(await keys.DeleteAsync(Members.From(principal.Current), provider, token).ConfigureAwait(false)));

        api.MapGet("/runs", async (ICurrentPrincipal principal, AuthoringStore store, RunService runs, CancellationToken token) =>
        {
            var member = Members.From(principal.Current);
            var latest = await store.LatestRunAsync(member, token).ConfigureAwait(false);
            return latest is null
                ? Answer(new Reply(200, []))
                : Answer(await runs.ViewAsync(member, latest.Id, token).ConfigureAwait(false));
        });
        api.MapGet("/runs/{id}", async (string id, ICurrentPrincipal principal, RunService runs, CancellationToken token) =>
            Answer(await runs.ViewAsync(Members.From(principal.Current), id, token).ConfigureAwait(false)));
        api.MapPost("/runs", async (JsonElement body, ICurrentPrincipal principal, RunService runs, CancellationToken token) =>
        {
            Revises? revises = null;
            if (Text(body, "description") is not { } description
                || Text(body, "kind") is not { } kind
                || (body.TryGetProperty("revises", out var shown) && (revises = AuthoringTools.Revision(shown)) is null))
            {
                return Answer(Reply.Refusal(400, "request_malformed"));
            }

            var ownKey = Text(body, "ownKey");
            if (ownKey is not null && !Providers.Known(ownKey))
            {
                return Answer(Reply.Refusal(400, "request_malformed"));
            }

            var request = new RunRequest(description, kind, revises, ownKey);
            return Answer(await runs.StartAsync(Members.From(principal.Current), request, token).ConfigureAwait(false));
        });
        api.MapPost("/runs/{id}/cancel", async (string id, ICurrentPrincipal principal, RunService runs, CancellationToken token) =>
            Answer(await runs.CancelAsync(Members.From(principal.Current), id, token).ConfigureAwait(false)));
        api.MapDelete("/data", async (ICurrentPrincipal principal, AuthoringStore store, CancellationToken token) =>
        {
            await store.DeleteDataAsync(Members.From(principal.Current), token).ConfigureAwait(false);
            return Answer(new Reply(200, []));
        });
        api.MapPost("/runs/{id}/answer", async (string id, JsonElement body, ICurrentPrincipal principal, RunService runs, CancellationToken token) =>
            Text(body, "answer") is { } answer
                ? Answer(await runs.AnswerAsync(Members.From(principal.Current), id, answer, token).ConfigureAwait(false))
                : Answer(Reply.Refusal(400, "request_malformed")));
    }

    /// <summary>Whether a token was issued for this audience.</summary>
    public static bool IsFor(this Principal principal, string audience) =>
        principal.Kind == PrincipalKind.Account
        && principal.Claims is { } claims
        && claims.FindAll("aud").Any(claim => claim.Value == audience);

    private static void MapFile(WebApplication app, string path, string name, string type, string policy)
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("page/" + name)
            ?? throw new InvalidOperationException($"The page file '{name}' is not in the build.");
        using var reader = new StreamReader(stream);
        var text = reader.ReadToEnd();
        app.MapGet(path, (HttpResponse response) =>
        {
            response.Headers.ContentSecurityPolicy = policy;
            response.Headers.XContentTypeOptions = "nosniff";
            response.Headers["Referrer-Policy"] = "no-referrer";
            return Results.Content(text, type);
        }).ExemptFromPlatformAuthorization(Page);
    }

    private static async Task<IResult> AskAsync(
        IGameService game, ICurrentPrincipal principal, string path, JsonObject body, CancellationToken cancellationToken)
    {
        var answer = await game.PostAsync(Members.From(principal.Current), path, body.ToJsonString(), cancellationToken)
            .ConfigureAwait(false);
        return Answer(answer is null ? Reply.Refusal(503, "game_unavailable") : new Reply(answer.Status, answer.Body));
    }

    private static IResult Answer(Reply reply) =>
        Results.Text(reply.Body.ToJsonString(), "application/json", statusCode: reply.Status);

    private static string? Text(JsonElement body, string name) =>
        body.ValueKind == JsonValueKind.Object
        && body.TryGetProperty(name, out var value)
        && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
}

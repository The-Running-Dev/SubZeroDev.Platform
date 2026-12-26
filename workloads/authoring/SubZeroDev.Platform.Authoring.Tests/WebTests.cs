using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Server = SubZeroDev.Platform.Authoring.Tests.McpTests.Server;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>The web page and its routes, over HTTP.</summary>
public sealed class WebTests
{
    [Fact]
    public async Task The_page_is_served_with_its_privacy_notice_and_runs_no_script_of_anyone_elses()
    {
        await using var server = await Server.StartWebAsync();

        var page = await server.Http.GetAsync("/");
        var html = string.Join(' ', (await page.Content.ReadAsStringAsync()).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

        Assert.Equal(HttpStatusCode.OK, page.StatusCode);
        Assert.Contains("sent to Anthropic", html);
        Assert.Contains("sent to OpenAI", html);
        Assert.Contains("within 30 days", html);
        Assert.StartsWith("default-src 'self';", page.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Equal(HttpStatusCode.OK, (await server.Http.GetAsync("/app.js")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await server.Http.GetAsync("/app.css")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await server.Http.PostAsync("/signin/Web/token", null)).StatusCode);
    }

    [Fact]
    public async Task The_page_reads_and_plays_as_the_member_its_token_names()
    {
        await using var server = await Server.StartWebAsync();

        var packs = await Send(server, HttpMethod.Get, "/api/packs", Server.WebAudience);
        var played = await Send(server, HttpMethod.Post, "/api/play", Server.WebAudience,
            new JsonObject { ["operation"] = "create-session", ["request"] = new JsonObject() });
        var other = await Send(server, HttpMethod.Post, "/api/play", Server.WebAudience,
            new JsonObject { ["operation"] = "delete-save", ["request"] = new JsonObject() });
        var none = await Send(server, HttpMethod.Get, "/api/runs", Server.WebAudience);

        Assert.Equal(HttpStatusCode.OK, packs.StatusCode);
        Assert.Equal(HttpStatusCode.OK, played.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, other.StatusCode);
        Assert.Equal("{}", await none.Content.ReadAsStringAsync());
        Assert.Equal(["/authoring/packs", "/v1/create-session"], server.Game.Calls.Select(call => call.Path));
        Assert.All(server.Game.Calls, call => Assert.Equal("member-1", call.Member.Subject));
    }

    [Fact]
    public async Task Without_an_api_key_the_page_is_told_generation_is_off()
    {
        await using var server = await Server.StartWebAsync();

        var started = await Send(server, HttpMethod.Post, "/api/runs", Server.WebAudience,
            new JsonObject { ["description"] = "A lighthouse.", ["kind"] = "story-graph" });

        Assert.Equal(HttpStatusCode.ServiceUnavailable, started.StatusCode);
        Assert.Contains("generation_unavailable", await started.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task With_no_secret_to_keep_them_under_no_member_key_is_taken()
    {
        await using var server = await Server.StartWebAsync();

        var keys = await Send(server, HttpMethod.Get, "/api/keys", Server.WebAudience);
        var put = await Send(server, HttpMethod.Put, "/api/keys/anthropic", Server.WebAudience,
            new JsonObject { ["key"] = "sk-member-0123456789" });

        Assert.Equal("""{"available":false,"keys":[]}""", await keys.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.ServiceUnavailable, put.StatusCode);
    }

    [Fact]
    public async Task Neither_clients_token_is_accepted_where_the_others_is()
    {
        await using var server = await Server.StartWebAsync();

        var assistant = await Send(server, HttpMethod.Get, "/api/packs", null);
        var anonymous = await server.Http.GetAsync("/api/packs");
        var page = await Send(server, HttpMethod.Post, "/mcp", Server.WebAudience, new JsonObject());

        Assert.Equal(HttpStatusCode.Unauthorized, assistant.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, page.StatusCode);
        Assert.Empty(server.Game.Calls);
    }

    [Fact]
    public async Task Without_a_sign_in_configured_there_is_no_page()
    {
        await using var server = await Server.StartAsync();

        Assert.Equal(HttpStatusCode.NotFound, (await server.Http.GetAsync("/")).StatusCode);
    }

    /// <summary>A null audience sends the AI client's token.</summary>
    private static Task<HttpResponseMessage> Send(
        Server server, HttpMethod method, string path, string? audience, JsonObject? body = null)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue(
            "Bearer", audience is null ? server.Token("member-1") : server.Token("member-1", audience));
        request.Content = body is null ? null : JsonContent.Create(body);
        return server.Http.SendAsync(request);
    }
}

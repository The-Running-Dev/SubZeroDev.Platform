using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.Platform.GameEdge.Tests.Support;

namespace SubZeroDev.Platform.GameEdge.Tests;

/// <summary>G3 S6.1 — the credential policy, header by header (<c>10-design.md</c>, <i>Control flow</i>
/// §6). The rows that read the same in both modes are asserted here once and run in each mode's class,
/// on a buffered route and on a configured streaming one; the rows that differ are in the mode classes.
/// The edge runs on real Kestrel throughout: the connection's address is what is being observed, and the
/// in-memory test server has none.</summary>
public abstract class HeaderPolicyContract
{
    /// <summary>The xUnit collection of every test class that starts an edge on a real listener. Hosts
    /// started concurrently on <c>UseKestrel(0)</c> intermittently fall back to the default port 5000 and
    /// fail to bind, so these classes run one after another.</summary>
    public const string RealListener = "Edge on a real listener";

    /// <summary>A buffered route and a streamed one: S6.7 and invariant 104 say the rules are the same
    /// on both paths.</summary>
    public const string Buffered = "/plain/x";

    public const string Streamed = "/stream/x";

    protected const string StreamedPrefix = "/stream";

    /// <summary>Starts an edge in this class's mode, with <see cref="StreamedPrefix"/> a streaming route.
    /// <paramref name="settings"/> adds to its configuration.</summary>
    /// <param name="workloadBaseAddress">Where the fake workload listens.</param>
    /// <param name="settings">Extra configuration, or <see langword="null"/>.</param>
    /// <returns>An edge already listening on loopback.</returns>
    protected abstract WebApplicationFactory<Program> StartEdge(string workloadBaseAddress, Action<IWebHostBuilder>? settings);

    /// <summary>Gives <paramref name="request"/> the credential this mode's edge expects of a caller:
    /// a token the issuer's pinned keys accept in terminate mode, an opaque one in pass-through.</summary>
    /// <param name="request">The request about to be sent.</param>
    protected abstract void Authenticate(HttpRequestMessage request);

    /// <summary>Asserts what the workload saw of the handoff header after a caller sent its own.</summary>
    /// <param name="forwarded">What the workload received.</param>
    protected abstract void AssertHandoff(RecordedRequest forwarded);

    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task Authorization_is_never_forwarded(string path)
    {
        var seen = await ExchangeAsync(path, request =>
        {
            Authenticate(request);
            request.Headers.TryAddWithoutValidation("Proxy-Authorization", "Basic cHJveHk6c2VjcmV0");
        });

        Assert.DoesNotContain("Authorization", seen.Request.Headers.Keys);
        Assert.DoesNotContain("Proxy-Authorization", seen.Request.Headers.Keys);
    }

    /// <summary>G4 S5 — a start's <c>Idempotency-Key</c> reaches the workload verbatim in both modes: it
    /// names a request, not a caller, and a retry the edge dropped it from would count twice.</summary>
    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task An_idempotency_key_crosses_verbatim(string path)
    {
        var seen = await ExchangeAsync(path, request =>
        {
            Authenticate(request);
            request.Headers.TryAddWithoutValidation("Idempotency-Key", "start-0001 ~retry");
        });

        Assert.Equal(["start-0001 ~retry"], seen.Request.Headers["Idempotency-Key"]);
    }

    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task A_handoff_header_the_caller_sends_is_stripped(string path)
    {
        var seen = await ExchangeAsync(path, request =>
        {
            Authenticate(request);
            request.Headers.TryAddWithoutValidation("SubZeroDev-Principal-Assertion", "caller.forged.value");
        });

        AssertHandoff(seen.Request);
    }

    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task Hop_by_hop_headers_and_the_headers_a_Connection_names_are_stripped(string path)
    {
        var seen = await ExchangeAsync(path, request =>
        {
            Authenticate(request);
            request.Headers.TryAddWithoutValidation("Connection", "X-Private-Hop");
            request.Headers.TryAddWithoutValidation("X-Private-Hop", "secret");
            request.Headers.TryAddWithoutValidation("Keep-Alive", "timeout=5");
            request.Headers.TryAddWithoutValidation("TE", "trailers");
            request.Headers.TryAddWithoutValidation("Upgrade", "websocket");
        });

        foreach (var name in new[] { "X-Private-Hop", "Keep-Alive", "TE", "Upgrade" })
        {
            Assert.DoesNotContain(name, seen.Request.Headers.Keys);
        }
    }

    /// <summary>S6.5 — a caller's own forwarding headers never reach the workload. It sees the edge's
    /// connection values.</summary>
    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task Forwarding_headers_a_caller_sends_are_replaced_by_the_connections_own(string path)
    {
        var seen = await ExchangeAsync(path, ForgedForwarding);

        var forwardedFor = Assert.Single(seen.Request.Headers["X-Forwarded-For"]);
        Assert.True(IPAddress.TryParse(forwardedFor, out var address) && IPAddress.IsLoopback(address!), forwardedFor);
        Assert.Equal(["http"], seen.Request.Headers["X-Forwarded-Proto"]);
        Assert.Equal([seen.EdgeAuthority], seen.Request.Headers["X-Forwarded-Host"]);
        Assert.DoesNotContain("Forwarded", seen.Request.Headers.Keys);
    }

    /// <summary>S6.5 — a proxy the operator lists has already seen the real client, so its values are
    /// the ones the workload sees. <c>Forwarded</c> still never passes.</summary>
    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task A_listed_proxys_forwarding_headers_replace_the_connections(string path)
    {
        var seen = await ExchangeAsync(path, ForgedForwarding, settings: builder =>
        {
            builder.UseSetting("GameEdge:TrustedProxies:0", "127.0.0.1");
            builder.UseSetting("GameEdge:TrustedProxies:1", "::1");
        });

        Assert.Equal(["203.0.113.7"], seen.Request.Headers["X-Forwarded-For"]);
        Assert.Equal(["https"], seen.Request.Headers["X-Forwarded-Proto"]);
        Assert.Equal(["game.example"], seen.Request.Headers["X-Forwarded-Host"]);
        Assert.DoesNotContain("Forwarded", seen.Request.Headers.Keys);
    }

    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task A_listed_proxy_that_is_not_the_connection_is_not_trusted(string path)
    {
        var seen = await ExchangeAsync(path, ForgedForwarding, settings: builder =>
            builder.UseSetting("GameEdge:TrustedProxies:0", "10.9.9.9"));

        var forwardedFor = Assert.Single(seen.Request.Headers["X-Forwarded-For"]);
        Assert.NotEqual("203.0.113.7", forwardedFor);
        Assert.Equal(["http"], seen.Request.Headers["X-Forwarded-Proto"]);
    }

    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task Location_on_a_redirect_reaches_the_caller_verbatim_and_is_not_followed(string path)
    {
        const string Destination = "https://elsewhere.example/a%20b?c=d&e=%2F#f";
        var seen = await ExchangeAsync(path, Authenticate, script: context =>
        {
            context.Response.StatusCode = StatusCodes.Status302Found;
            context.Response.Headers.Location = Destination;
            return Task.CompletedTask;
        });

        Assert.Equal(HttpStatusCode.Found, seen.Status);
        Assert.Equal([Destination], seen.Response["Location"]);
        Assert.Single(seen.Workload.Requests);
    }

    [Theory]
    [InlineData(Buffered)]
    [InlineData(Streamed)]
    public async Task Cache_Control_and_Vary_reach_the_caller_unchanged(string path)
    {
        var seen = await ExchangeAsync(path, Authenticate, script: context =>
        {
            context.Response.Headers.CacheControl = "private, max-age=0, must-revalidate";
            context.Response.Headers.Append("Vary", new Microsoft.Extensions.Primitives.StringValues(["Accept-Language", "Origin"]));
            return Task.CompletedTask;
        });

        Assert.Equal(["private, max-age=0, must-revalidate"], seen.Response["Cache-Control"]);
        Assert.Equal(["Accept-Language", "Origin"], seen.Response["Vary"]);
    }

    /// <summary>An answer with no body leaves the caller's connection open for its next request. Kestrel
    /// refuses any write to a <c>204</c>, <c>205</c> or <c>304</c>, even an empty one, and the edge once
    /// made that write: the status reached the caller, then the edge dropped the connection, and a
    /// keep-alive caller's next request on it hung up. Every CORS preflight is a <c>204</c>, so the
    /// write after one was what failed. HttpClient quietly retries a request a reused connection loses,
    /// so this speaks HTTP over one socket itself.</summary>
    [Theory]
    [InlineData(Buffered, 204)]
    [InlineData(Buffered, 205)]
    [InlineData(Buffered, 304)]
    [InlineData(Streamed, 204)]
    [InlineData(Streamed, 205)]
    [InlineData(Streamed, 304)]
    public async Task A_bodyless_answer_keeps_the_connection_for_the_next_request(string path, int status)
    {
        await using var workload = await FakeWorkload.StartAsync();
        workload.Script = async context =>
        {
            if (context.Request.Query.ContainsKey("first"))
            {
                context.Response.StatusCode = status;
                return;
            }

            await context.Response.WriteAsync("second", context.RequestAborted);
        };

        await using var edge = StartEdge(workload.BaseAddress, settings: null);
        var address = new Uri(edge.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        using var socket = new System.Net.Sockets.TcpClient();
        await socket.ConnectAsync(address.Host, address.Port, timeout.Token);
        var stream = socket.GetStream();
        var reader = new RawHttpReader(stream);

        await stream.WriteAsync(RawRequest(address, $"{path}?first"), timeout.Token);
        var (first, _) = await reader.ReadAsync(timeout.Token);
        Assert.Equal(status, first);

        await stream.WriteAsync(RawRequest(address, $"{path}?second"), timeout.Token);
        var (second, body) = await reader.ReadAsync(timeout.Token);
        Assert.Equal(200, second);
        Assert.Equal("second", body);
        Assert.Equal(2, workload.Requests.Count);
    }

    /// <summary>A <c>GET</c> carrying this mode's credential, as HTTP/1.1 bytes on a kept-alive connection.</summary>
    private byte[] RawRequest(Uri edge, string pathAndQuery)
    {
        using var shaped = new HttpRequestMessage(HttpMethod.Get, pathAndQuery);
        Authenticate(shaped);

        var text = new System.Text.StringBuilder()
            .Append("GET ").Append(pathAndQuery).Append(" HTTP/1.1\r\n")
            .Append("Host: ").Append(edge.Authority).Append("\r\n");
        foreach (var header in shaped.Headers.NonValidated)
        {
            foreach (var value in header.Value)
            {
                text.Append(header.Key).Append(": ").Append(value).Append("\r\n");
            }
        }

        return System.Text.Encoding.ASCII.GetBytes(text.Append("\r\n").ToString());
    }

    /// <summary>Reads HTTP/1.1 answers off one connection: the status, then a body framed by
    /// <c>Content-Length</c> or chunked encoding, or none for a status that has none.</summary>
    private sealed class RawHttpReader(Stream stream)
    {
        private readonly List<byte> _buffered = [];

        public async Task<(int Status, string Body)> ReadAsync(CancellationToken cancellation)
        {
            var head = System.Text.Encoding.ASCII.GetString(await ReadUntilAsync("\r\n\r\n"u8.ToArray(), cancellation));
            var lines = head.Split("\r\n");
            var status = int.Parse(lines[0].Split(' ')[1], System.Globalization.CultureInfo.InvariantCulture);
            var headers = lines.Skip(1)
                .Where(line => line.Contains(':', StringComparison.Ordinal))
                .ToLookup(line => line[..line.IndexOf(':', StringComparison.Ordinal)].Trim(), line => line[(line.IndexOf(':', StringComparison.Ordinal) + 1)..].Trim(), StringComparer.OrdinalIgnoreCase);

            if (status is 204 or 205 or 304 || (status is >= 100 and < 200))
            {
                return (status, string.Empty);
            }

            if (headers["Transfer-Encoding"].Any(value => value.Contains("chunked", StringComparison.OrdinalIgnoreCase)))
            {
                var body = new List<byte>();
                while (true)
                {
                    var sizeLine = System.Text.Encoding.ASCII.GetString(await ReadUntilAsync("\r\n"u8.ToArray(), cancellation)).Trim();
                    var size = Convert.ToInt32(sizeLine.Split(';')[0], 16);
                    if (size == 0)
                    {
                        await ReadUntilAsync("\r\n"u8.ToArray(), cancellation);
                        return (status, System.Text.Encoding.UTF8.GetString(body.ToArray()));
                    }

                    body.AddRange(await ReadExactlyAsync(size, cancellation));
                    await ReadExactlyAsync(2, cancellation);
                }
            }

            var length = headers["Content-Length"].Select(value => int.Parse(value, System.Globalization.CultureInfo.InvariantCulture)).FirstOrDefault();
            return (status, System.Text.Encoding.UTF8.GetString(await ReadExactlyAsync(length, cancellation)));
        }

        private async Task<byte[]> ReadUntilAsync(byte[] terminator, CancellationToken cancellation)
        {
            while (true)
            {
                var at = IndexOf(terminator);
                if (at >= 0)
                {
                    var taken = _buffered.GetRange(0, at).ToArray();
                    _buffered.RemoveRange(0, at + terminator.Length);
                    return taken;
                }

                await FillAsync(cancellation);
            }
        }

        private async Task<byte[]> ReadExactlyAsync(int count, CancellationToken cancellation)
        {
            while (_buffered.Count < count)
            {
                await FillAsync(cancellation);
            }

            var taken = _buffered.GetRange(0, count).ToArray();
            _buffered.RemoveRange(0, count);
            return taken;
        }

        private async Task FillAsync(CancellationToken cancellation)
        {
            var chunk = new byte[4096];
            var read = await stream.ReadAsync(chunk, cancellation);
            if (read == 0)
            {
                throw new IOException("The edge closed the connection before its answer was complete.");
            }

            _buffered.AddRange(chunk.AsSpan(0, read).ToArray());
        }

        private int IndexOf(byte[] terminator)
        {
            for (var start = 0; start + terminator.Length <= _buffered.Count; start++)
            {
                var match = true;
                for (var offset = 0; offset < terminator.Length && match; offset++)
                {
                    match = _buffered[start + offset] == terminator[offset];
                }

                if (match)
                {
                    return start;
                }
            }

            return -1;
        }
    }

    /// <summary>A credentialed request carrying forwarding headers a caller has no business sending.</summary>
    protected void ForgedForwarding(HttpRequestMessage request)
    {
        Authenticate(request);
        request.Headers.TryAddWithoutValidation("X-Forwarded-For", "203.0.113.7");
        request.Headers.TryAddWithoutValidation("X-Forwarded-Proto", "https");
        request.Headers.TryAddWithoutValidation("X-Forwarded-Host", "game.example");
        request.Headers.TryAddWithoutValidation("Forwarded", "for=203.0.113.7;proto=https;host=game.example");
    }

    /// <summary>Sends one request through a fresh edge to a fresh workload and returns what each side
    /// saw. The body is read to its end, so a streamed route has finished by the time this returns.</summary>
    /// <param name="path">The request path.</param>
    /// <param name="shape">Adds the headers under test to the request.</param>
    /// <param name="script">What the workload answers; <see langword="null"/> is an empty <c>200</c>.</param>
    /// <param name="settings">Extra edge configuration.</param>
    /// <param name="method">The request method; <c>GET</c> by default.</param>
    protected async Task<Seen> ExchangeAsync(
        string path,
        Action<HttpRequestMessage> shape,
        Func<HttpContext, Task>? script = null,
        Action<IWebHostBuilder>? settings = null,
        HttpMethod? method = null)
    {
        await using var workload = await FakeWorkload.StartAsync();
        workload.Script = script ?? (_ => Task.CompletedTask);

        await using var edge = StartEdge(workload.BaseAddress, settings);
        var address = new Uri(edge.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());

        // No redirect following and no cookie jar: the caller under test is the edge's, not a browser.
        using var client = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false })
        {
            BaseAddress = address,
            Timeout = TimeSpan.FromSeconds(30),
        };

        using var request = new HttpRequestMessage(method ?? HttpMethod.Get, path);
        shape(request);

        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        await response.Content.ReadAsByteArrayAsync();

        var headers = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase);
        foreach (var header in response.Headers.NonValidated.Concat(response.Content.Headers.NonValidated))
        {
            headers[header.Key] = header.Value.ToArray();
        }

        return new Seen(response.StatusCode, headers, workload.Requests.LastOrDefault()!, address.Authority, workload);
    }

    /// <summary>What an exchange showed on each side.</summary>
    /// <param name="Status">The status the caller received.</param>
    /// <param name="Response">The headers the caller received, each with every value.</param>
    /// <param name="Request">The last request the workload received.</param>
    /// <param name="EdgeAuthority">The host and port the caller addressed.</param>
    /// <param name="Workload">The workload, for the count of requests it received.</param>
    protected sealed record Seen(
        HttpStatusCode Status,
        IReadOnlyDictionary<string, string[]> Response,
        RecordedRequest Request,
        string EdgeAuthority,
        FakeWorkload Workload);
}

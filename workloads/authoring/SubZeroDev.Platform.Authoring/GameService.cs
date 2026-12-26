using System.Buffers;
using System.Buffers.Text;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace SubZeroDev.Platform.Authoring;

/// <summary>The member a request is for. The tenant and the account together key every record.</summary>
internal sealed record Member(string Tenant, string Issuer, string Subject);

/// <summary>One answer from game-service.</summary>
internal sealed record GameAnswer(int Status, JsonObject Body)
{
    public string? Code => Body["code"]?.GetValue<string>();
}

/// <summary>game-service's authoring routes. A null answer means no answer was read: whether the
/// request took effect is unknown.</summary>
internal interface IGameService
{
    Task<GameAnswer?> PostAsync(Member member, string path, string body, CancellationToken cancellationToken);
}

/// <summary>Signs each request as the authoring authority. The member comes from the caller, which
/// takes it from a signed-in principal and never from a request body.</summary>
internal sealed class SignedGameService : IGameService, IDisposable
{
    public const string HeaderName = "SubZeroDev-Principal-Assertion";

    private const string P256Oid = "1.2.840.10045.3.1.7";

    private readonly HttpClient http;
    private readonly GameServiceOptions options;
    private readonly TimeProvider time;
    private readonly ECDsa key = ECDsa.Create();
    private readonly string header;
    private readonly Lock signing = new();

    public SignedGameService(HttpClient http, GameServiceOptions options, TimeProvider time)
    {
        this.http = http;
        this.options = options;
        this.time = time;
        try
        {
            key.ImportFromPem(File.ReadAllText(options.SigningKeyPath));
            var parameters = key.ExportParameters(includePrivateParameters: true);
            CryptographicOperations.ZeroMemory(parameters.D);
            if (parameters.Curve.Oid.Value != P256Oid)
            {
                throw new CryptographicException();
            }
        }
        catch (Exception thrown) when (thrown is IOException or UnauthorizedAccessException
            or ArgumentException or CryptographicException or NotSupportedException)
        {
            key.Dispose();
            throw new InvalidOperationException(
                "'Authoring:GameService:SigningKeyPath' must name a readable PEM file holding a P-256 private key.");
        }

        header = Encode(writer =>
        {
            writer.WriteString("alg", "ES256");
            writer.WriteString("kid", options.KeyId);
            writer.WriteString("typ", "szd-principal+jwt");
        });
    }

    public async Task<GameAnswer?> PostAsync(Member member, string path, string body, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(options.BaseAddress!, path))
        {
            Content = new StringContent(body, Encoding.UTF8, new MediaTypeHeaderValue("application/json")),
        };
        request.Headers.Add(HeaderName, Sign(member, "POST", path));

        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(options.Timeout);
        try
        {
            using var response = await http.SendAsync(request, limit.Token).ConfigureAwait(false);
            var text = await response.Content.ReadAsStringAsync(limit.Token).ConfigureAwait(false);
            return JsonNode.Parse(text) is JsonObject answer ? new GameAnswer((int)response.StatusCode, answer) : null;
        }
        catch (Exception thrown) when (thrown is HttpRequestException or IOException or JsonException
            || (thrown is OperationCanceledException && !cancellationToken.IsCancellationRequested))
        {
            return null;
        }
    }

    private string Sign(Member member, string method, string pathAndQuery)
    {
        var issuedAt = time.GetUtcNow().ToUnixTimeSeconds();
        var payload = Encode(writer =>
        {
            writer.WriteString("iss", options.Issuer);
            writer.WriteString("aud", options.Audience);
            writer.WriteString("pis", member.Issuer);
            writer.WriteString("psub", member.Subject);
            writer.WriteString("pkind", "Account");
            writer.WriteString("tid", member.Tenant);
            writer.WriteString("htm", method);
            writer.WriteString("htu", pathAndQuery);
            writer.WriteString("rid", RandomNumberGenerator.GetHexString(32, lowercase: true));
            writer.WriteNumber("iat", issuedAt);
            writer.WriteNumber("exp", issuedAt + (long)options.AssertionLifetime.TotalSeconds);
        });

        var input = header + "." + payload;
        byte[] signature;
        lock (signing)
        {
            signature = key.SignData(Encoding.ASCII.GetBytes(input), HashAlgorithmName.SHA256);
        }

        return input + "." + Base64Url.EncodeToString(signature);
    }

    private static string Encode(Action<Utf8JsonWriter> members)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            members(writer);
            writer.WriteEndObject();
        }

        return Base64Url.EncodeToString(buffer.WrittenSpan);
    }

    public void Dispose() => key.Dispose();
}

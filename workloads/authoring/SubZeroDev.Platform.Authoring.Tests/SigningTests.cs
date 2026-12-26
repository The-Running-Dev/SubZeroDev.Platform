using System.Buffers.Text;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>What game-service verifies: an assertion for this member and this one request.</summary>
public sealed class SigningTests
{
    private sealed class Capture : HttpMessageHandler
    {
        public HttpRequestMessage? Request { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Request = request;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}") });
        }
    }

    [Fact]
    public async Task The_assertion_names_the_member_tenant_and_request_and_verifies()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var file = Path.GetTempFileName();
        await File.WriteAllTextAsync(file, key.ExportPkcs8PrivateKeyPem());
        var capture = new Capture();
        var options = new GameServiceOptions
        {
            BaseAddress = new Uri("http://game.test"), Issuer = "authoring", Audience = "game", KeyId = "k1",
            SigningKeyPath = file,
        };
        using var game = new SignedGameService(new HttpClient(capture), options, TimeProvider.System);

        await game.PostAsync(new Member("tenant-1", "https://issuer.test", "author-1"), "/authoring/packs", "{}", CancellationToken.None);
        File.Delete(file);

        var parts = capture.Request!.Headers.GetValues(SignedGameService.HeaderName).Single().Split('.');
        Assert.True(key.VerifyData(
            Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]), Base64Url.DecodeFromChars(parts[2]), HashAlgorithmName.SHA256));
        var claims = JsonNode.Parse(Base64Url.DecodeFromChars(parts[1]))!;
        Assert.Equal("author-1", claims["psub"]!.GetValue<string>());
        Assert.Equal("tenant-1", claims["tid"]!.GetValue<string>());
        Assert.Equal("/authoring/packs", claims["htu"]!.GetValue<string>());
        Assert.Equal(30, claims["exp"]!.GetValue<long>() - claims["iat"]!.GetValue<long>());
    }
}

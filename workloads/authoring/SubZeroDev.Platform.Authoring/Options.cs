namespace SubZeroDev.Platform.Authoring;

/// <summary>How the service reaches game-service and signs as the authoring authority
/// (<c>design/ai-authoring/20-contract.md</c>, S1 and S5).</summary>
internal sealed class GameServiceOptions
{
    public Uri? BaseAddress { get; set; }

    public string Issuer { get; set; } = "";

    public string Audience { get; set; } = "";

    /// <summary>Names the public key game-service holds as <c>&lt;key id&gt;.pem</c>.</summary>
    public string KeyId { get; set; } = "";

    /// <summary>A PEM file holding the P-256 private key.</summary>
    public string SigningKeyPath { get; set; } = "";

    public TimeSpan AssertionLifetime { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Longer than a check can queue and run.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(220);

    /// <summary>Every missing setting, each naming its full key.</summary>
    public IReadOnlyList<string> Validate()
    {
        var errors = new List<string>();
        if (BaseAddress is not { IsAbsoluteUri: true })
        {
            errors.Add("'Authoring:GameService:BaseAddress' must be an absolute URI.");
        }

        foreach (var (name, value) in new[]
        {
            (nameof(Issuer), Issuer), (nameof(Audience), Audience), (nameof(KeyId), KeyId),
            (nameof(SigningKeyPath), SigningKeyPath),
        })
        {
            if (string.IsNullOrWhiteSpace(value))
            {
                errors.Add($"'Authoring:GameService:{name}' is required.");
            }
        }

        return errors;
    }
}

/// <summary>What one member may ask for in an hour, on either route (design, "Limits for
/// everyone").</summary>
internal sealed class HourlyLimits
{
    public int Checks { get; set; } = 30;

    public int Publishes { get; set; } = 10;

    /// <summary>Calls that mint ids, each for up to <see cref="CandidateService.MaxMint"/>.</summary>
    public int IdRequests { get; set; } = 60;
}

/// <summary>Where the MCP server is reached from outside, as an AI client is told it.</summary>
internal sealed class McpServerSettings
{
    public Uri? PublicUrl { get; set; }
}

/// <summary>What candidates may take (design, "Keeping checks away from play").</summary>
internal sealed class CandidateOptions
{
    public int PerMember { get; set; } = 20;

    public long PerMemberBytes { get; set; } = 20L * 1024 * 1024;

    public long TotalBytes { get; set; } = 500L * 1024 * 1024;

    public TimeSpan Lifetime { get; set; } = TimeSpan.FromDays(30);
}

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

    /// <summary>Generation runs started.</summary>
    public int Runs { get; set; } = 5;
}

/// <summary>A model's list price, in dollars per million tokens. A model with none cannot be
/// called.</summary>
internal sealed class ModelPrice
{
    public decimal Input { get; set; }

    public decimal Output { get; set; }
}

/// <summary>Generation the platform pays for (design, "Money").</summary>
internal sealed class GenerationOptions
{
    /// <summary>A file holding the owner's API key. Without one there is no generation.</summary>
    public string AnthropicApiKeyPath { get; set; } = "";

    public string Model { get; set; } = "claude-sonnet-5-6";

    /// <summary>The output limit, which includes thinking.</summary>
    public int MaxTokens { get; set; } = 64_000;

    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromMinutes(20);

    public Dictionary<string, ModelPrice> Prices { get; set; } = new(StringComparer.Ordinal)
    {
        ["claude-sonnet-5-6"] = new ModelPrice { Input = 2, Output = 10 },
    };

    public decimal MemberMonthlyDollars { get; set; } = 10;

    public decimal TotalMonthlyDollars { get; set; } = 50;

    /// <summary>The platform owner, who has no per-member cap and counts toward the total.</summary>
    public string OwnerIssuer { get; set; } = "";

    public string OwnerSubject { get; set; } = "";

    public bool IsOwner(Member member) => member.Issuer == OwnerIssuer && member.Subject == OwnerSubject;
}

/// <summary>Members' own keys (design, "Members' own keys").</summary>
internal sealed class MemberKeyOptions
{
    /// <summary>A file holding the secret keys are encrypted under, at least 32 bytes. Without one no
    /// member key is taken.</summary>
    public string SecretPath { get; set; } = "";

    /// <summary>The model a member's OpenAI key is used with.</summary>
    public string OpenAiModel { get; set; } = "gpt-6.1-terra";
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

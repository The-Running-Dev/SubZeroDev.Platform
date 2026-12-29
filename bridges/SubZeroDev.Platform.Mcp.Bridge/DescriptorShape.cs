// Copied from SubZeroDev.MCP.Server at commit 1e9e10d, where it is internal. See vendor/README.md.
using System.Text.Json;
using System.Text.RegularExpressions;

namespace SubZeroDev.Platform.Mcp.Bridge;

// The shape of contract/schema/v1/provider.schema.json. The profile of the tool schemas is checked
// separately.
internal static partial class DescriptorShape
{
    public static bool Descriptor(JsonElement descriptor) =>
        Object(descriptor, ["contractVersion", "provider", "tools"], new()
        {
            ["contractVersion"] = v => Is(v, "1.0"),
            ["provider"] = provider => Object(provider, ["id", "title"], new()
            {
                ["id"] = v => Matches(v, Id()),
                ["title"] = Filled,
            }),
            ["tools"] = v => Array(v, Tool),
        });

    private static bool Tool(JsonElement tool) =>
        Object(tool, ["name", "title", "description", "inputSchema", "outputSchema", "effect", "permission", "output", "limits"], new()
        {
            ["name"] = v => Matches(v, Name()),
            ["title"] = Filled,
            ["description"] = Filled,
            ["inputSchema"] = _ => true,
            ["outputSchema"] = _ => true,
            ["effect"] = v => Is(v, "read") || Is(v, "write"),
            ["permission"] = v => Matches(v, Permission()),
            ["output"] = output => Object(output, ["untrusted"], new()
            {
                ["untrusted"] = v => v.ValueKind is JsonValueKind.True or JsonValueKind.False,
            }),
            ["limits"] = limits => Object(limits, ["timeoutMs", "maxResultBytes"], new()
            {
                ["timeoutMs"] = Positive,
                ["maxResultBytes"] = Positive,
            }),
        });

    // 1.0 and 1e3 are integers, and a bound past the range of a long is as good as no bound.
    public static long Integer(JsonElement value) => (long)Math.Min(value.GetDouble(), long.MaxValue / 2);

    private static bool Positive(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number)
        && double.IsInteger(number) && number >= 1;

    private static bool Object(JsonElement value, string[] required, Dictionary<string, Func<JsonElement, bool>> members) =>
        value.ValueKind == JsonValueKind.Object
        && required.All(name => value.TryGetProperty(name, out _))
        && value.EnumerateObject().All(member =>
            Known(member, members) is { } check && check(member.Value));

    // A name holding a lone surrogate cannot be read, and is no known member.
    private static Func<JsonElement, bool>? Known(JsonProperty member, Dictionary<string, Func<JsonElement, bool>> members)
    {
        try
        {
            return members.GetValueOrDefault(member.Name);
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    private static bool Array(JsonElement value, Func<JsonElement, bool> item, int least = 0, bool unique = false) =>
        value.ValueKind == JsonValueKind.Array
        && value.GetArrayLength() >= least
        && value.EnumerateArray().All(item)
        && (!unique || value.EnumerateArray().Select(v => v.GetString()).Distinct(StringComparer.Ordinal).Count()
            == value.GetArrayLength());

    private static bool Is(JsonElement value, string text) =>
        value.ValueKind == JsonValueKind.String && value.ValueEquals(text);

    private static bool Filled(JsonElement value) =>
        value.ValueKind == JsonValueKind.String && value.GetRawText().Length > 2;

    private static bool Matches(JsonElement value, Regex pattern)
    {
        try
        {
            return value.ValueKind == JsonValueKind.String && pattern.IsMatch(value.GetString()!);
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    [GeneratedRegex(@"^[a-z][a-z0-9-]{0,63}(?![\s\S])")]
    private static partial Regex Id();

    [GeneratedRegex(@"^(?!.*__)[a-z][a-z0-9_]{0,63}(?![\s\S])")]
    private static partial Regex Name();

    [GeneratedRegex(@"^[!-~]{1,128}(?![\s\S])")]
    private static partial Regex Permission();
}

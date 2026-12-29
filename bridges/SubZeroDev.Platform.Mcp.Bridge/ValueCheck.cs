// Copied from SubZeroDev.MCP.Server at commit 1e9e10d, where it is internal. See vendor/README.md.
using System.Text.Json;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.Platform.Mcp.Bridge;

// Checks a value against a schema that is inside the profile. Nothing is coerced and no default is
// applied. Every keyword of the profile is covered here, so no other validator is needed.
internal static class ValueCheck
{
    private const int MaxPaths = 16;
    private const double MaxSafeInteger = 9007199254740991;

    // Where the value fails, as the JSON Pointers of contract/spec/requests.md, or null when it is
    // valid. The list is empty when there are no paths to send.
    public static IReadOnlyList<string>? Failures(JsonElement schema, JsonElement value)
    {
        if (!Representable(value))
        {
            return [];
        }

        var failed = new HashSet<string>(StringComparer.Ordinal);
        Collect(schema, value, "", failed);
        if (failed.Count == 0)
        {
            return null;
        }

        return failed.Count > MaxPaths ? [] : [.. failed.Order(StringComparer.Ordinal)];
    }

    // Whether a value has a canonical form at all.
    public static bool Representable(JsonElement value)
    {
        try
        {
            CanonicalJson.Canonicalize(value);
            return true;
        }
        catch (ArgumentException)
        {
            return false;
        }
    }

    private static string Step(string path, string name) =>
        $"{path}/{name.Replace("~", "~0", StringComparison.Ordinal).Replace("/", "~1", StringComparison.Ordinal)}";

    // Adds the paths where a value fails, and stops once there are too many to send.
    private static void Collect(JsonElement schema, JsonElement value, string path, HashSet<string> failed)
    {
        if (!Fits(schema, value))
        {
            failed.Add(path);
        }

        if (value.ValueKind == JsonValueKind.Array && schema.TryGetProperty("items", out var items))
        {
            var index = 0;
            foreach (var item in value.EnumerateArray())
            {
                if (failed.Count > MaxPaths)
                {
                    return;
                }

                Collect(items, item, $"{path}/{index++}", failed);
            }
        }
        else if (value.ValueKind == JsonValueKind.Object)
        {
            var declared = schema.TryGetProperty("properties", out var properties);

            // A member that is not allowed is answered with the object that holds it, so that no path
            // holds a name the caller chose.
            if (schema.TryGetProperty("additionalProperties", out var more) && more.ValueKind == JsonValueKind.False
                && value.EnumerateObject().Any(member => !declared || !properties.TryGetProperty(member.Name, out _)))
            {
                failed.Add(path);
            }

            if (schema.TryGetProperty("required", out var required))
            {
                foreach (var name in required.EnumerateArray().Select(name => name.GetString()!))
                {
                    if (failed.Count > MaxPaths)
                    {
                        return;
                    }

                    if (!value.TryGetProperty(name, out _))
                    {
                        failed.Add(Step(path, name));
                    }
                }
            }

            if (!declared)
            {
                return;
            }

            foreach (var property in properties.EnumerateObject())
            {
                if (failed.Count > MaxPaths)
                {
                    return;
                }

                if (value.TryGetProperty(property.Name, out var child))
                {
                    Collect(property.Value, child, Step(path, property.Name), failed);
                }
            }
        }
    }

    private static bool IsType(string type, JsonElement value) => type switch
    {
        "object" => value.ValueKind == JsonValueKind.Object,
        "array" => value.ValueKind == JsonValueKind.Array,
        "string" => value.ValueKind == JsonValueKind.String,
        "number" => value.ValueKind == JsonValueKind.Number,
        "integer" => value.ValueKind == JsonValueKind.Number && double.IsInteger(value.GetDouble()),
        "boolean" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
        "null" => value.ValueKind == JsonValueKind.Null,
        _ => false,
    };

    private static bool Within(double size, JsonElement schema, string least, string most) =>
        (!schema.TryGetProperty(least, out var low) || size >= low.GetDouble())
        && (!schema.TryGetProperty(most, out var high) || size <= high.GetDouble());

    // Whether a value passes the keywords that concern it and not its members.
    private static bool Fits(JsonElement schema, JsonElement value)
    {
        List<string> types = [];
        if (schema.TryGetProperty("type", out var type))
        {
            types = type.ValueKind == JsonValueKind.Array
                ? [.. type.EnumerateArray().Select(t => t.GetString()!)]
                : [type.GetString()!];
            if (!types.Any(t => IsType(t, value)))
            {
                return false;
            }
        }

        // Canonical forms make 1 and 1.0 the same value and keep 1 and "1" apart.
        if (schema.TryGetProperty("enum", out var choices)
            && !choices.EnumerateArray().Any(choice => Same(choice, value)))
        {
            return false;
        }

        if (schema.TryGetProperty("const", out var constant) && !Same(constant, value))
        {
            return false;
        }

        switch (value.ValueKind)
        {
            case JsonValueKind.String:
                return Within(value.GetString()!.EnumerateRunes().Count(), schema, "minLength", "maxLength");
            case JsonValueKind.Array:
                return Within(value.GetArrayLength(), schema, "minItems", "maxItems");
            case JsonValueKind.Number:
                var number = value.GetDouble();

                // The one rule of contract/spec/schema-profile.md that JSON Schema does not state.
                if (types.Contains("integer")
                    && !(double.IsInteger(number) && Math.Abs(number) <= MaxSafeInteger))
                {
                    return false;
                }

                return Within(number, schema, "minimum", "maximum");
            default:
                return true;
        }
    }

    private static bool Same(JsonElement choice, JsonElement value) =>
        choice.ValueKind == value.ValueKind
        && (value.ValueKind is not (JsonValueKind.String or JsonValueKind.Number)
            || CanonicalJson.Canonicalize(choice) == CanonicalJson.Canonicalize(value));
}

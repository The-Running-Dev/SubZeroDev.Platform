using System.Text.Json;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Mcp.Bridge;

internal sealed record ContractTool(ToolDefinition Definition, JsonElement InputSchema, JsonElement OutputSchema, ToolHandler Handler);

// A provider that passed every check, with its descriptor copied so that disposing what was passed in
// changes nothing that is served. The checks are the ones a contract server makes before it starts.
internal sealed record ContractTools(string ProviderId, IReadOnlyDictionary<ToolName, ContractTool> Tools)
{
    public static ContractTools Load(
        Provider provider,
        IReadOnlyCollection<string> allowWrites,
        IReadOnlyDictionary<string, FeatureName> requiredFeatures)
    {
        var descriptor = provider.Descriptor;
        if (!ValueCheck.Representable(descriptor) || !DescriptorShape.Descriptor(descriptor))
        {
            throw new ArgumentException("The provider's descriptor is not a contract 1.0 descriptor.", nameof(provider));
        }

        var tools = new Dictionary<ToolName, ContractTool>();
        var writes = new HashSet<string>(StringComparer.Ordinal);
        foreach (var tool in descriptor.GetProperty("tools").EnumerateArray())
        {
            var name = tool.GetProperty("name").GetString()!;
            var input = Schema(tool, name, "inputSchema");
            var output = Schema(tool, name, "outputSchema");
            if (!provider.Handlers.TryGetValue(name, out var handler))
            {
                throw new ArgumentException($"Tool '{name}' has no handler.", nameof(provider));
            }

            var writing = tool.GetProperty("effect").GetString() == "write";
            var limits = tool.GetProperty("limits");
            var definition = new ToolDefinition(
                new ToolName(name),
                tool.GetProperty("description").GetString()!,
                input,
                new PermissionName(tool.GetProperty("permission").GetString()!),
                requiredFeatures.TryGetValue(name, out var feature) ? feature : null)
            {
                Title = tool.GetProperty("title").GetString(),
                OutputSchema = output,
                Effect = writing ? ToolEffect.Write : ToolEffect.Read,
                Limits = new ToolLimits(
                    TimeSpan.FromMilliseconds(Math.Min(DescriptorShape.Integer(limits.GetProperty("timeoutMs")), int.MaxValue)),
                    DescriptorShape.Integer(limits.GetProperty("maxResultBytes"))),
                OutputIsUntrusted = tool.GetProperty("output").GetProperty("untrusted").GetBoolean(),
            };

            if (!tools.TryAdd(definition.Name, new ContractTool(definition, input, output, handler)))
            {
                throw new ArgumentException($"Two tools are named '{name}'.", nameof(provider));
            }

            if (writing)
            {
                writes.Add(name);
            }
        }

        if (allowWrites.FirstOrDefault(name => !writes.Contains(name)) is { } unknown)
        {
            throw new ArgumentException($"'{unknown}' is not a write tool of this provider.", nameof(allowWrites));
        }

        if (requiredFeatures.Keys.FirstOrDefault(name => !tools.ContainsKey(new ToolName(name))) is { } absent)
        {
            throw new ArgumentException($"'{absent}' is not a tool of this provider.", nameof(requiredFeatures));
        }

        // A write tool that was not asked for is not supplied, so no exposure list can name it.
        foreach (var name in writes.Except(allowWrites, StringComparer.Ordinal))
        {
            tools.Remove(new ToolName(name));
        }

        return new ContractTools(descriptor.GetProperty("provider").GetProperty("id").GetString()!, tools);
    }

    private static JsonElement Schema(JsonElement tool, string name, string member)
    {
        var schema = tool.GetProperty(member);
        if (SchemaProfile.Violations(schema).Count > 0
            || schema.ValueKind != JsonValueKind.Object
            || !schema.TryGetProperty("type", out var type)
            || type.ValueKind != JsonValueKind.String
            || !type.ValueEquals("object"))
        {
            throw new ArgumentException($"The {member} of tool '{name}' is outside the schema profile.");
        }

        return schema.Clone();
    }
}

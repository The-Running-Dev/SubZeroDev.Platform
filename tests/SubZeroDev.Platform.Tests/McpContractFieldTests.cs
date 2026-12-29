using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Protocol;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Mcp;
using Harness = SubZeroDev.Platform.Tests.McpInvocationTests.Harness;

namespace SubZeroDev.Platform.Tests;

/// <summary>The optional fields of a tool and of its result, and the refusal formatter. A tool that
/// sets none of them is listed and answered as before.</summary>
public sealed class McpContractFieldTests
{
    private static readonly PermissionName Use = McpInvocationTests.UsePermission;

    private static ToolDefinition Definition() =>
        new(new ToolName("echo"), "Echoes.", McpInvocationTests.Schema("value", "string"), Use, null);

    private static Task<Harness> StartAsync(
        ToolDefinition definition, ToolInvocationResult? result = null, IToolRefusalFormatter? formatter = null, bool grants = true) =>
        Harness.StartAsync(
            [definition.Name],
            extra:
            [
                new StubToolProducer("producer", definition),
                new McpInvocationTests.StubToolInvoker("producer", (_, _) => result ?? ToolInvocationResult.Success("done")),
                (Action<IServiceCollection>)(services =>
                {
                    if (formatter is not null)
                    {
                        services.AddSingleton(formatter);
                    }
                }),
            ],
            grantsPermission: grants);

    private static async Task<(Tool Listed, CallToolResult Called)> RunAsync(Harness harness, object? value = null)
    {
        await using var client = await harness.ConnectAsync("alice");
        var tools = await client.ListToolsAsync(cancellationToken: CancellationToken.None);
        var called = await client.CallToolAsync(
            "echo",
            new Dictionary<string, object?> { ["value"] = value ?? "a" },
            cancellationToken: CancellationToken.None);
        return (Assert.Single(tools).ProtocolTool, called);
    }

    private static string TextOf(CallToolResult result) =>
        Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text;

    [Fact]
    public async Task A_tool_that_sets_no_optional_field_sends_none()
    {
        await using var harness = await StartAsync(Definition());

        var (listed, called) = await RunAsync(harness);

        Assert.Null(listed.Title);
        Assert.Null(listed.OutputSchema);
        Assert.Null(listed.Annotations);
        Assert.Null(listed.Meta);
        Assert.Null(called.StructuredContent);
        Assert.Equal("done", TextOf(called));
    }

    [Fact]
    public async Task The_optional_fields_a_tool_sets_are_listed_and_its_structured_result_is_sent()
    {
        var definition = Definition() with
        {
            Title = "Echo",
            OutputSchema = JsonElement.Parse("""{"type":"object"}"""),
            Effect = ToolEffect.Read,
            OutputIsUntrusted = false,
        };
        await using var harness = await StartAsync(
            definition,
            ToolInvocationResult.Success("""{"n":1}""") with { StructuredContent = JsonElement.Parse("""{"n":1}""") });

        var (listed, called) = await RunAsync(harness);

        Assert.Equal("Echo", listed.Title);
        Assert.Equal("object", listed.OutputSchema!.Value.GetProperty("type").GetString());
        Assert.True(listed.Annotations!.ReadOnlyHint);
        Assert.False(listed.Meta!["subzerodev/untrusted"]!.GetValue<bool>());
        Assert.Equal(1, called.StructuredContent!.Value.GetProperty("n").GetInt32());
    }

    [Theory]
    [InlineData(true, 5, ToolRefusal.InvalidArguments)]
    [InlineData(false, "a", ToolRefusal.Forbidden)]
    public async Task A_formatter_words_its_producers_refusals_which_stay_errors(bool grants, object value, ToolRefusal expected)
    {
        var formatter = new Formatter("producer", refusal => ToolInvocationResult.Success(refusal.ToString()));
        await using var harness = await StartAsync(Definition(), formatter: formatter, grants: grants);

        var (_, called) = await RunAsync(harness, value);

        Assert.True(called.IsError);
        Assert.Equal(expected.ToString(), TextOf(called));
    }

    [Theory]
    [InlineData("other", false)]
    [InlineData("producer", true)]
    public async Task Another_producers_formatter_or_a_failing_one_leaves_platforms_words(string producer, bool fails)
    {
        var formatter = new Formatter(producer, _ => fails
            ? throw new InvalidOperationException("secret detail")
            : ToolInvocationResult.Failure("replaced"));
        await using var harness = await StartAsync(Definition(), formatter: formatter, grants: false);

        var (_, called) = await RunAsync(harness);

        Assert.True(called.IsError);
        Assert.Equal("Tool 'echo' was denied.", TextOf(called));
    }

    private sealed class Formatter(string producer, Func<ToolRefusal, ToolInvocationResult> format) : IToolRefusalFormatter
    {
        public ToolProducerName Name { get; } = new(producer);

        public ToolInvocationResult Format(ToolName tool, ToolRefusal refusal, IDictionary<string, JsonElement> arguments) =>
            format(refusal);
    }
}

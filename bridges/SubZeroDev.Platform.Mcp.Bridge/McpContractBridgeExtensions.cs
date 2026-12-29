using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Mcp.Bridge;

/// <summary>Registers contract providers with Platform's MCP module.</summary>
public static class McpContractBridgeExtensions
{
    /// <summary>Supplies the tools of one contract provider to <c>McpModule</c>.</summary>
    /// <remarks>Nothing is exposed by this. A tool is served only when
    /// <see cref="McpOptions.ExposedTools"/> names it, and the host declares each tool's permission in
    /// an <see cref="IPermissionCatalog"/> of its own. Platform authorizes and audits every call as it
    /// does any other tool's. The provider's resources are not served. Startup fails when another tool
    /// producer, invoker or refusal formatter has the provider's id as its name.</remarks>
    /// <param name="services">The service collection.</param>
    /// <param name="provider">The provider. Its descriptor is checked and copied here.</param>
    /// <param name="allowWrites">The write tools to supply. A write tool not named here is not
    /// supplied at all.</param>
    /// <param name="endpoint">The endpoint id handlers are told the call came in on.</param>
    /// <param name="requiredFeatures">The entitlement feature each named tool requires. A tool not
    /// named requires none.</param>
    /// <param name="maxArgumentBytes">The largest arguments a call may carry, written as JSON. A
    /// larger call is refused as <c>invalid_arguments</c>.</param>
    /// <returns>The service collection.</returns>
    /// <exception cref="ArgumentException">The descriptor is not a contract 1.0 descriptor, a schema is
    /// outside the profile, a tool has no handler, <paramref name="allowWrites"/> names something
    /// that is not a write tool of the provider, or <paramref name="requiredFeatures"/> names
    /// something that is not a tool of it.</exception>
    public static IServiceCollection AddMcpContractProvider(
        this IServiceCollection services,
        Provider provider,
        IReadOnlyCollection<string>? allowWrites = null,
        string endpoint = "platform",
        IReadOnlyDictionary<string, FeatureName>? requiredFeatures = null,
        int maxArgumentBytes = 65536)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(provider);
        ArgumentException.ThrowIfNullOrEmpty(endpoint);

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxArgumentBytes);

        var contract = ContractTools.Load(
            provider, allowWrites ?? [], requiredFeatures ?? new Dictionary<string, FeatureName>());
        var key = new object();
        services.AddKeyedSingleton(key, (host, _) => new McpContractBridge(
            contract,
            endpoint,
            maxArgumentBytes,
            host,
            host.GetRequiredService<ICurrentPrincipal>(),
            host.GetRequiredService<ICurrentTenant>(),
            host.GetRequiredService<ICurrentCorrelation>()));
        services.AddSingleton<IToolProducer>(host => host.GetRequiredKeyedService<McpContractBridge>(key));
        services.AddSingleton<IToolInvoker>(host => host.GetRequiredKeyedService<McpContractBridge>(key));
        services.AddSingleton<IToolRefusalFormatter>(host => host.GetRequiredKeyedService<McpContractBridge>(key));
        return services;
    }
}

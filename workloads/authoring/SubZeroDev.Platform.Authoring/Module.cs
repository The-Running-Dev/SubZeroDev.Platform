using System.Globalization;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Persistence;

namespace SubZeroDev.Platform.Authoring;

/// <summary>Registers the authoring service's own parts. A module, so migrate mode finds its
/// tables before any host is built.</summary>
internal sealed class AuthoringModule : IPlatformModule
{
    public ModuleName Name { get; } = new("Authoring");

    public IReadOnlyCollection<ModuleName> DependsOn { get; } = [];

    public void Register(IServiceCollection services)
    {
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IModuleMigrationSource, AuthoringMigrations>());
        services.TryAddSingleton<AuthoringStore>();
        services.TryAddSingleton<HourlyLimits>();
        services.TryAddSingleton<CandidateService>();
        services.TryAddSingleton<GenerationOptions>();
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<MemberKeyOptions>();
        services.TryAddSingleton<KeyService>();
        services.TryAddSingleton<IMemberModelProviders, MemberModelProviders>();
        services.TryAddSingleton<RunService>();
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IBackgroundWork, CandidateSweep>());
    }
}

/// <summary>Drops expired candidates' bytes once a day. Repeating it changes nothing, so it needs no
/// lease.</summary>
internal sealed class CandidateSweep(AuthoringStore store, IClock clock) : IBackgroundWork
{
    public BackgroundWorkName Name { get; } = new("Authoring.CandidateSweep");

    public HostRoles Roles => HostRoles.Web;

    public TimeSpan Interval { get; } = TimeSpan.FromDays(1);

    public bool RequiresLease => false;

    public async Task TickAsync(CancellationToken cancellationToken)
    {
        await store.SweepAsync(clock.UtcNow.ToUnixTimeSeconds(), cancellationToken).ConfigureAwait(false);
        await store.ForgetSpendersAsync(
            clock.UtcNow.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture), cancellationToken).ConfigureAwait(false);
    }
}

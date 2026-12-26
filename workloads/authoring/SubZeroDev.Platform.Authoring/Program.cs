using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Authoring;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.Persistence;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddSingleton<IPlatformModule, AuthoringModule>();

// Migrate mode is a one-shot command: it applies the tables and exits without serving.
if (args is ["migrate"])
{
    return await builder.RunPlatformMigrateModeAsync(CancellationToken.None);
}

var game = builder.Configuration.GetSection("Authoring:GameService").Get<GameServiceOptions>() ?? new GameServiceOptions();
if (game.Validate() is { Count: > 0 } errors)
{
    throw new InvalidOperationException("Configuration is invalid: " + string.Join(" ", errors));
}

builder.Services.AddSingleton(game);
builder.Services.AddSingleton(
    builder.Configuration.GetSection("Authoring:Candidates").Get<CandidateOptions>() ?? new CandidateOptions());
builder.Services.TryAddSingleton(TimeProvider.System);
// No redirect is followed: an assertion signed for one path never travels to another.
builder.Services.AddSingleton<IGameService>(services => new SignedGameService(
    new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        Timeout = System.Threading.Timeout.InfiniteTimeSpan,
    },
    services.GetRequiredService<GameServiceOptions>(),
    services.GetRequiredService<TimeProvider>()));

builder.AddPlatformWebHost();
builder.Services.AddPlatformPersistence();

var app = builder.Build();

// The signing key is read now, so an unreadable one stops the service before it serves.
app.Services.GetRequiredService<IGameService>();

app.Run();
return 0;

/// <summary>Exposes the entry point to <c>WebApplicationFactory&lt;Program&gt;</c>.</summary>
public partial class Program;

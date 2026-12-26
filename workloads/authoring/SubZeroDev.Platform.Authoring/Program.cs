using SubZeroDev.Platform.Authoring;
using SubZeroDev.Platform.Hosting;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddAuthoringModules();

// Migrate mode is a one-shot command: it applies the tables and exits without serving.
if (args is ["migrate"])
{
    return await builder.RunPlatformMigrateModeAsync(CancellationToken.None);
}

builder.AddAuthoring();

var app = builder.Build();
app.MapAuthoring();

// The signing key is read now, so an unreadable one stops the service before it serves.
app.Services.GetRequiredService<IGameService>();

app.Run();
return 0;

/// <summary>Exposes the entry point to <c>WebApplicationFactory&lt;Program&gt;</c>.</summary>
public partial class Program;

using System.Collections.Concurrent;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Authoring;

/// <summary>Moves runs on. Each is taken under a lease, so a second instance leaves it
/// alone.</summary>
internal sealed class RunWorker(AuthoringStore store, RunService runs, IClock clock, ILogger<RunWorker> logger)
    : BackgroundService
{
    private const int Concurrent = 4;

    private static readonly TimeSpan Idle = TimeSpan.FromSeconds(1);

    private readonly ConcurrentDictionary<string, Task> working = new(StringComparer.Ordinal);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                // Requests left open by a run that ended or a worker that stopped.
                await store.RecoverAttemptsAsync(clock.UtcNow.ToUnixTimeSeconds(), stoppingToken).ConfigureAwait(false);

                var free = Concurrent - working.Count;
                if (free > 0)
                {
                    var runnable = await store.RunnableAsync(
                        clock.UtcNow.ToUnixTimeSeconds(), Concurrent + free, stoppingToken).ConfigureAwait(false);
                    foreach (var run in runnable.Where(run => !working.ContainsKey(run.Id)).Take(free))
                    {
                        working[run.Id] = AdvanceAsync(run, stoppingToken);
                    }
                }
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                logger.LogError(exception, "The run worker could not read its runs.");
            }

            await Task.Delay(Idle, stoppingToken).ConfigureAwait(false);
        }

        await Task.WhenAll(working.Values).ConfigureAwait(false);
    }

    private async Task AdvanceAsync(Run run, CancellationToken stoppingToken)
    {
        // Returns to the caller first, so the entry is stored before it can be removed.
        await Task.Yield();
        try
        {
            await runs.AdvanceAsync(run, stoppingToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception exception)
        {
            logger.LogError(exception, "A run could not be moved on.");
        }
        finally
        {
            working.TryRemove(run.Id, out _);
        }
    }
}

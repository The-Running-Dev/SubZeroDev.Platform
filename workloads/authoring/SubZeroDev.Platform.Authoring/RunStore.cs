using System.Text.Json;
using SubZeroDev.Platform.Core;

namespace SubZeroDev.Platform.Authoring;

/// <summary>Where a run is. It waits only in <see cref="NeedsClarification"/>; a worker moves it on
/// from <see cref="Generating"/> and <see cref="Publishing"/>.</summary>
internal static class RunStates
{
    public const string Generating = "generating";
    public const string NeedsClarification = "needs_clarification";
    public const string Publishing = "publishing";
    public const string Published = "published";
    public const string ActivationPending = "activation_pending";
    public const string Failed = "failed";
    public const string Cancelled = "cancelled";

    public const string Active = $"('{Generating}', '{NeedsClarification}', '{Publishing}')";
}

/// <summary>Everything about a run that no query selects on.</summary>
internal sealed record RunDetail
{
    public required string System { get; init; }

    public required List<ModelTurn> Turns { get; init; }

    public Revises? Revises { get; init; }

    /// <summary>Whose key pays, fixed at the start. <see langword="null"/> is the platform's.</summary>
    public KeyUse? Key { get; init; }

    public string? Question { get; init; }

    /// <summary>A pack the model wrote that could not be checked yet.</summary>
    public string? PendingPack { get; init; }

    public string? CandidateId { get; init; }

    /// <summary>The publish receipt, or the findings the last try failed on.</summary>
    public string? Result { get; init; }
}

internal sealed record Run(string Id, Member Member, string State, string? Reason, RunDetail Detail, long NotBefore, long CreatedAt);

/// <summary>A reserved request: its number within the run, or why none may be made.</summary>
internal sealed record Reservation(long? Number, string? Refusal);

internal sealed partial class AuthoringStore
{
    private const string RunColumns = "id, tenant, issuer, subject, state, reason, detail, not_before, created_at";

    /// <summary>Stores a new run unless the member has one that has not ended.</summary>
    public Task<bool> AddRunAsync(Run run, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await LockAsync("authoring_run", token).ConfigureAwait(false);
                var active = (await QueryAsync(
                    $"SELECT COUNT(*) FROM authoring_run WHERE {Mine} AND state IN {RunStates.Active}",
                    reader => reader.GetInt64(0), run.Member, token).ConfigureAwait(false))[0];
                if (active > 0)
                {
                    return false;
                }

                await ExecuteAsync(
                    $"INSERT INTO authoring_run ({RunColumns}) VALUES "
                    + "(@id, @tenant, @issuer, @subject, @state, @reason, @detail, @notBefore, @created)",
                    run.Member, token,
                    ("id", run.Id), ("state", run.State), ("reason", run.Reason), ("detail", JsonSerializer.Serialize(run.Detail)),
                    ("notBefore", run.NotBefore), ("created", run.CreatedAt)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    public Task<Run?> FindRunAsync(Member member, string id, CancellationToken cancellationToken) =>
        ReadAsync(
            async token => (await QueryAsync(
                $"SELECT {RunColumns} FROM authoring_run WHERE id = @id AND {Mine}",
                ReadRun, member, token, ("id", id)).ConfigureAwait(false)).SingleOrDefault(),
            cancellationToken);

    /// <summary>The member's newest run, which the page shows again after a reload.</summary>
    public Task<Run?> LatestRunAsync(Member member, CancellationToken cancellationToken) =>
        ReadAsync(
            async token => (await QueryAsync(
                $"SELECT {RunColumns} FROM authoring_run WHERE {Mine} ORDER BY created_at DESC, id LIMIT 1",
                ReadRun, member, token).ConfigureAwait(false)).SingleOrDefault(),
            cancellationToken);

    /// <summary>The runs a worker has something to do for now, oldest first.</summary>
    public Task<List<Run>> RunnableAsync(long now, int limit, CancellationToken cancellationToken) =>
        ReadAsync(
            token => QueryAsync(
                $"SELECT {RunColumns} FROM authoring_run WHERE state IN ('{RunStates.Generating}', '{RunStates.Publishing}') "
                + "AND not_before <= @now AND lease_until <= @now ORDER BY not_before, created_at LIMIT @limit",
                ReadRun, null, token, ("now", now), ("limit", limit)),
            cancellationToken);

    /// <summary>Writes a run that is still in <paramref name="from"/>, so of two writers one
    /// loses.</summary>
    public Task<bool> SaveRunAsync(Run run, string from, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                var changed = await QueryAsync(
                    "UPDATE authoring_run SET state = @state, reason = @reason, detail = @detail, not_before = @notBefore "
                    + $"WHERE id = @id AND {Mine} AND state = @from RETURNING id",
                    reader => reader.GetString(0), run.Member, token,
                    ("id", run.Id), ("from", from), ("state", run.State), ("reason", run.Reason),
                    ("detail", JsonSerializer.Serialize(run.Detail)), ("notBefore", run.NotBefore)).ConfigureAwait(false);
                return changed.Count == 1;
            },
            cancellationToken);

    /// <summary>Holds money for one request, in one transaction: only if the run has a try left and
    /// both caps still hold with it. Every reservation waits on the one before.</summary>
    public Task<Reservation> ReserveAsync(
        Member member, string runId, long hold, int tries, long? memberCap, long totalCap, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await LockAsync("authoring_money", token).ConfigureAwait(false);
                var attempts = (await QueryAsync(
                    "SELECT COUNT(CASE WHEN state <> 'released' THEN 1 END), COALESCE(MAX(number), 0) "
                    + "FROM authoring_attempt WHERE run_id = @run",
                    reader => (Used: reader.GetInt64(0), Last: reader.GetInt64(1)), null, token, ("run", runId)).ConfigureAwait(false))[0];
                if (attempts.Used >= tries)
                {
                    return new Reservation(null, "tries_exhausted");
                }

                // The month is the database's, in UTC, at the reservation.
                var month = (await QueryAsync(
                    capability.Provider == PersistenceProvider.PostgreSql
                        ? "SELECT to_char(now() AT TIME ZONE 'utc', 'YYYY-MM')"
                        : "SELECT strftime('%Y-%m', 'now')",
                    reader => reader.GetString(0), null, token).ConfigureAwait(false))[0];
                const string Spent =
                    "SELECT CAST(COALESCE(SUM(CASE WHEN state = 'settled' THEN cost ELSE hold END), 0) AS BIGINT) "
                    + "FROM authoring_attempt WHERE month = @month AND state <> 'released'";
                var total = (await QueryAsync(Spent, reader => reader.GetInt64(0), null, token, ("month", month)).ConfigureAwait(false))[0];
                if (total + hold > totalCap)
                {
                    return new Reservation(null, "total_cap");
                }

                if (memberCap is { } cap)
                {
                    var own = (await QueryAsync(
                        $"{Spent} AND {Mine}", reader => reader.GetInt64(0), member, token, ("month", month)).ConfigureAwait(false))[0];
                    if (own + hold > cap)
                    {
                        return new Reservation(null, "member_cap");
                    }
                }

                var number = attempts.Last + 1;
                await ExecuteAsync(
                    "INSERT INTO authoring_attempt (run_id, number, tenant, issuer, subject, month, state, hold) "
                    + "VALUES (@run, @number, @tenant, @issuer, @subject, @month, 'reserved', @hold)",
                    member, token, ("run", runId), ("number", number), ("month", month), ("hold", hold)).ConfigureAwait(false);
                return new Reservation(number, null);
            },
            cancellationToken);

    /// <summary>Recorded before the request leaves: from here it is never sent again.</summary>
    public Task MarkSentAsync(string runId, long number, CancellationToken cancellationToken) =>
        AttemptAsync("UPDATE authoring_attempt SET state = 'sent' WHERE run_id = @run AND number = @number AND state = 'reserved'",
            cancellationToken, ("run", runId), ("number", number));

    /// <summary>Settles a sent request once; repeating it changes nothing. A null cost counts the
    /// whole hold. Money is settled whatever became of the run.</summary>
    public Task SettleAsync(string runId, long number, long? cost, CancellationToken cancellationToken) =>
        UnfencedAsync(
            async token =>
            {
                await ExecuteAsync(
                    "UPDATE authoring_attempt SET state = 'settled', cost = COALESCE(CAST(@cost AS BIGINT), hold) "
                    + "WHERE run_id = @run AND number = @number AND state = 'sent'",
                    null, token, ("run", runId), ("number", number), ("cost", cost)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>What no worker holds any more was left by one that stopped: a request never sent is
    /// released, and one sent with no answer read counts its whole hold.</summary>
    public Task RecoverAttemptsAsync(long now, CancellationToken cancellationToken) =>
        UnfencedAsync(
            async token =>
            {
                const string Left =
                    "run_id IN (SELECT id FROM authoring_run WHERE lease_until <= @now)";
                await ExecuteAsync(
                    $"UPDATE authoring_attempt SET state = 'released' WHERE state = 'reserved' AND {Left}",
                    null, token, ("now", now)).ConfigureAwait(false);
                await ExecuteAsync(
                    $"UPDATE authoring_attempt SET state = 'settled', cost = hold WHERE state = 'sent' AND {Left}",
                    null, token, ("now", now)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>Takes a run no one else holds, with a new fencing token, and answers it as it stands
    /// now. Whatever its last holder left open is closed first.</summary>
    public Task<(Run Run, long Token)?> ClaimAsync(string runId, long now, long until, CancellationToken cancellationToken) =>
        UnfencedAsync<(Run, long)?>(
            async token =>
            {
                var taken = await QueryAsync(
                    "UPDATE authoring_run SET lease = lease + 1, lease_until = @until WHERE id = @id AND lease_until <= @now "
                    + $"AND state IN ('{RunStates.Generating}', '{RunStates.Publishing}') RETURNING {RunColumns}, lease",
                    reader => (ReadRun(reader), reader.GetInt64(9)), null, token,
                    ("id", runId), ("now", now), ("until", until)).ConfigureAwait(false);
                if (taken.Count == 0)
                {
                    return null;
                }

                await ExecuteAsync(
                    "UPDATE authoring_attempt SET state = 'released' WHERE run_id = @id AND state = 'reserved'",
                    null, token, ("id", runId)).ConfigureAwait(false);
                await ExecuteAsync(
                    "UPDATE authoring_attempt SET state = 'settled', cost = hold WHERE run_id = @id AND state = 'sent'",
                    null, token, ("id", runId)).ConfigureAwait(false);
                return taken[0];
            },
            cancellationToken);

    /// <summary>Holds on to a claimed run, or lets it go.</summary>
    public Task LeaseAsync(string runId, long lease, long until, CancellationToken cancellationToken) =>
        UnfencedAsync(
            async token =>
            {
                await ExecuteAsync(
                    "UPDATE authoring_run SET lease_until = @until WHERE id = @id AND lease = @lease",
                    null, token, ("id", runId), ("lease", lease), ("until", until)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>Removes everything of the member's authoring: runs and their descriptions,
    /// candidates, publication records, minted ids and keys. Money records stay, and so does the
    /// count against the hourly limits. Published packs are game-service's.</summary>
    public Task DeleteDataAsync(Member member, CancellationToken cancellationToken) =>
        UnfencedAsync(
            async token =>
            {
                await LockAsync("authoring_run", token).ConfigureAwait(false);
                // First, so it waits for a write already under way and refuses the ones after.
                await ExecuteAsync($"UPDATE authoring_run SET lease = lease + 1 WHERE {Mine}", member, token).ConfigureAwait(false);
                await ExecuteAsync(
                    $"UPDATE authoring_attempt SET state = 'released' WHERE state = 'reserved' AND {Mine}", member, token)
                    .ConfigureAwait(false);
                foreach (var table in new[]
                {
                    "authoring_run", "authoring_candidate", "authoring_publication", "authoring_minted_id", "authoring_key",
                })
                {
                    await ExecuteAsync($"DELETE FROM {table} WHERE {Mine}", member, token).ConfigureAwait(false);
                }

                return true;
            },
            cancellationToken);

    /// <summary>Takes the member's identity off money records whose run is gone, once their month is
    /// over.</summary>
    public Task ForgetSpendersAsync(string month, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await ExecuteAsync(
                    "UPDATE authoring_attempt SET tenant = '', issuer = '', subject = '' WHERE month < @month "
                    + "AND run_id NOT IN (SELECT id FROM authoring_run)",
                    null, token, ("month", month)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>A run's requests, in order.</summary>
    public Task<List<(long Number, string State, long Hold, long? Cost)>> AttemptsAsync(string runId, CancellationToken cancellationToken) =>
        ReadAsync(
            token => QueryAsync(
                "SELECT number, state, hold, cost FROM authoring_attempt WHERE run_id = @run ORDER BY number",
                reader => (reader.GetInt64(0), reader.GetString(1), reader.GetInt64(2), reader.IsDBNull(3) ? (long?)null : reader.GetInt64(3)),
                null, token, ("run", runId)),
            cancellationToken);

    private Task AttemptAsync(string sql, CancellationToken cancellationToken, params (string, object?)[] values) =>
        WriteAsync(
            async token =>
            {
                await ExecuteAsync(sql, null, token, values).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    private static Run ReadRun(System.Data.Common.DbDataReader reader) => new(
        reader.GetString(0),
        new Member(reader.GetString(1), reader.GetString(2), reader.GetString(3)),
        reader.GetString(4),
        reader.IsDBNull(5) ? null : reader.GetString(5),
        JsonSerializer.Deserialize<RunDetail>(reader.GetString(6))!,
        reader.GetInt64(7),
        reader.GetInt64(8));
}

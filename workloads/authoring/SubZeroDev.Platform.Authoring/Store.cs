using System.Data.Common;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Persistence;

namespace SubZeroDev.Platform.Authoring;

/// <summary>An immutable candidate. <see cref="Pack"/> is null once it expired and was swept.</summary>
internal sealed record Candidate(
    string Id,
    string PackId,
    string Version,
    string Digest,
    Expectation? Expect,
    string? Pack,
    long ExpiresAt);

/// <summary>What publishing a candidate came to. <see cref="Unknown"/> covers a call still in
/// flight: nothing is known until its answer is read.</summary>
internal static class Outcomes
{
    public const string Unknown = "unknown";
    public const string Published = "published";
    public const string Refused = "refused";
}

internal sealed record Publication(string PackId, string Version, string Digest, string Outcome, string? Answer);

/// <summary>The service's SQL. Each operation is one transaction, and each is filtered by the whole
/// member, so another member's or tenant's id reads as one that does not exist.</summary>
internal sealed partial class AuthoringStore(IUnitOfWork unitOfWork, IAmbientTransactionAccessor ambient, IProviderCapability capability)
{
    private const string Mine = "tenant = @tenant AND issuer = @issuer AND subject = @subject";

    private readonly AsyncLocal<(string Run, long Token)?> fence = new();

    /// <summary>Until disposed, every write in this flow is a worker's for this run: it happens only
    /// while the run still stands under this lease. Cancelling the run, deleting it or its key, and
    /// another worker taking it over all refuse what this one would write next (design, "Cancelling,
    /// deleting and revoking").</summary>
    public IDisposable Fenced(string runId, long token)
    {
        fence.Value = (runId, token);
        return new Unfence(fence);
    }

    public Task SaveMintedAsync(Member member, IReadOnlyList<string> ids, long now, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                foreach (var id in ids)
                {
                    await ExecuteAsync(
                        "INSERT INTO authoring_minted_id (id, tenant, issuer, subject, created_at) "
                        + "VALUES (@id, @tenant, @issuer, @subject, @now)",
                        member, token, ("id", id), ("now", now)).ConfigureAwait(false);
                }

                return true;
            },
            cancellationToken);

    public Task<IReadOnlySet<string>> MintedAsync(Member member, IReadOnlyList<string> ids, CancellationToken cancellationToken) =>
        ReadAsync<IReadOnlySet<string>>(
            async token =>
            {
                var minted = new HashSet<string>(StringComparer.Ordinal);
                foreach (var id in ids)
                {
                    var rows = await QueryAsync(
                        $"SELECT id FROM authoring_minted_id WHERE id = @id AND {Mine}",
                        reader => reader.GetString(0), member, token, ("id", id)).ConfigureAwait(false);
                    minted.UnionWith(rows);
                }

                return minted;
            },
            cancellationToken);

    /// <summary>Counts one use within the hour ending now, or answers false at the limit. A refused
    /// use is not counted.</summary>
    public Task<bool> TryUseAsync(Member member, string kind, int limit, long now, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                // As for the quotas: two calls counting at once must not both pass.
                await LockAsync("authoring_usage", token).ConfigureAwait(false);
                await ExecuteAsync(
                    $"DELETE FROM authoring_usage WHERE {Mine} AND kind = @kind AND used_at <= @since",
                    member, token, ("kind", kind), ("since", now - 3600)).ConfigureAwait(false);
                var used = (await QueryAsync(
                    $"SELECT COUNT(*) FROM authoring_usage WHERE {Mine} AND kind = @kind",
                    reader => reader.GetInt64(0), member, token, ("kind", kind)).ConfigureAwait(false))[0];
                if (used >= limit)
                {
                    return false;
                }

                await ExecuteAsync(
                    "INSERT INTO authoring_usage (tenant, issuer, subject, kind, used_at) "
                    + "VALUES (@tenant, @issuer, @subject, @kind, @now)",
                    member, token, ("kind", kind), ("now", now)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>Stores a candidate within the quotas, removing the member's oldest ones to make
    /// room. One with a publish unresolved is never removed. Answers the refusal, or null.</summary>
    public Task<string?> AddAsync(Member member, Candidate candidate, long now, CandidateOptions limits, CancellationToken cancellationToken) =>
        WriteAsync<string?>(
            async token =>
            {
                // SQLite's write transaction already excludes other writers; PostgreSQL's does not,
                // and two checks counting at once would both pass the quota.
                await LockAsync("authoring_candidate", token).ConfigureAwait(false);

                var size = (long)System.Text.Encoding.UTF8.GetByteCount(candidate.Pack!);
                var total = (await QueryAsync(
                    "SELECT CAST(COALESCE(SUM(size), 0) AS BIGINT) FROM authoring_candidate WHERE pack IS NOT NULL",
                    reader => reader.GetInt64(0), null, token).ConfigureAwait(false))[0];
                var held = await QueryAsync(
                    $"SELECT c.id, c.size, CASE WHEN p.outcome = '{Outcomes.Unknown}' THEN 1 ELSE 0 END "
                    + "FROM authoring_candidate c LEFT JOIN authoring_publication p ON p.candidate_id = c.id "
                    + "WHERE c.tenant = @tenant AND c.issuer = @issuer AND c.subject = @subject AND c.pack IS NOT NULL "
                    + "ORDER BY c.created_at, c.id",
                    reader => (Id: reader.GetString(0), Size: reader.GetInt64(1), Busy: Convert.ToInt64(reader.GetValue(2)) == 1),
                    member, token).ConfigureAwait(false);

                var count = held.Count;
                var bytes = held.Sum(entry => entry.Size);
                var removed = new List<(string Id, long Size)>();
                foreach (var entry in held.Where(entry => !entry.Busy))
                {
                    if (count < limits.PerMember && bytes + size <= limits.PerMemberBytes)
                    {
                        break;
                    }

                    removed.Add((entry.Id, entry.Size));
                    count--;
                    bytes -= entry.Size;
                }

                if (count >= limits.PerMember || bytes + size > limits.PerMemberBytes)
                {
                    return "candidate_limit";
                }

                if (total - removed.Sum(entry => entry.Size) + size > limits.TotalBytes)
                {
                    return "candidate_store_full";
                }

                foreach (var entry in removed)
                {
                    await ExecuteAsync($"DELETE FROM authoring_candidate WHERE id = @id AND {Mine}", member, token, ("id", entry.Id))
                        .ConfigureAwait(false);
                }

                await ExecuteAsync(
                    "INSERT INTO authoring_candidate (id, tenant, issuer, subject, pack_id, version, digest, revision, audience, "
                    + "pinned_version, pack, size, created_at, expires_at) VALUES (@id, @tenant, @issuer, @subject, @packId, "
                    + "@version, @digest, @revision, @audience, @pinned, @pack, @size, @now, @expires)",
                    member, token,
                    ("id", candidate.Id), ("packId", candidate.PackId), ("version", candidate.Version), ("digest", candidate.Digest),
                    ("revision", candidate.Expect?.Revision), ("audience", candidate.Expect?.Audience),
                    ("pinned", candidate.Expect?.PinnedVersion), ("pack", candidate.Pack), ("size", size), ("now", now),
                    ("expires", candidate.ExpiresAt)).ConfigureAwait(false);
                return null;
            },
            cancellationToken);

    public Task<(Candidate? Candidate, Publication? Publication)> FindAsync(Member member, string id, CancellationToken cancellationToken) =>
        ReadAsync<(Candidate?, Publication?)>(
            async token =>
            {
                var candidates = await QueryAsync(
                    "SELECT id, pack_id, version, digest, revision, audience, pinned_version, pack, expires_at "
                    + $"FROM authoring_candidate WHERE id = @id AND {Mine}",
                    reader => new Candidate(
                        reader.GetString(0),
                        reader.GetString(1),
                        reader.GetString(2),
                        reader.GetString(3),
                        reader.IsDBNull(4) ? null : new Expectation(reader.GetInt64(4), reader.GetString(5), reader.IsDBNull(6) ? null : reader.GetString(6)),
                        reader.IsDBNull(7) ? null : reader.GetString(7),
                        reader.GetInt64(8)),
                    member, token, ("id", id)).ConfigureAwait(false);
                var publications = await QueryAsync(
                    $"SELECT pack_id, version, digest, outcome, answer FROM authoring_publication WHERE candidate_id = @id AND {Mine}",
                    reader => new Publication(
                        reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3),
                        reader.IsDBNull(4) ? null : reader.GetString(4)),
                    member, token, ("id", id)).ConfigureAwait(false);
                return (candidates.SingleOrDefault(), publications.SingleOrDefault());
            },
            cancellationToken);

    /// <summary>Writes the publication record. A published one is never overwritten.</summary>
    public Task RecordAsync(Member member, Candidate candidate, string outcome, string? answer, long now, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await ExecuteAsync(
                    "INSERT INTO authoring_publication (candidate_id, tenant, issuer, subject, pack_id, version, digest, outcome, answer, created_at) "
                    + "VALUES (@id, @tenant, @issuer, @subject, @packId, @version, @digest, @outcome, @answer, @now) "
                    + "ON CONFLICT (candidate_id) DO UPDATE SET outcome = @outcome, answer = @answer "
                    + $"WHERE authoring_publication.outcome <> '{Outcomes.Published}'",
                    member, token,
                    ("id", candidate.Id), ("packId", candidate.PackId), ("version", candidate.Version), ("digest", candidate.Digest),
                    ("outcome", outcome), ("answer", answer), ("now", now)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>Removes the record of a publish known not to have committed, so it can be tried again.</summary>
    public Task ForgetAsync(Member member, string candidateId, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await ExecuteAsync(
                    $"DELETE FROM authoring_publication WHERE candidate_id = @id AND {Mine} AND outcome <> '{Outcomes.Published}'",
                    member, token, ("id", candidateId)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>Drops the bytes of expired candidates, keeping those whose publish is unresolved.
    /// The row stays, so its owner is told it expired.</summary>
    public Task SweepAsync(long now, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await ExecuteAsync(
                    "UPDATE authoring_candidate SET pack = NULL WHERE expires_at <= @now AND NOT EXISTS "
                    + "(SELECT 1 FROM authoring_publication p WHERE p.candidate_id = authoring_candidate.id "
                    + $"AND p.outcome = '{Outcomes.Unknown}')",
                    null, token, ("now", now)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    private async Task LockAsync(string name, CancellationToken cancellationToken)
    {
        if (capability.Provider == PersistenceProvider.PostgreSql)
        {
            await ExecuteAsync($"SELECT pg_advisory_xact_lock(hashtext('{name}'))", null, cancellationToken).ConfigureAwait(false);
        }
    }

    private Task<T> WriteAsync<T>(Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken) =>
        fence.Value is { } held ? FencedAsync(held, work, cancellationToken) : UnfencedAsync(work, cancellationToken);

    private async Task<T> FencedAsync<T>(
        (string Run, long Token) held, Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken)
    {
        // Answered as a value and thrown outside: the unit of work reports an exception as a fault.
        var (standing, done) = await RunAsync<(bool, T)>(
            TransactionIntent.Write,
            async token =>
            {
                // Locked until this write commits, so ending the run waits for it.
                var row = capability.Provider == PersistenceProvider.PostgreSql ? " FOR UPDATE" : "";
                var rows = await QueryAsync(
                    $"SELECT id FROM authoring_run WHERE id = @id AND lease = @lease AND state IN {RunStates.Active}{row}",
                    reader => reader.GetString(0), null, token, ("id", held.Run), ("lease", held.Token)).ConfigureAwait(false);
                return rows.Count == 1 ? (true, await work(token).ConfigureAwait(false)) : (false, default!);
            },
            cancellationToken).ConfigureAwait(false);
        return standing ? done : throw new RunEndedException();
    }

    /// <summary>A write that holds for an ended run too: money, and the lease itself.</summary>
    private Task<T> UnfencedAsync<T>(Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken) =>
        RunAsync(TransactionIntent.Write, work, cancellationToken);

    private Task<T> ReadAsync<T>(Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken) =>
        RunAsync(TransactionIntent.ReadOnly, work, cancellationToken);

    private async Task<T> RunAsync<T>(TransactionIntent intent, Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken)
    {
        var done = await unitOfWork.ExecuteAsync(intent, work, cancellationToken).ConfigureAwait(false);
        return done.IsSuccess
            ? done.Value
            : throw new InvalidOperationException($"The authoring store failed: {done.Error.Code}.");
    }

    private DbCommand Command(string sql, Member? member, (string Name, object? Value)[] values)
    {
        var current = ambient.Current!;
        var command = current.Connection.CreateCommand();
        command.Transaction = current.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in member is null
            ? values
            : [("tenant", member.Tenant), ("issuer", member.Issuer), ("subject", member.Subject), .. values])
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = "@" + name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }

        return command;
    }

    private async Task ExecuteAsync(string sql, Member? member, CancellationToken cancellationToken, params (string, object?)[] values)
    {
        await using var command = Command(sql, member, values);
        await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private async Task<List<T>> QueryAsync<T>(
        string sql, Func<DbDataReader, T> read, Member? member, CancellationToken cancellationToken, params (string, object?)[] values)
    {
        await using var command = Command(sql, member, values);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        var rows = new List<T>();
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            rows.Add(read(reader));
        }

        return rows;
    }

    private sealed class Unfence(AsyncLocal<(string Run, long Token)?> fence) : IDisposable
    {
        public void Dispose() => fence.Value = null;
    }
}

/// <summary>A worker's write was refused: its run is cancelled, deleted or another's now.</summary>
internal sealed class RunEndedException : Exception;

namespace SubZeroDev.Platform.Authoring;

internal sealed partial class AuthoringStore
{
    public Task<List<StoredKey>> KeysAsync(Member member, CancellationToken cancellationToken) =>
        ReadAsync(
            token => QueryAsync(
                $"SELECT provider, version, sealed_key, created_at FROM authoring_key WHERE {Mine} ORDER BY provider",
                reader => new StoredKey(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetInt64(3)),
                member, token),
            cancellationToken);

    /// <summary>Stores or replaces a key. A run on the version replaced fails.</summary>
    public Task PutKeyAsync(Member member, StoredKey key, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await LockAsync("authoring_run", token).ConfigureAwait(false);
                await EndRunsOnAsync(member, key.Provider, RunStates.Failed, "key_replaced", token).ConfigureAwait(false);
                await ExecuteAsync(
                    "INSERT INTO authoring_key (tenant, issuer, subject, provider, version, sealed_key, created_at) "
                    + "VALUES (@tenant, @issuer, @subject, @provider, @version, @sealed, @created) "
                    + "ON CONFLICT (tenant, issuer, subject, provider) DO UPDATE SET "
                    + "version = excluded.version, sealed_key = excluded.sealed_key, created_at = excluded.created_at",
                    member, token, ("provider", key.Provider), ("version", key.Version), ("sealed", key.Sealed),
                    ("created", key.CreatedAt)).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    /// <summary>Removes a key and cancels its runs, so no new request uses it and the answer to one
    /// already sent is discarded.</summary>
    public Task DeleteKeyAsync(Member member, string provider, CancellationToken cancellationToken) =>
        WriteAsync(
            async token =>
            {
                await LockAsync("authoring_run", token).ConfigureAwait(false);
                await EndRunsOnAsync(member, provider, RunStates.Cancelled, "key_deleted", token).ConfigureAwait(false);
                await ExecuteAsync(
                    $"DELETE FROM authoring_key WHERE {Mine} AND provider = @provider", member, token, ("provider", provider))
                    .ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    // A worker writes a run only if its state is still the one it read, so ending it here refuses
    // whatever the worker would have written next.
    private async Task EndRunsOnAsync(Member member, string provider, string state, string reason, CancellationToken token)
    {
        var active = await QueryAsync(
            $"SELECT {RunColumns} FROM authoring_run WHERE {Mine} AND state IN {RunStates.Active}", ReadRun, member, token)
            .ConfigureAwait(false);
        foreach (var run in active.Where(run => run.Detail.Key?.Provider == provider))
        {
            await ExecuteAsync(
                "UPDATE authoring_run SET state = @state, reason = @reason WHERE id = @id",
                null, token, ("state", state), ("reason", reason), ("id", run.Id)).ConfigureAwait(false);
        }
    }
}

using System.Data.Common;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Persistence;

namespace SubZeroDev.Platform.Authoring;

/// <summary>The authoring service's own tables. Every row is keyed by tenant and account.</summary>
internal sealed class AuthoringMigrations : IModuleMigrationSource
{
    public ModuleName Module { get; } = new("Authoring");

    public IReadOnlyList<IModuleMigration> Migrations { get; } = [new CreateCandidates()];

    private sealed class CreateCandidates : IModuleMigration
    {
        public string Name => "0001_CreateCandidates";

        public async Task ApplyAsync(DbConnection connection, DbTransaction transaction, CancellationToken cancellationToken)
        {
            var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = """
                CREATE TABLE authoring_minted_id (
                    id TEXT PRIMARY KEY,
                    tenant TEXT NOT NULL,
                    issuer TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    created_at BIGINT NOT NULL
                );
                CREATE INDEX authoring_minted_id_member ON authoring_minted_id (tenant, issuer, subject);

                CREATE TABLE authoring_candidate (
                    id TEXT PRIMARY KEY,
                    tenant TEXT NOT NULL,
                    issuer TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    pack_id TEXT NOT NULL,
                    version TEXT NOT NULL,
                    digest TEXT NOT NULL,
                    revision BIGINT NULL,
                    audience TEXT NULL,
                    pinned_version TEXT NULL,
                    pack TEXT NULL,
                    size BIGINT NOT NULL,
                    created_at BIGINT NOT NULL,
                    expires_at BIGINT NOT NULL
                );
                CREATE INDEX authoring_candidate_member ON authoring_candidate (tenant, issuer, subject);

                CREATE TABLE authoring_publication (
                    candidate_id TEXT PRIMARY KEY,
                    tenant TEXT NOT NULL,
                    issuer TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    pack_id TEXT NOT NULL,
                    version TEXT NOT NULL,
                    digest TEXT NOT NULL,
                    outcome TEXT NOT NULL,
                    answer TEXT NULL,
                    created_at BIGINT NOT NULL
                );
                """;
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
    }
}

using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using OpenIddict.Abstractions;

namespace SubZeroDev.Platform.Issuer;

/// <summary>Where an issuer's data lives, and the origin its links name.</summary>
/// <param name="DataDirectory">The issuer's data directory, as <c>Platform:Issuer:DataDirectory</c> names it.</param>
/// <param name="Issuer">The issuer's public origin, as <c>Platform:Issuer:Issuer</c> names it.</param>
/// <param name="KeyProtectionCertificate">The thumbprint of the machine certificate that protects the
/// key ring, as <c>Platform:Issuer:KeyProtectionCertificate</c> names it; null for a ring protected
/// for the current user. It must match the host's setting, or the ring cannot be opened.</param>
public sealed record IssuerLocation(string DataDirectory, Uri Issuer, string? KeyProtectionCertificate = null);

/// <summary>A one-time enrolment link.</summary>
/// <param name="Link">The link to hand to the person enrolling.</param>
/// <param name="Expires">The link does not work at or after this instant.</param>
public sealed record EnrolmentLink(Uri Link, DateTimeOffset Expires);

/// <summary>A signing-key rotation.</summary>
/// <param name="NewKeyId">The new key's identifier, as the key set names it.</param>
/// <param name="Activates">When the new key starts signing. It is published until then.</param>
/// <param name="RetiringKeyId">The key it replaces, which stops signing at <paramref name="Activates"/>
/// and stays published until its last access token has expired; null on a first key.</param>
public sealed record KeyRotation(string NewKeyId, DateTimeOffset Activates, string? RetiringKeyId);

/// <summary>One account, as the administrator sees it.</summary>
/// <param name="Name">The account's name.</param>
/// <param name="Subject">The <c>sub</c> its tokens carry.</param>
/// <param name="Enrolled">Whether the person has finished enrolling: a password and a verified
/// authenticator.</param>
/// <param name="LockedOutUntil">When a lockout ends, or null when the account is not locked out.</param>
public sealed record IssuerAccount(string Name, string Subject, bool Enrolled, DateTimeOffset? LockedOutUntil);

/// <summary>Why an administration operation was refused. A refused operation changes nothing.</summary>
public enum IssuerAdministrationError
{
    /// <summary>An account with that name exists.</summary>
    AccountExists,

    /// <summary>No account has that name.</summary>
    NoSuchAccount,

    /// <summary>The name is empty, too long, or uses a character an account name cannot.</summary>
    InvalidName,

    /// <summary>The backup's passphrase is wrong.</summary>
    WrongPassphrase,

    /// <summary>The file is not an issuer backup.</summary>
    NotABackup,

    /// <summary>The operation needs the host stopped, and it is running.</summary>
    HostRunning,

    /// <summary>The data directory does not exist.</summary>
    DataDirectoryMissing,

    /// <summary>The key-protection certificate is not in the machine's personal store, or this
    /// account cannot use its private key.</summary>
    KeyProtectionCertificateUnavailable,
}

/// <summary>An administration operation was refused, for the named reason.</summary>
public sealed class IssuerAdministrationException : Exception
{
    /// <summary>Creates the exception.</summary>
    /// <param name="error">Why the operation was refused.</param>
    /// <param name="message">The operator-facing explanation.</param>
    public IssuerAdministrationException(IssuerAdministrationError error, string message)
        : base(message)
    {
        Error = error;
    }

    /// <summary>Why the operation was refused.</summary>
    public IssuerAdministrationError Error { get; }
}

/// <summary>The local administrator's operations. Opens the data directory directly; the host need
/// not run, except where a method says otherwise.</summary>
public sealed class IssuerAdministration : IAsyncDisposable
{
    private const int MaximumNameLength = 64;

    private readonly ServiceProvider _services;
    private readonly Uri _issuer;
    private readonly TimeProvider _time;
    private readonly string _database;

    private IssuerAdministration(ServiceProvider services, Uri issuer, TimeProvider time, string database)
    {
        _services = services;
        _issuer = issuer;
        _time = time;
        _database = database;
    }

    /// <summary>Opens the issuer's data directory, bringing its database up to date.</summary>
    /// <param name="location">The data directory and the issuer's origin.</param>
    /// <param name="cancellationToken">Cancels the open.</param>
    /// <returns>The administration session; dispose it when done.</returns>
    /// <exception cref="IssuerAdministrationException"><see cref="IssuerAdministrationError.DataDirectoryMissing"/>
    /// when the data directory does not exist.</exception>
    public static Task<IssuerAdministration> OpenAsync(IssuerLocation location, CancellationToken cancellationToken) =>
        OpenAsync(location, TimeProvider.System, cancellationToken);

    internal static async Task<IssuerAdministration> OpenAsync(IssuerLocation location, TimeProvider time, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(location);
        ArgumentNullException.ThrowIfNull(time);

        if (!Directory.Exists(location.DataDirectory))
        {
            throw new IssuerAdministrationException(
                IssuerAdministrationError.DataDirectoryMissing,
                $"The issuer's data directory '{location.DataDirectory}' does not exist.");
        }

        var issuer = location.Issuer.AbsoluteUri.EndsWith('/') ? location.Issuer : new Uri(location.Issuer.AbsoluteUri + "/");
        var database = Path.Combine(location.DataDirectory, "issuer.db");

        var thumbprint = IssuerSettings.ReadThumbprint(location.KeyProtectionCertificate);
        X509Certificate2? certificate = null;
        if (thumbprint is not null)
        {
            try
            {
                certificate = IssuerKeyRing.LoadCertificate(thumbprint);
            }
            catch (IssuerKeyRingException exception)
            {
                throw new IssuerAdministrationException(IssuerAdministrationError.KeyProtectionCertificateUnavailable, exception.Message);
            }
        }

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(time);
        services.AddDbContext<IssuerDbContext>(options => IssuerDbContext.Configure(options, database));
        services.AddIdentityCore<IssuerUser>().AddEntityFrameworkStores<IssuerDbContext>();
        services.AddOpenIddict().AddCore(core => core.UseEntityFrameworkCore().UseDbContext<IssuerDbContext>());
        IssuerKeyRing.Add(services, IssuerSettings.KeyRingOf(location.DataDirectory), certificate);
        var provider = services.BuildServiceProvider();

        try
        {
            await using var scope = provider.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<IssuerDbContext>().Database
                .MigrateAsync(cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            await provider.DisposeAsync().ConfigureAwait(false);
            throw;
        }

        return new IssuerAdministration(provider, issuer, time, database);
    }

    /// <summary>Creates an account and returns its one-time enrolment link. The person sets their
    /// password through the link, within 15 minutes.</summary>
    /// <param name="name">The account's name.</param>
    /// <param name="cancellationToken">Cancels the operation.</param>
    /// <returns>The enrolment link.</returns>
    /// <exception cref="IssuerAdministrationException"><see cref="IssuerAdministrationError.InvalidName"/>
    /// or <see cref="IssuerAdministrationError.AccountExists"/>.</exception>
    public async Task<EnrolmentLink> EnrolAsync(string name, CancellationToken cancellationToken)
    {
        await using var scope = _services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<IssuerUser>>();
        var database = scope.ServiceProvider.GetRequiredService<IssuerDbContext>();

        RequireValidName(name, users.Options.User.AllowedUserNameCharacters);
        if (await users.FindByNameAsync(name).ConfigureAwait(false) is not null)
        {
            throw new IssuerAdministrationException(IssuerAdministrationError.AccountExists, $"An account named '{name}' exists.");
        }

        await using var transaction = await database.Database.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
        var user = new IssuerUser { UserName = name };
        var created = await users.CreateAsync(user).ConfigureAwait(false);
        if (!created.Succeeded)
        {
            var error = created.Errors.Any(e => e.Code == nameof(IdentityErrorDescriber.DuplicateUserName))
                ? IssuerAdministrationError.AccountExists
                : IssuerAdministrationError.InvalidName;
            throw new IssuerAdministrationException(error, string.Join(" ", created.Errors.Select(e => e.Description)));
        }

        var link = await IssueTicketAsync(database, user.Id, cancellationToken).ConfigureAwait(false);
        await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return link;
    }

    /// <summary>Lists the accounts, by name.</summary>
    /// <param name="cancellationToken">Cancels the operation.</param>
    /// <returns>The accounts.</returns>
    public async Task<IReadOnlyList<IssuerAccount>> ListAsync(CancellationToken cancellationToken)
    {
        await using var scope = _services.CreateAsyncScope();
        var database = scope.ServiceProvider.GetRequiredService<IssuerDbContext>();
        var now = _time.GetUtcNow();

        var users = await database.Users.AsNoTracking().ToListAsync(cancellationToken).ConfigureAwait(false);
        return users
            .OrderBy(user => user.UserName, StringComparer.Ordinal)
            .Select(user => new IssuerAccount(
                user.UserName!,
                user.Id,
                user.PasswordHash is not null && user.TwoFactorEnabled,
                user.LockoutEnd is { } end && end > now ? end : null))
            .ToList();
    }

    /// <inheritdoc/>
    public ValueTask DisposeAsync() => _services.DisposeAsync();

    /// <summary>Writes a new signing key. It is published at once and signs two days later; the key
    /// it replaces stops signing then and stays published until its last access token has expired
    /// (I-K5). A running host picks up both instants without a restart. When a new key is already
    /// waiting to sign, nothing is written and that key is returned. Run it as the host's user: the
    /// key is protected with the host's key ring.</summary>
    /// <param name="cancellationToken">Cancels the operation.</param>
    /// <returns>The new key, when it signs, and the key it replaces.</returns>
    public Task<KeyRotation> RotateKeysAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        using var scope = _services.CreateScope();
        var database = scope.ServiceProvider.GetRequiredService<IssuerDbContext>();
        var protector = scope.ServiceProvider.GetRequiredService<IDataProtectionProvider>()
            .CreateProtector(IssuerKeyRing.Purpose);
        return Task.FromResult(IssuerSigningKeys.Rotate(database, protector, _time.GetUtcNow()));
    }

    /// <summary>Writes a backup of the issuer's database to <paramref name="file"/>: every account,
    /// authenticator and key, with each private key and authenticator key sealed under
    /// <paramref name="passphrase"/> in place of this machine's key ring, so the backup restores on
    /// any machine that has the passphrase (I-K6). The host may be running. Run it as the host's user:
    /// it reads the keys with the host's key ring.</summary>
    /// <param name="file">The backup file; replaced when it exists.</param>
    /// <param name="passphrase">The passphrase a restore will need.</param>
    /// <param name="cancellationToken">Cancels the operation.</param>
    /// <returns>A task that completes when the backup is written.</returns>
    public Task BackupAsync(string file, string passphrase, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrEmpty(file);
        ArgumentException.ThrowIfNullOrEmpty(passphrase);
        cancellationToken.ThrowIfCancellationRequested();
        IssuerBackup.Write(_database, Path.GetFullPath(file), passphrase, _services.GetRequiredService<IDataProtectionProvider>());
        return Task.CompletedTask;
    }

    /// <summary>Replaces the issuer's database with the backup in <paramref name="file"/>, protecting
    /// its keys again with this machine's key ring. The host must be stopped; start it afterwards.
    /// A refused restore leaves the data directory as it was.</summary>
    /// <param name="file">A file written by <see cref="BackupAsync"/>.</param>
    /// <param name="passphrase">The passphrase the backup was written with.</param>
    /// <param name="cancellationToken">Cancels the operation.</param>
    /// <returns>A task that completes when the database is replaced.</returns>
    /// <exception cref="IssuerAdministrationException"><see cref="IssuerAdministrationError.NotABackup"/>,
    /// <see cref="IssuerAdministrationError.WrongPassphrase"/> or
    /// <see cref="IssuerAdministrationError.HostRunning"/>.</exception>
    public Task RestoreAsync(string file, string passphrase, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrEmpty(file);
        ArgumentNullException.ThrowIfNull(passphrase);
        cancellationToken.ThrowIfCancellationRequested();
        IssuerBackup.Restore(Path.GetFullPath(file), passphrase, _database, _services.GetRequiredService<IDataProtectionProvider>());
        return Task.CompletedTask;
    }

    /// <summary>Takes an account back to the start of enrolment and returns its new one-time link.
    /// The person's sessions and refresh tokens stop working, their password and authenticator are
    /// removed, and earlier links are refused; the new link sets both again, within 15 minutes. The
    /// host may be running.</summary>
    /// <param name="name">The account's name.</param>
    /// <param name="cancellationToken">Cancels the operation.</param>
    /// <returns>The new enrolment link.</returns>
    /// <exception cref="IssuerAdministrationException"><see cref="IssuerAdministrationError.NoSuchAccount"/>.</exception>
    public async Task<EnrolmentLink> ResetAsync(string name, CancellationToken cancellationToken)
    {
        await using var scope = _services.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<IssuerUser>>();
        var database = scope.ServiceProvider.GetRequiredService<IssuerDbContext>();
        var user = await users.FindByNameAsync(name).ConfigureAwait(false)
            ?? throw new IssuerAdministrationException(IssuerAdministrationError.NoSuchAccount, $"No account is named '{name}'.");

        await using var transaction = await database.Database.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);

        // The authenticator key and its last accepted step are the account's only stored tokens.
        await database.UserTokens.Where(row => row.UserId == user.Id)
            .ExecuteDeleteAsync(cancellationToken).ConfigureAwait(false);

        user.PasswordHash = null;
        user.TwoFactorEnabled = false;
        user.AccessFailedCount = 0;
        user.LockoutEnd = null;

        // A new stamp ends the issuer session at its next check, which is every request, and
        // refuses any code or refresh token issued before now (I-K4).
        await Require(users.UpdateSecurityStampAsync(user)).ConfigureAwait(false);

        // Every authorization and token for the subject is revoked as well, so nothing issued
        // before the reset is redeemable even by its own record.
        var subject = await users.GetUserIdAsync(user).ConfigureAwait(false);
        await scope.ServiceProvider.GetRequiredService<IOpenIddictAuthorizationManager>()
            .RevokeBySubjectAsync(subject, cancellationToken).ConfigureAwait(false);
        await scope.ServiceProvider.GetRequiredService<IOpenIddictTokenManager>()
            .RevokeBySubjectAsync(subject, cancellationToken).ConfigureAwait(false);

        var link = await IssueTicketAsync(database, user.Id, cancellationToken).ConfigureAwait(false);
        await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return link;
    }

    /// <summary>Replaces the account's tickets with a new one: an earlier link stops working (I-K3).</summary>
    private async Task<EnrolmentLink> IssueTicketAsync(IssuerDbContext database, string userId, CancellationToken cancellationToken)
    {
        await database.EnrolmentTickets.Where(row => row.UserId == userId)
            .ExecuteDeleteAsync(cancellationToken).ConfigureAwait(false);

        var (value, row) = EnrolmentTickets.Issue(userId, _time.GetUtcNow());
        database.EnrolmentTickets.Add(row);
        await database.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        return new EnrolmentLink(new Uri(_issuer, $"account/enrol?ticket={value}"), row.Expires);
    }

    private static async Task Require(Task<IdentityResult> operation)
    {
        var result = await operation.ConfigureAwait(false);
        if (!result.Succeeded)
        {
            throw new InvalidOperationException(string.Join(" ", result.Errors.Select(e => e.Description)));
        }
    }

    private static void RequireValidName(string name, string? allowed)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > MaximumNameLength
            || (allowed is not null && name.Any(character => !allowed.Contains(character, StringComparison.Ordinal))))
        {
            throw new IssuerAdministrationException(
                IssuerAdministrationError.InvalidName,
                $"An account name is 1 to {MaximumNameLength} of the characters {allowed}.");
        }
    }
}

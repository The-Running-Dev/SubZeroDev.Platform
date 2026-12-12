using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.Sqlite;

namespace SubZeroDev.Platform.Issuer;

/// <summary>Another host, or a restore, holds the data directory.</summary>
internal sealed class IssuerDataInUseException(string message) : Exception(message);

/// <summary>The data directory's lock. The running host holds it, and a restore takes it, so a
/// restore can tell that the host is running.</summary>
internal sealed class IssuerDataLock : IDisposable
{
    internal const string FileName = "issuer.lock";

    private readonly FileStream _file;

    private IssuerDataLock(FileStream file) => _file = file;

    /// <summary>Takes the lock on <paramref name="dataDirectory"/>, or returns null when a host or a
    /// restore holds it.</summary>
    internal static IssuerDataLock? TryAcquire(string dataDirectory)
    {
        try
        {
            return new IssuerDataLock(new FileStream(
                Path.Combine(dataDirectory, FileName), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None));
        }
        catch (IOException exception) when (exception is not (DirectoryNotFoundException or FileNotFoundException))
        {
            return null;
        }
    }

    /// <summary>Takes the lock for a starting host.</summary>
    /// <exception cref="IssuerDataInUseException">Another host, or a restore, holds it.</exception>
    internal static IssuerDataLock ForHost(string dataDirectory)
    {
        Directory.CreateDirectory(dataDirectory);
        return TryAcquire(dataDirectory) ?? throw new IssuerDataInUseException(
            $"the issuer's data directory '{dataDirectory}' is in use by another host or by a restore");
    }

    public void Dispose() => _file.Dispose();
}

/// <summary>The issuer's backup file: an SQLite copy of its database in which each private key and
/// authenticator key is an AES-256-GCM envelope under a key derived from a passphrase, in place of a
/// Data Protection payload. Any machine with the passphrase can restore it (I-K6).</summary>
/// <remarks>
/// A <c>backup</c> table holds the format version, the PBKDF2-SHA256 salt and iteration count, and a
/// check envelope that tells a wrong passphrase before anything is written. An envelope is the
/// 12-byte nonce, the 16-byte tag and the ciphertext; its associated data names the row it belongs
/// to, so an envelope moved to another row does not open.
/// </remarks>
internal static class IssuerBackup
{
    internal const int FormatVersion = 1;

    /// <summary>PBKDF2-SHA256 iterations for a new backup; a restore uses the count it records.</summary>
    internal const int Iterations = 600_000;

    private const int SaltBytes = 16;
    private const int KeyBytes = 32;
    private const int NonceBytes = 12;
    private const int TagBytes = 16;
    private const string CheckContext = "backup";

    // Identity's own names for the authenticator key row (UserStoreBase).
    private const string AuthenticatorProvider = "[AspNetUserStore]";
    private const string AuthenticatorName = "AuthenticatorKey";

    /// <summary>Writes a backup of <paramref name="database"/> to <paramref name="file"/>.</summary>
    internal static void Write(string database, string file, string passphrase, IDataProtectionProvider protection)
    {
        var partial = file + ".partial";
        File.Delete(partial);
        try
        {
            using (var copy = Connect(partial, SqliteOpenMode.ReadWriteCreate))
            {
                using (var source = Connect(database, SqliteOpenMode.ReadOnly))
                {
                    source.BackupDatabase(copy);
                }

                var salt = RandomNumberGenerator.GetBytes(SaltBytes);
                var key = Derive(passphrase, salt, Iterations);
                try
                {
                    using var transaction = copy.BeginTransaction();
                    var keys = protection.CreateProtector(IssuerKeyRing.Purpose);
                    foreach (var (id, stored) in Keys(copy, transaction))
                    {
                        var pkcs12 = UnprotectKey(keys, id, stored);
                        try
                        {
                            SetKey(copy, transaction, id, Seal(key, pkcs12, KeyContext(id)));
                        }
                        finally
                        {
                            CryptographicOperations.ZeroMemory(pkcs12);
                        }
                    }

                    var authenticators = protection.CreateProtector(IssuerUserStore.Purpose);
                    foreach (var (user, stored) in Authenticators(copy, transaction))
                    {
                        var clear = Encoding.UTF8.GetBytes(authenticators.Unprotect(stored));
                        try
                        {
                            SetAuthenticator(copy, transaction, user, Convert.ToBase64String(Seal(key, clear, AuthenticatorContext(user))));
                        }
                        finally
                        {
                            CryptographicOperations.ZeroMemory(clear);
                        }
                    }

                    Execute(copy, transaction, "CREATE TABLE backup (version INTEGER NOT NULL, salt BLOB NOT NULL, iterations INTEGER NOT NULL, check_tag BLOB NOT NULL)");
                    Execute(
                        copy,
                        transaction,
                        "INSERT INTO backup (version, salt, iterations, check_tag) VALUES ($version, $salt, $iterations, $check)",
                        ("$version", FormatVersion),
                        ("$salt", salt),
                        ("$iterations", Iterations),
                        ("$check", Seal(key, [], CheckContext)));
                    transaction.Commit();
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(key);
                }

                // One self-contained file, and no freed page still holding a replaced payload.
                Execute(copy, null, "PRAGMA journal_mode = DELETE");
                Execute(copy, null, "VACUUM");
            }

            File.Move(partial, file, overwrite: true);
        }
        catch
        {
            File.Delete(partial);
            throw;
        }
    }

    /// <summary>Replaces <paramref name="database"/> with the backup in <paramref name="file"/>, its
    /// keys protected again with this machine's key ring. Nothing in the data directory changes
    /// unless the file is a backup, the passphrase opens it, and no host is running.</summary>
    internal static void Restore(string file, string passphrase, string database, IDataProtectionProvider protection)
    {
        var key = Unlock(file, passphrase);
        try
        {
            using var held = IssuerDataLock.TryAcquire(Path.GetDirectoryName(Path.GetFullPath(database))!)
                ?? throw new IssuerAdministrationException(
                    IssuerAdministrationError.HostRunning,
                    "The issuer's host is running; stop it before restoring.");

            var partial = database + ".restoring";
            File.Delete(partial);
            try
            {
                using (var copy = Connect(partial, SqliteOpenMode.ReadWriteCreate))
                {
                    using (var backup = Connect(file, SqliteOpenMode.ReadOnly))
                    {
                        backup.BackupDatabase(copy);
                    }

                    using (var transaction = copy.BeginTransaction())
                    {
                        var keys = protection.CreateProtector(IssuerKeyRing.Purpose);
                        foreach (var (id, envelope) in Keys(copy, transaction))
                        {
                            var pkcs12 = OpenEnvelope(key, envelope, KeyContext(id));
                            try
                            {
                                SetKey(copy, transaction, id, keys.Protect(pkcs12));
                            }
                            finally
                            {
                                CryptographicOperations.ZeroMemory(pkcs12);
                            }
                        }

                        var authenticators = protection.CreateProtector(IssuerUserStore.Purpose);
                        foreach (var (user, envelope) in Authenticators(copy, transaction))
                        {
                            var clear = OpenEnvelope(key, FromBase64(envelope), AuthenticatorContext(user));
                            try
                            {
                                SetAuthenticator(copy, transaction, user, authenticators.Protect(Encoding.UTF8.GetString(clear)));
                            }
                            finally
                            {
                                CryptographicOperations.ZeroMemory(clear);
                            }
                        }

                        Execute(copy, transaction, "DROP TABLE backup");
                        transaction.Commit();
                    }

                    Execute(copy, null, "VACUUM");
                }

                // Pooled connections to the replaced database would keep reading it.
                using (var pooled = new SqliteConnection(IssuerDbContext.ConnectionString(database)))
                {
                    SqliteConnection.ClearPool(pooled);
                }

                File.Move(partial, database, overwrite: true);
            }
            catch
            {
                File.Delete(partial);
                throw;
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
        }
    }

    /// <summary>Reads the backup's header and returns its key, without writing anywhere.</summary>
    private static byte[] Unlock(string file, string passphrase)
    {
        byte[] salt;
        int iterations;
        byte[] check;
        try
        {
            if (!File.Exists(file))
            {
                throw NotABackup(file);
            }

            using var backup = Connect(file, SqliteOpenMode.ReadOnly);
            using var command = backup.CreateCommand();
            command.CommandText = "SELECT version, salt, iterations, check_tag FROM backup";
            using var reader = command.ExecuteReader();
            if (!reader.Read() || reader.GetInt32(0) != FormatVersion)
            {
                throw NotABackup(file);
            }

            salt = (byte[])reader.GetValue(1);
            iterations = reader.GetInt32(2);
            check = (byte[])reader.GetValue(3);
        }
        catch (Exception exception) when (exception is SqliteException or InvalidCastException)
        {
            throw NotABackup(file);
        }

        var key = Derive(passphrase, salt, iterations);
        try
        {
            OpenEnvelope(key, check, CheckContext);
        }
        catch (IssuerAdministrationException)
        {
            CryptographicOperations.ZeroMemory(key);
            throw new IssuerAdministrationException(
                IssuerAdministrationError.WrongPassphrase, "The passphrase does not open this backup.");
        }

        return key;
    }

    private static byte[] Derive(string passphrase, byte[] salt, int iterations) =>
        Rfc2898DeriveBytes.Pbkdf2(Encoding.UTF8.GetBytes(passphrase), salt, iterations, HashAlgorithmName.SHA256, KeyBytes);

    private static byte[] Seal(byte[] key, ReadOnlySpan<byte> clear, string context)
    {
        var envelope = new byte[NonceBytes + TagBytes + clear.Length];
        RandomNumberGenerator.Fill(envelope.AsSpan(0, NonceBytes));
        using var aes = new AesGcm(key, TagBytes);
        aes.Encrypt(
            envelope.AsSpan(0, NonceBytes),
            clear,
            envelope.AsSpan(NonceBytes + TagBytes),
            envelope.AsSpan(NonceBytes, TagBytes),
            Encoding.UTF8.GetBytes(context));
        return envelope;
    }

    /// <summary>Opens an envelope; one that does not open is not this backup's.</summary>
    private static byte[] OpenEnvelope(byte[] key, byte[] envelope, string context)
    {
        if (envelope.Length < NonceBytes + TagBytes)
        {
            throw new IssuerAdministrationException(IssuerAdministrationError.NotABackup, "The backup is damaged.");
        }

        var clear = new byte[envelope.Length - NonceBytes - TagBytes];
        try
        {
            using var aes = new AesGcm(key, TagBytes);
            aes.Decrypt(
                envelope.AsSpan(0, NonceBytes),
                envelope.AsSpan(NonceBytes + TagBytes),
                envelope.AsSpan(NonceBytes, TagBytes),
                clear,
                Encoding.UTF8.GetBytes(context));
            return clear;
        }
        catch (CryptographicException)
        {
            throw new IssuerAdministrationException(IssuerAdministrationError.NotABackup, "The backup is damaged.");
        }
    }

    private static byte[] FromBase64(string value)
    {
        try
        {
            return Convert.FromBase64String(value);
        }
        catch (FormatException)
        {
            throw new IssuerAdministrationException(IssuerAdministrationError.NotABackup, "The backup is damaged.");
        }
    }

    private static byte[] UnprotectKey(IDataProtector protector, string id, byte[] stored)
    {
        try
        {
            return protector.Unprotect(stored);
        }
        catch (CryptographicException exception)
        {
            throw new IssuerKeyRingException(IssuerSigningKeys.Unreadable(id), exception);
        }
    }

    private static string KeyContext(string id) => "IssuerKeys:" + id;

    private static string AuthenticatorContext(string user) => "AuthenticatorKey:" + user;

    private static IssuerAdministrationException NotABackup(string file) =>
        new(IssuerAdministrationError.NotABackup, $"'{file}' is not an issuer backup.");

    private static SqliteConnection Connect(string path, SqliteOpenMode mode)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = mode,
            Pooling = false,
        }.ToString());
        connection.Open();
        return connection;
    }

    private static List<(string Id, byte[] Stored)> Keys(SqliteConnection connection, SqliteTransaction transaction)
    {
        using var command = Command(connection, transaction, "SELECT Id, ProtectedKey FROM IssuerKeys");
        using var reader = command.ExecuteReader();
        var rows = new List<(string, byte[])>();
        while (reader.Read())
        {
            rows.Add((reader.GetString(0), (byte[])reader.GetValue(1)));
        }

        return rows;
    }

    private static List<(string User, string Stored)> Authenticators(SqliteConnection connection, SqliteTransaction transaction)
    {
        using var command = Command(
            connection,
            transaction,
            "SELECT UserId, Value FROM AspNetUserTokens WHERE LoginProvider = $provider AND Name = $name AND Value IS NOT NULL",
            ("$provider", AuthenticatorProvider),
            ("$name", AuthenticatorName));
        using var reader = command.ExecuteReader();
        var rows = new List<(string, string)>();
        while (reader.Read())
        {
            rows.Add((reader.GetString(0), reader.GetString(1)));
        }

        return rows;
    }

    private static void SetKey(SqliteConnection connection, SqliteTransaction transaction, string id, byte[] value) =>
        Execute(connection, transaction, "UPDATE IssuerKeys SET ProtectedKey = $value WHERE Id = $id", ("$value", value), ("$id", id));

    private static void SetAuthenticator(SqliteConnection connection, SqliteTransaction transaction, string user, string value) =>
        Execute(
            connection,
            transaction,
            "UPDATE AspNetUserTokens SET Value = $value WHERE UserId = $user AND LoginProvider = $provider AND Name = $name",
            ("$value", value),
            ("$user", user),
            ("$provider", AuthenticatorProvider),
            ("$name", AuthenticatorName));

    private static void Execute(SqliteConnection connection, SqliteTransaction? transaction, string sql, params (string Name, object Value)[] parameters)
    {
        using var command = Command(connection, transaction, sql, parameters);
        command.ExecuteNonQuery();
    }

    private static SqliteCommand Command(SqliteConnection connection, SqliteTransaction? transaction, string sql, params (string Name, object Value)[] parameters)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        foreach (var (name, value) in parameters)
        {
            command.Parameters.AddWithValue(name, value);
        }

        return command;
    }
}

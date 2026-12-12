using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;

namespace SubZeroDev.Platform.Issuer;

/// <summary>An issuer account. Identity's user, with nothing added: the issuer holds no profile,
/// role or permission (I-K7).</summary>
internal sealed class IssuerUser : IdentityUser
{
}

/// <summary>A signing or encryption key. The private key is a Data Protection payload, never clear
/// (I-K6).</summary>
internal sealed class IssuerKey
{
    /// <summary>The key id: the certificate's thumbprint, which is the <c>kid</c> tokens carry.</summary>
    public required string Id { get; set; }

    /// <summary><c>sig</c> or <c>enc</c>.</summary>
    public required string Use { get; set; }

    /// <summary>The JOSE algorithm.</summary>
    public required string Algorithm { get; set; }

    /// <summary>The PKCS #12 export of the self-signed certificate, protected by Data Protection.</summary>
    public required byte[] ProtectedKey { get; set; }

    /// <summary>When the key was made.</summary>
    public DateTimeOffset Created { get; set; }

    /// <summary>When the key may first be used (issuer K5's rollover; equal to <see cref="Created"/>
    /// for the first key).</summary>
    public DateTimeOffset Activates { get; set; }

    /// <summary>When the key stops being used, or null while it is current.</summary>
    public DateTimeOffset? Retires { get; set; }
}

/// <summary>An enrolment ticket. Only the SHA-256 of the ticket is stored.</summary>
internal sealed class EnrolmentTicket
{
    /// <summary>SHA-256 of the 32 random bytes in the link, hex.</summary>
    public required string Hash { get; set; }

    /// <summary>The account the ticket enrols.</summary>
    public required string UserId { get; set; }

    /// <summary>The ticket does not work at or after this instant.</summary>
    public DateTimeOffset Expires { get; set; }
}

/// <summary>The issuer database: Identity's users, OpenIddict's applications, authorizations and
/// tokens, and the issuer's own keys and enrolment tickets.</summary>
internal sealed class IssuerDbContext(DbContextOptions<IssuerDbContext> options) : IdentityUserContext<IssuerUser>(options)
{
    public DbSet<IssuerKey> IssuerKeys => Set<IssuerKey>();

    public DbSet<EnrolmentTicket> EnrolmentTickets => Set<EnrolmentTicket>();

    protected override void OnModelCreating(ModelBuilder builder)
    {
        base.OnModelCreating(builder);
        builder.UseOpenIddict();

        builder.Entity<IssuerKey>(key =>
        {
            key.ToTable("IssuerKeys");
            key.HasKey(k => k.Id);
            key.Property(k => k.Id).HasMaxLength(64);
            key.Property(k => k.Use).HasMaxLength(8);
            key.Property(k => k.Algorithm).HasMaxLength(16);
        });

        builder.Entity<EnrolmentTicket>(ticket =>
        {
            ticket.ToTable("EnrolmentTickets");
            ticket.HasKey(t => t.Hash);
            ticket.Property(t => t.Hash).HasMaxLength(64);
            ticket.HasIndex(t => t.UserId);
            ticket.HasOne<IssuerUser>().WithMany().HasForeignKey(t => t.UserId).OnDelete(DeleteBehavior.Cascade);
        });

        // SQLite orders and compares DateTimeOffset only as text, so instants are stored as UTC ticks.
        foreach (var entity in builder.Model.GetEntityTypes())
        {
            foreach (var property in entity.GetProperties())
            {
                if (property.ClrType == typeof(DateTimeOffset) || property.ClrType == typeof(DateTimeOffset?))
                {
                    property.SetValueConverter(new DateTimeOffsetToBinaryConverter());
                }
            }
        }
    }

    /// <summary>The options for a database at <paramref name="path"/>.</summary>
    internal static void Configure(DbContextOptionsBuilder options, string path)
    {
        // OpenIddict's entities come in through the model (OnModelCreating), not the options.
        options.UseSqlite(ConnectionString(path));
    }

    /// <summary>The connection string for a database at <paramref name="path"/>; also the key of its
    /// connection pool.</summary>
    internal static string ConnectionString(string path) => $"Data Source={path};Foreign Keys=True";
}

/// <summary>Lets <c>dotnet ef migrations add</c> build the context without a host.</summary>
internal sealed class IssuerDbContextDesignTimeFactory : IDesignTimeDbContextFactory<IssuerDbContext>
{
    public IssuerDbContext CreateDbContext(string[] args)
    {
        var options = new DbContextOptionsBuilder<IssuerDbContext>();
        IssuerDbContext.Configure(options, "issuer-design.db");
        return new IssuerDbContext(options.Options);
    }
}

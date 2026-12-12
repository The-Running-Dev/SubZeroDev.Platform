using System.Buffers.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using QRCoder;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Hosting;

namespace SubZeroDev.Platform.Issuer;

/// <summary>Enrolment tickets: 32 random bytes in the link, their SHA-256 in the database (I-K3).</summary>
internal static class EnrolmentTickets
{
    /// <summary>Makes a ticket for <paramref name="userId"/>, returning the link's value and the row.</summary>
    internal static (string Value, EnrolmentTicket Row) Issue(string userId, DateTimeOffset now)
    {
        var value = Base64Url.EncodeToString(RandomNumberGenerator.GetBytes(32));
        return (value, new EnrolmentTicket { Hash = Hash(value), UserId = userId, Expires = now + IssuerSettings.TicketLifetime });
    }

    internal static string Hash(string value) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    /// <summary>The live ticket with this value, or null: unknown, used, replaced and expired tickets
    /// are all the same null.</summary>
    internal static async Task<EnrolmentTicket?> FindAsync(IssuerDbContext database, string? value, DateTimeOffset now, CancellationToken cancellationToken)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 64)
        {
            return null;
        }

        var hash = Hash(value);
        var ticket = await database.EnrolmentTickets.AsNoTracking()
            .SingleOrDefaultAsync(row => row.Hash == hash, cancellationToken).ConfigureAwait(false);
        return ticket is not null && ticket.Expires > now ? ticket : null;
    }
}

/// <summary>The authenticator key between the enrolment page and its form: protected for that ticket
/// and the ticket's lifetime, so it is never stored before a code from it verifies.</summary>
internal static class EnrolmentKey
{
    private const string Purpose = "SubZeroDev.Platform.Issuer.EnrolmentKey";

    internal static string Protect(HttpContext context, string ticket, string key) =>
        Protector(context, ticket).Protect(key, IssuerSettings.TicketLifetime);

    /// <summary>The key, or null when the field is missing, altered, for another ticket or expired.</summary>
    internal static string? Unprotect(HttpContext context, string ticket, string value)
    {
        if (value.Length == 0)
        {
            return null;
        }

        try
        {
            return Protector(context, ticket).Unprotect(value);
        }
        catch (CryptographicException)
        {
            return null;
        }
    }

    private static ITimeLimitedDataProtector Protector(HttpContext context, string ticket) =>
        context.RequestServices.GetRequiredService<IDataProtectionProvider>()
            .CreateProtector(Purpose, EnrolmentTickets.Hash(ticket))
            .ToTimeLimitedDataProtector();
}

/// <summary>The issuer's own pages: sign-in and enrolment. Server-rendered, with antiforgery, a
/// restrictive content security policy and no script.</summary>
internal static class AccountPages
{
    internal const string SignInPath = "/account/sign-in";
    internal const string EnrolPath = "/account/enrol";
    internal const string SignInFailed = "Sign-in failed.";
    internal const string LinkInvalid = "This link is no longer valid; ask the administrator for a new one.";

    private const string Exemption =
        "The issuer's own page: its caller is signing in or enrolling, and has no platform identity yet.";

    private const string Policy = "default-src 'none'; img-src data:; frame-ancestors 'none'; base-uri 'none'";

    internal static void Map(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet(SignInPath, SignInFormAsync).ExemptFromPlatformAuthorization(Exemption);
        endpoints.MapPost(SignInPath, SignInAsync).ExemptFromPlatformAuthorization(Exemption);
        endpoints.MapGet(EnrolPath, EnrolFormAsync).ExemptFromPlatformAuthorization(Exemption);
        endpoints.MapPost(EnrolPath, EnrolAsync).ExemptFromPlatformAuthorization(Exemption);
    }

    private static Task SignInFormAsync(HttpContext context)
    {
        var returnUrl = context.Request.Query["returnUrl"].ToString();
        return IsReturnUrl(returnUrl)
            ? SignInPageAsync(context, returnUrl, error: null, StatusCodes.Status200OK)
            : MessageAsync(context, "Sign in", "Start signing in from the application.", StatusCodes.Status400BadRequest);
    }

    private static async Task SignInAsync(HttpContext context)
    {
        if (!await IsGenuineAsync(context).ConfigureAwait(false))
        {
            return;
        }

        var form = context.Request.Form;
        var returnUrl = form["returnUrl"].ToString();
        if (!IsReturnUrl(returnUrl))
        {
            await MessageAsync(context, "Sign in", "Start signing in from the application.", StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        var signIn = context.RequestServices.GetRequiredService<SignInManager<IssuerUser>>();
        if (form.ContainsKey("code"))
        {
            await CodeStepAsync(context, signIn, returnUrl, form["code"].ToString()).ConfigureAwait(false);
            return;
        }

        var name = form["name"].ToString();
        var password = form["password"].ToString();
        var result = name.Length == 0 || password.Length == 0
            ? Microsoft.AspNetCore.Identity.SignInResult.Failed
            : await signIn.PasswordSignInAsync(name, password, isPersistent: false, lockoutOnFailure: true).ConfigureAwait(false);

        if (result.RequiresTwoFactor)
        {
            await CodePageAsync(context, returnUrl, error: null, StatusCodes.Status200OK).ConfigureAwait(false);
            return;
        }

        if (result.Succeeded)
        {
            // Identity signs in an account without two-factor on its password alone. The issuer has
            // no such account (I-K2): one that got here is undone, and fails like any other.
            await context.SignOutAsync(IdentityConstants.ApplicationScheme).ConfigureAwait(false);
        }

        // One message whatever the reason: unknown account, wrong password, locked out.
        await SignInPageAsync(context, returnUrl, SignInFailed, StatusCodes.Status400BadRequest).ConfigureAwait(false);
    }

    /// <summary>The second step: a current code from the account's authenticator. A failure counts
    /// toward the same lockout as a wrong password.</summary>
    private static async Task CodeStepAsync(HttpContext context, SignInManager<IssuerUser> signIn, string returnUrl, string code)
    {
        var result = await signIn.TwoFactorAuthenticatorSignInAsync(
            code.Replace(" ", string.Empty, StringComparison.Ordinal), isPersistent: false, rememberClient: false).ConfigureAwait(false);
        if (result.Succeeded)
        {
            context.Response.Redirect(returnUrl);
            return;
        }

        if (!result.IsLockedOut && await signIn.GetTwoFactorAuthenticationUserAsync().ConfigureAwait(false) is not null)
        {
            await CodePageAsync(context, returnUrl, SignInFailed, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        // Locked out, or the password step has lapsed: start again, with the same message.
        await context.SignOutAsync(IdentityConstants.TwoFactorUserIdScheme).ConfigureAwait(false);
        await SignInPageAsync(context, returnUrl, SignInFailed, StatusCodes.Status400BadRequest).ConfigureAwait(false);
    }

    private static async Task EnrolFormAsync(HttpContext context)
    {
        var value = context.Request.Query["ticket"].ToString();
        var account = await EnrollingAsync(context, value).ConfigureAwait(false);
        if (account is null)
        {
            await MessageAsync(context, "Enrol", LinkInvalid, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        // A fresh authenticator key on every visit; it is stored only once a code from it verifies.
        await EnrolPageAsync(context, value, account.UserName!, Totp.NewKey(), error: null, StatusCodes.Status200OK).ConfigureAwait(false);
    }

    private static async Task EnrolAsync(HttpContext context)
    {
        if (!await IsGenuineAsync(context).ConfigureAwait(false))
        {
            return;
        }

        var form = context.Request.Form;
        var value = form["ticket"].ToString();
        var user = await EnrollingAsync(context, value).ConfigureAwait(false);
        if (user is null)
        {
            await MessageAsync(context, "Enrol", LinkInvalid, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        var name = user.UserName!;
        var key = EnrolmentKey.Unprotect(context, value, form["key"].ToString());
        if (key is null)
        {
            await EnrolPageAsync(context, value, name, Totp.NewKey(), "The page has expired. Scan the new code and try again.", StatusCodes.Status400BadRequest)
                .ConfigureAwait(false);
            return;
        }

        var password = form["password"].ToString();
        if (!string.Equals(password, form["confirm"].ToString(), StringComparison.Ordinal))
        {
            await EnrolPageAsync(context, value, name, key, "The passwords do not match.", StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        // Enrolment is not complete until a code from the new authenticator verifies (I-K2).
        var clock = context.RequestServices.GetRequiredService<IClock>();
        var code = form["code"].ToString().Replace(" ", string.Empty, StringComparison.Ordinal);
        var step = Totp.Match(key, code, clock.UtcNow, long.MinValue);
        if (step is null)
        {
            await EnrolPageAsync(context, value, name, key, "The code does not match. Check the authenticator and try again.", StatusCodes.Status400BadRequest)
                .ConfigureAwait(false);
            return;
        }

        // Password, authenticator and the ticket's end are one change: a rejected password, or any
        // failure, leaves the account and the ticket as they were.
        var database = context.RequestServices.GetRequiredService<IssuerDbContext>();
        var users = context.RequestServices.GetRequiredService<UserManager<IssuerUser>>();
        var keys = (IUserAuthenticatorKeyStore<IssuerUser>)context.RequestServices.GetRequiredService<IUserStore<IssuerUser>>();
        await using var transaction = await database.Database.BeginTransactionAsync(context.RequestAborted).ConfigureAwait(false);

        var added = await users.AddPasswordAsync(user, password).ConfigureAwait(false);
        if (!added.Succeeded)
        {
            // A rejected password keeps the ticket: the person tries again from the same link.
            var reason = string.Join(" ", added.Errors.Select(error => error.Description));
            await EnrolPageAsync(context, value, name, key, reason, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        await keys.SetAuthenticatorKeyAsync(user, key, context.RequestAborted).ConfigureAwait(false);
        var completed =
            (await users.SetAuthenticationTokenAsync(
                user,
                IssuerAuthenticatorTokenProvider.LoginProvider,
                IssuerAuthenticatorTokenProvider.LastStepName,
                step.Value.ToString(CultureInfo.InvariantCulture)).ConfigureAwait(false)).Succeeded
            && (await users.SetTwoFactorEnabledAsync(user, true).ConfigureAwait(false)).Succeeded
            && (await users.UpdateSecurityStampAsync(user).ConfigureAwait(false)).Succeeded;
        if (!completed)
        {
            await MessageAsync(context, "Enrol", "Enrolment could not be completed. Open the link again.", StatusCodes.Status409Conflict)
                .ConfigureAwait(false);
            return;
        }

        // The ticket works once (I-K3): every ticket for the account goes with it.
        await database.EnrolmentTickets.Where(row => row.UserId == user.Id)
            .ExecuteDeleteAsync(context.RequestAborted).ConfigureAwait(false);
        await transaction.CommitAsync(context.RequestAborted).ConfigureAwait(false);

        await MessageAsync(context, "Enrolled", "Your account is ready. Return to the application to sign in.", StatusCodes.Status200OK)
            .ConfigureAwait(false);
    }

    /// <summary>The account a live ticket enrols, or null for any ticket that is not live.</summary>
    private static async Task<IssuerUser?> EnrollingAsync(HttpContext context, string value)
    {
        var ticket = await LiveTicketAsync(context, value).ConfigureAwait(false);
        return ticket is null
            ? null
            : await context.RequestServices.GetRequiredService<UserManager<IssuerUser>>().FindByIdAsync(ticket.UserId).ConfigureAwait(false);
    }

    private static Task<EnrolmentTicket?> LiveTicketAsync(HttpContext context, string value)
    {
        var database = context.RequestServices.GetRequiredService<IssuerDbContext>();
        var clock = context.RequestServices.GetRequiredService<IClock>();
        return EnrolmentTickets.FindAsync(database, value, clock.UtcNow, context.RequestAborted);
    }

    /// <summary>Only a local path back into the authorization endpoint: the page is never an open
    /// redirect.</summary>
    private static bool IsReturnUrl(string returnUrl) =>
        returnUrl.StartsWith("/connect/authorize", StringComparison.Ordinal)
        && !returnUrl.StartsWith("//", StringComparison.Ordinal)
        && !returnUrl.Contains('\\', StringComparison.Ordinal);

    private static async Task<bool> IsGenuineAsync(HttpContext context)
    {
        if (!context.Request.HasFormContentType)
        {
            await MessageAsync(context, "Error", "The request could not be processed.", StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return false;
        }

        var antiforgery = context.RequestServices.GetRequiredService<IAntiforgery>();
        if (await antiforgery.IsRequestValidAsync(context).ConfigureAwait(false))
        {
            return true;
        }

        await MessageAsync(context, "Error", "The form has expired. Go back and try again.", StatusCodes.Status400BadRequest).ConfigureAwait(false);
        return false;
    }

    private static Task SignInPageAsync(HttpContext context, string returnUrl, string? error, int status) =>
        PageAsync(context, "Sign in", status, html =>
        {
            Error(html, error);
            html.Append("<form method=\"post\" action=\"").Append(SignInPath).Append("\">");
            Antiforgery(context, html);
            Hidden(html, "returnUrl", returnUrl);
            html.Append("<label>Name <input name=\"name\" autocomplete=\"username\" required></label>");
            html.Append("<label>Password <input name=\"password\" type=\"password\" autocomplete=\"current-password\" required></label>");
            html.Append("<button type=\"submit\">Sign in</button></form>");
        });

    private static Task CodePageAsync(HttpContext context, string returnUrl, string? error, int status) =>
        PageAsync(context, "Sign in", status, html =>
        {
            Error(html, error);
            html.Append("<form method=\"post\" action=\"").Append(SignInPath).Append("\">");
            Antiforgery(context, html);
            Hidden(html, "returnUrl", returnUrl);
            html.Append("<label>Code from your authenticator <input name=\"code\" inputmode=\"numeric\" autocomplete=\"one-time-code\" required></label>");
            html.Append("<button type=\"submit\">Sign in</button></form>");
        });

    private static Task EnrolPageAsync(HttpContext context, string ticket, string name, string key, string? error, int status)
    {
        var settings = context.RequestServices.GetRequiredService<IssuerSettings>();
        var label = settings.Issuer.Host;
        var uri = $"otpauth://totp/{Uri.EscapeDataString(label)}:{Uri.EscapeDataString(name)}"
            + $"?secret={key}&issuer={Uri.EscapeDataString(label)}&algorithm=SHA1&digits=6&period={Totp.StepSeconds}";

        return PageAsync(context, "Enrol", status, html =>
        {
            Error(html, error);
            html.Append("<p>Account: <strong id=\"account\">").Append(HtmlEncoder.Default.Encode(name)).Append("</strong></p>");
            html.Append("<p>Add this account to an authenticator app: scan the code, or enter the key.</p>");
            html.Append("<img id=\"authenticator-qr\" alt=\"QR code of the authenticator key\" src=\"")
                .Append(QrImage(uri))
                .Append("\">");
            html.Append("<p>Key: <code id=\"authenticator-key\">").Append(Grouped(key)).Append("</code></p>");
            html.Append("<form method=\"post\" action=\"").Append(EnrolPath).Append("\">");
            Antiforgery(context, html);
            Hidden(html, "ticket", ticket);
            Hidden(html, "key", EnrolmentKey.Protect(context, ticket, key));
            html.Append("<label>Password <input name=\"password\" type=\"password\" autocomplete=\"new-password\" required></label>");
            html.Append("<label>Confirm password <input name=\"confirm\" type=\"password\" autocomplete=\"new-password\" required></label>");
            html.Append("<label>Code from the authenticator <input name=\"code\" inputmode=\"numeric\" autocomplete=\"one-time-code\" required></label>");
            html.Append("<button type=\"submit\">Finish enrolment</button></form>");
        });
    }

    /// <summary>The QR code as an SVG data URI: the page's policy admits <c>data:</c> images and
    /// nothing else.</summary>
    private static string QrImage(string uri)
    {
        using var generator = new QRCodeGenerator();
        using var data = generator.CreateQrCode(uri, QRCodeGenerator.ECCLevel.M);
        using var svg = new SvgQRCode(data);
        var graphic = svg.GetGraphic(4);
        return "data:image/svg+xml;base64," + Convert.ToBase64String(Encoding.UTF8.GetBytes(graphic));
    }

    private static string Grouped(string key) =>
        string.Join(' ', key.Chunk(4).Select(group => new string(group)));

    private static Task MessageAsync(HttpContext context, string title, string message, int status) =>
        PageAsync(context, title, status, html => html.Append("<p>").Append(HtmlEncoder.Default.Encode(message)).Append("</p>"));

    private static async Task PageAsync(HttpContext context, string title, int status, Action<StringBuilder> body)
    {
        var html = new StringBuilder();
        html.Append("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>")
            .Append(HtmlEncoder.Default.Encode(title))
            .Append("</title></head><body><h1>")
            .Append(HtmlEncoder.Default.Encode(title))
            .Append("</h1>");
        body(html);
        html.Append("</body></html>");

        context.Response.StatusCode = status;
        context.Response.ContentType = "text/html; charset=utf-8";
        context.Response.Headers.ContentSecurityPolicy = Policy;
        context.Response.Headers.XContentTypeOptions = "nosniff";
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "no-referrer";
        await context.Response.WriteAsync(html.ToString(), context.RequestAborted).ConfigureAwait(false);
    }

    private static void Error(StringBuilder html, string? error)
    {
        if (error is not null)
        {
            html.Append("<p role=\"alert\">").Append(HtmlEncoder.Default.Encode(error)).Append("</p>");
        }
    }

    private static void Antiforgery(HttpContext context, StringBuilder html)
    {
        var tokens = context.RequestServices.GetRequiredService<IAntiforgery>().GetAndStoreTokens(context);
        Hidden(html, tokens.FormFieldName, tokens.RequestToken ?? string.Empty);
    }

    private static void Hidden(StringBuilder html, string name, string value) =>
        html.Append("<input type=\"hidden\" name=\"")
            .Append(HtmlEncoder.Default.Encode(name))
            .Append("\" value=\"")
            .Append(HtmlEncoder.Default.Encode(value))
            .Append("\">");
}

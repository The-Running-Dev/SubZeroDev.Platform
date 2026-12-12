using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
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
        var name = form["name"].ToString();
        var password = form["password"].ToString();
        var result = name.Length == 0 || password.Length == 0
            ? Microsoft.AspNetCore.Identity.SignInResult.Failed
            : await signIn.PasswordSignInAsync(name, password, isPersistent: false, lockoutOnFailure: true).ConfigureAwait(false);

        if (result.Succeeded)
        {
            context.Response.Redirect(returnUrl);
            return;
        }

        // One message whatever the reason: unknown account, wrong password, locked out.
        await SignInPageAsync(context, returnUrl, SignInFailed, StatusCodes.Status400BadRequest).ConfigureAwait(false);
    }

    private static async Task EnrolFormAsync(HttpContext context)
    {
        var value = context.Request.Query["ticket"].ToString();
        if (await LiveTicketAsync(context, value).ConfigureAwait(false) is null)
        {
            await MessageAsync(context, "Enrol", LinkInvalid, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        await EnrolPageAsync(context, value, error: null, StatusCodes.Status200OK).ConfigureAwait(false);
    }

    private static async Task EnrolAsync(HttpContext context)
    {
        if (!await IsGenuineAsync(context).ConfigureAwait(false))
        {
            return;
        }

        var form = context.Request.Form;
        var value = form["ticket"].ToString();
        var ticket = await LiveTicketAsync(context, value).ConfigureAwait(false);
        if (ticket is null)
        {
            await MessageAsync(context, "Enrol", LinkInvalid, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        var password = form["password"].ToString();
        if (!string.Equals(password, form["confirm"].ToString(), StringComparison.Ordinal))
        {
            await EnrolPageAsync(context, value, "The passwords do not match.", StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        var users = context.RequestServices.GetRequiredService<UserManager<IssuerUser>>();
        var user = await users.FindByIdAsync(ticket.UserId).ConfigureAwait(false);
        if (user is null)
        {
            await MessageAsync(context, "Enrol", LinkInvalid, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        var added = await users.AddPasswordAsync(user, password).ConfigureAwait(false);
        if (!added.Succeeded)
        {
            // A rejected password keeps the ticket: the person tries again from the same link.
            var reason = string.Join(" ", added.Errors.Select(error => error.Description));
            await EnrolPageAsync(context, value, reason, StatusCodes.Status400BadRequest).ConfigureAwait(false);
            return;
        }

        // The ticket works once (I-K3): every ticket for the account goes with it.
        var database = context.RequestServices.GetRequiredService<IssuerDbContext>();
        await database.EnrolmentTickets.Where(row => row.UserId == user.Id)
            .ExecuteDeleteAsync(context.RequestAborted).ConfigureAwait(false);
        await users.UpdateSecurityStampAsync(user).ConfigureAwait(false);

        await MessageAsync(context, "Enrolled", "Your account is ready. Return to the application to sign in.", StatusCodes.Status200OK)
            .ConfigureAwait(false);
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

    private static Task EnrolPageAsync(HttpContext context, string ticket, string? error, int status) =>
        PageAsync(context, "Enrol", status, html =>
        {
            Error(html, error);
            html.Append("<form method=\"post\" action=\"").Append(EnrolPath).Append("\">");
            Antiforgery(context, html);
            Hidden(html, "ticket", ticket);
            html.Append("<label>Password <input name=\"password\" type=\"password\" autocomplete=\"new-password\" required></label>");
            html.Append("<label>Confirm password <input name=\"confirm\" type=\"password\" autocomplete=\"new-password\" required></label>");
            html.Append("<button type=\"submit\">Set password</button></form>");
        });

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

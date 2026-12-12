using System.Globalization;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using OpenIddict.Abstractions;
using OpenIddict.Server.AspNetCore;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Hosting;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace SubZeroDev.Platform.Issuer;

/// <summary>The protocol endpoints. OpenIddict validates each request before it reaches these
/// handlers (client, redirect, proof key, grant); the handlers decide who is signed in and what the
/// tokens say.</summary>
internal static class IssuerEndpoints
{
    internal const string Exemption =
        "The issuer's protocol endpoint: its caller is not yet signed in, and OpenIddict authenticates the request itself.";

    private const string AuthenticationType = "SubZeroDev.Platform.Issuer";

    /// <summary>The private claim carrying the sign-in instant, in Unix seconds, in codes and refresh tokens.</summary>
    private const string SignedInClaim = "issuer_signed_in";

    /// <summary>The private claim carrying <see cref="Stamp"/> in codes and refresh tokens.</summary>
    private const string StampClaim = "issuer_stamp";

    /// <summary>The published key set, relative to the issuer.</summary>
    internal const string KeySetPath = ".well-known/jwks";

    internal static void Map(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/" + KeySetPath, (Func<HttpContext, IResult>)(context =>
                Results.Text(context.RequestServices.GetRequiredService<IssuerKeyStore>().KeySet, "application/json")))
            .ExemptFromPlatformAuthorization("The issuer's published key set: public keys, read by any validator.");
        endpoints.MapMethods("/connect/authorize", [HttpMethods.Get, HttpMethods.Post], (Func<HttpContext, Task<IResult>>)AuthorizeAsync)
            .ExemptFromPlatformAuthorization(Exemption);
        endpoints.MapPost("/connect/token", (Func<HttpContext, Task<IResult>>)TokenAsync)
            .ExemptFromPlatformAuthorization(Exemption);
        endpoints.MapMethods("/connect/endsession", [HttpMethods.Get, HttpMethods.Post], (Func<HttpContext, Task<IResult>>)EndSessionAsync)
            .ExemptFromPlatformAuthorization(Exemption);
    }

    private static async Task<IResult> AuthorizeAsync(HttpContext context)
    {
        var request = context.GetOpenIddictServerRequest()
            ?? throw new InvalidOperationException("The OpenID Connect request cannot be retrieved.");

        var session = await context.AuthenticateAsync(IdentityConstants.ApplicationScheme).ConfigureAwait(false);
        var users = context.RequestServices.GetRequiredService<UserManager<IssuerUser>>();
        var user = session.Succeeded ? await users.GetUserAsync(session.Principal).ConfigureAwait(false) : null;

        if (user is null || !await MaySignInAsync(users, user).ConfigureAwait(false))
        {
            // The sign-in page sends the browser back here, with the same request, once signed in.
            var returnUrl = context.Request.PathBase + context.Request.Path + (HttpMethods.IsPost(context.Request.Method)
                ? QueryString.Create(context.Request.Form.Select(field => KeyValuePair.Create(field.Key, field.Value)))
                : context.Request.QueryString);
            return Results.Redirect(AccountPages.SignInPath + QueryString.Create("returnUrl", returnUrl));
        }

        // The session's end is fixed at sign-in plus 8 hours (it does not slide), so it names the
        // sign-in that every token from this code descends from.
        var signedIn = session.Properties!.ExpiresUtc!.Value - IssuerSettings.SessionLifetime;
        var settings = context.RequestServices.GetRequiredService<IssuerSettings>();
        var principal = Principal(user, signedIn);
        principal.SetScopes(request.GetScopes());
        principal.SetResources(settings.Audience);
        return Results.SignIn(principal, properties: null, OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    private static async Task<IResult> TokenAsync(HttpContext context)
    {
        var request = context.GetOpenIddictServerRequest()
            ?? throw new InvalidOperationException("The OpenID Connect request cannot be retrieved.");
        if (!request.IsAuthorizationCodeGrantType() && !request.IsRefreshTokenGrantType())
        {
            return Refuse(Errors.UnsupportedGrantType, "The grant type is not supported.");
        }

        var redeemed = (await context.AuthenticateAsync(OpenIddictServerAspNetCoreDefaults.AuthenticationScheme).ConfigureAwait(false)).Principal
            ?? throw new InvalidOperationException("OpenIddict validated the grant but returned no principal.");
        var users = context.RequestServices.GetRequiredService<UserManager<IssuerUser>>();
        var subject = redeemed.GetClaim(Claims.Subject);
        var user = subject is null ? null : await users.FindByIdAsync(subject).ConfigureAwait(false);

        // The account may have been removed, reset or locked since the code or refresh token was
        // issued. A reset changes the security stamp, so nothing issued before it is honoured,
        // whether or not its revocation reached the token (I-K4).
        if (user is null || !await MaySignInAsync(users, user).ConfigureAwait(false)
            || !string.Equals(redeemed.GetClaim(StampClaim), Stamp(user), StringComparison.Ordinal))
        {
            return Refuse(Errors.InvalidGrant, "The account is no longer allowed to sign in.");
        }

        // The chain ends 8 hours after the sign-in that started it, however often it is refreshed.
        var signedIn = SignedIn(redeemed);
        var remaining = signedIn + IssuerSettings.RefreshTokenLifetime - context.RequestServices.GetRequiredService<IClock>().UtcNow;
        if (signedIn is null || remaining <= TimeSpan.Zero)
        {
            return Refuse(Errors.InvalidGrant, "The sign-in has expired.");
        }

        var principal = Principal(user, signedIn.Value);
        principal.SetScopes(redeemed.GetScopes());
        principal.SetResources(redeemed.GetResources());
        principal.SetRefreshTokenLifetime(remaining);
        return Results.SignIn(principal, properties: null, OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    private static async Task<IResult> EndSessionAsync(HttpContext context)
    {
        await context.SignOutAsync(IdentityConstants.ApplicationScheme).ConfigureAwait(false);
        return Results.SignOut(
            new AuthenticationProperties { RedirectUri = "/" },
            [OpenIddictServerAspNetCoreDefaults.AuthenticationScheme]);
    }

    /// <summary>Whether a token may be issued for the account: not locked out, with a password and a
    /// verified authenticator (I-K2). The sign-in page already demands both; this holds the endpoints to
    /// it whatever session or code reaches them.</summary>
    internal static async Task<bool> MaySignInAsync(UserManager<IssuerUser> users, IssuerUser user) =>
        user.PasswordHash is not null
        && user.TwoFactorEnabled
        && !string.IsNullOrEmpty(await users.GetAuthenticatorKeyAsync(user).ConfigureAwait(false))
        && !await users.IsLockedOutAsync(user).ConfigureAwait(false);

    /// <summary>The account's identity as tokens carry it: <c>sub</c> and <c>name</c>, nothing else
    /// of the account's own (I-K7). The sign-in instant and a digest of the security stamp ride in
    /// the code and refresh token only, so the token endpoint can hold a chain to its sign-in and
    /// refuse one that predates a reset; no access or identity token carries them.</summary>
    private static ClaimsPrincipal Principal(IssuerUser user, DateTimeOffset signedIn)
    {
        var identity = new ClaimsIdentity(AuthenticationType, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Subject, user.Id);
        identity.SetClaim(Claims.Name, user.UserName);
        identity.SetClaim(SignedInClaim, signedIn.ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture));
        identity.SetClaim(StampClaim, Stamp(user));
        identity.SetDestinations(claim => claim.Type switch
        {
            Claims.Subject or Claims.Name => [Destinations.AccessToken, Destinations.IdentityToken],
            _ => [],
        });

        return new ClaimsPrincipal(identity);
    }

    private static DateTimeOffset? SignedIn(ClaimsPrincipal principal) =>
        long.TryParse(principal.GetClaim(SignedInClaim), NumberStyles.None, CultureInfo.InvariantCulture, out var seconds)
            ? DateTimeOffset.FromUnixTimeSeconds(seconds)
            : null;

    /// <summary>A digest of the account's security stamp: enough to notice it changed, without
    /// putting the stamp itself in a stored token.</summary>
    private static string Stamp(IssuerUser user) =>
        Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(user.SecurityStamp ?? string.Empty)));

    private static IResult Refuse(string error, string description) =>
        Results.Forbid(
            new AuthenticationProperties(new Dictionary<string, string?>
            {
                [OpenIddictServerAspNetCoreConstants.Properties.Error] = error,
                [OpenIddictServerAspNetCoreConstants.Properties.ErrorDescription] = description,
            }),
            [OpenIddictServerAspNetCoreDefaults.AuthenticationScheme]);
}

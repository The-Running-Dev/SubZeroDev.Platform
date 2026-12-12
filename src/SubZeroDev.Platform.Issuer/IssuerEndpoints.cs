using System.Security.Claims;
using Microsoft.AspNetCore;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using OpenIddict.Abstractions;
using OpenIddict.Server.AspNetCore;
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

    internal static void Map(IEndpointRouteBuilder endpoints)
    {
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

        var settings = context.RequestServices.GetRequiredService<IssuerSettings>();
        var principal = Principal(user);
        principal.SetScopes(request.GetScopes());
        principal.SetResources(settings.Audience);
        return Results.SignIn(principal, properties: null, OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    private static async Task<IResult> TokenAsync(HttpContext context)
    {
        var request = context.GetOpenIddictServerRequest()
            ?? throw new InvalidOperationException("The OpenID Connect request cannot be retrieved.");
        if (!request.IsAuthorizationCodeGrantType())
        {
            return Refuse(Errors.UnsupportedGrantType, "The grant type is not supported.");
        }

        var redeemed = await context.AuthenticateAsync(OpenIddictServerAspNetCoreDefaults.AuthenticationScheme).ConfigureAwait(false);
        var users = context.RequestServices.GetRequiredService<UserManager<IssuerUser>>();
        var subject = redeemed.Principal?.GetClaim(Claims.Subject);
        var user = subject is null ? null : await users.FindByIdAsync(subject).ConfigureAwait(false);

        // The account may have been removed, reset or locked since the code was issued.
        if (user is null || !await MaySignInAsync(users, user).ConfigureAwait(false))
        {
            return Refuse(Errors.InvalidGrant, "The account is no longer allowed to sign in.");
        }

        var principal = Principal(user);
        principal.SetScopes(redeemed.Principal!.GetScopes());
        principal.SetResources(redeemed.Principal!.GetResources());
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
    /// of the account's own (I-K7).</summary>
    private static ClaimsPrincipal Principal(IssuerUser user)
    {
        var identity = new ClaimsIdentity(AuthenticationType, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Subject, user.Id);
        identity.SetClaim(Claims.Name, user.UserName);
        identity.SetDestinations(claim => claim.Type switch
        {
            Claims.Subject or Claims.Name => [Destinations.AccessToken, Destinations.IdentityToken],
            _ => [],
        });

        return new ClaimsPrincipal(identity);
    }

    private static IResult Refuse(string error, string description) =>
        Results.Forbid(
            new AuthenticationProperties(new Dictionary<string, string?>
            {
                [OpenIddictServerAspNetCoreConstants.Properties.Error] = error,
                [OpenIddictServerAspNetCoreConstants.Properties.ErrorDescription] = description,
            }),
            [OpenIddictServerAspNetCoreDefaults.AuthenticationScheme]);
}

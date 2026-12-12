using System.Net;
using System.Reflection;
using System.Reflection.Emit;
using System.Security.Cryptography;
using System.Text;
using SubZeroDev.Platform.Issuer;

namespace SubZeroDev.Platform.Tests;

/// <summary>Issuer K7: a native app signs in through a loopback redirect on any port, a browser app
/// still needs its exact redirect, and the end-to-end the test host runs reaches the issuer only
/// through its public surface, so it runs unchanged against the packed package.</summary>
/// <remarks>This class, <see cref="IssuerHost"/> and <see cref="IssuerDirectory"/> use only the
/// issuer's public types and members: K7.3 reads their IL to hold them to it. Tests that need the
/// issuer's internals live in <see cref="IssuerTests"/>.</remarks>
public sealed class IssuerNativeClientTests
{
    private const string Password = "Correct-Horse-9-battery";
    private const string NativeClient = "cli";
    private const string NativeRedirect = "http://127.0.0.1/callback/";
    private const string LoopbackBrowserClient = "web";

    private static readonly Dictionary<string, string?> Clients = new(StringComparer.Ordinal)
    {
        [$"Platform:Issuer:Clients:{NativeClient}:Kind"] = "Native",
        [$"Platform:Issuer:Clients:{NativeClient}:RedirectUris:0"] = NativeRedirect,
        [$"Platform:Issuer:Clients:{LoopbackBrowserClient}:Kind"] = "Browser",
        [$"Platform:Issuer:Clients:{LoopbackBrowserClient}:RedirectUris:0"] = NativeRedirect,
    };

    // K7.1 --------------------------------------------------------------------------------------

    /// <summary>K7.1 — a <c>Native</c> client registered with <c>http://127.0.0.1/callback/</c>
    /// completes code + PKCE with a redirect on any port of 127.0.0.1, and its token reaches the
    /// protected route (I-K8).</summary>
    [Fact]
    public async Task K7_1_a_native_client_signs_in_through_a_loopback_redirect_on_any_port()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory, moreSettings: Clients);
        await EnrolAsync(host, directory, "alice");

        foreach (var port in new[] { 49152, 61001 })
        {
            host.NewBrowser();
            var tokens = await host.SignInAsync(
                "alice", Password, clientId: NativeClient, redirectUri: $"http://127.0.0.1:{port}/callback/");

            Assert.Equal(HttpStatusCode.OK, await host.ProtectedAsync(tokens.GetProperty("access_token").GetString()));
        }
    }

    /// <summary>K7.1 — the same client is refused a redirect to a host that is not loopback, to a
    /// loopback name rather than the registered address, and to another path (I-K8).</summary>
    [Theory]
    [InlineData("http://app.test:49152/callback/")]
    [InlineData("http://localhost:49152/callback/")]
    [InlineData("http://127.0.0.1:49152/elsewhere/")]
    [InlineData("http://127.0.0.1:49152/callback/more")]
    [InlineData("https://127.0.0.1:49152/callback/")]
    public async Task K7_1_a_native_client_is_refused_another_host_or_path(string redirectUri)
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory, moreSettings: Clients);

        // The control: the registered path on another port goes on to the sign-in page.
        Assert.Equal("/account/sign-in", await AuthorizeAsync(host, NativeClient, "http://127.0.0.1:49152/callback/"));
        Assert.Null(await AuthorizeAsync(host, NativeClient, redirectUri));
    }

    // K7.2 --------------------------------------------------------------------------------------

    /// <summary>K7.2 — a <c>Browser</c> client's redirect still requires an exact match, port
    /// included, even when it is registered on a loopback address (I-K8).</summary>
    [Fact]
    public async Task K7_2_a_browser_client_still_needs_its_exact_redirect_port_included()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory, moreSettings: Clients);

        Assert.Equal("/account/sign-in", await AuthorizeAsync(host, LoopbackBrowserClient, NativeRedirect));
        Assert.Null(await AuthorizeAsync(host, LoopbackBrowserClient, "http://127.0.0.1:49152/callback/"));

        Assert.Equal("/account/sign-in", await AuthorizeAsync(host, IssuerHost.ClientId, IssuerHost.RedirectUri));
        Assert.Null(await AuthorizeAsync(host, IssuerHost.ClientId, "https://app.test:8443/callback"));
    }

    // K7.3 --------------------------------------------------------------------------------------

    /// <summary>K7.3 — the test host and this class reach the issuer only through public types and
    /// members, so the end-to-end above runs the same against the packed package, which the package
    /// workflow's <c>consume</c> job restores in place of the project.</summary>
    [Fact]
    public void K7_3_the_end_to_end_reaches_the_issuer_through_its_public_surface_only()
    {
        var reach = IssuerReach.Of([typeof(IssuerHost), typeof(IssuerDirectory), typeof(IssuerNativeClientTests)]);

        Assert.Empty(reach.NonPublic);
        Assert.Contains("SubZeroDev.Platform.Issuer.IssuerAdministration.OpenAsync", reach.Public);
        Assert.Contains("SubZeroDev.Platform.Issuer.IssuerExtensions.AddPlatformIssuer", reach.Public);
        Assert.Contains("SubZeroDev.Platform.Issuer.IssuerExtensions.MapPlatformIssuer", reach.Public);
    }

    /// <summary>The reader K7.3 uses sees an internal type, member or type argument when one is
    /// reached.</summary>
    [Fact]
    public void K7_3_the_reach_check_sees_an_internal_use()
    {
        var reach = IssuerReach.Of([typeof(ReachesInternals)]);

        Assert.Contains("SubZeroDev.Platform.Issuer.IssuerKeyRingException", reach.NonPublic);
        Assert.Contains("SubZeroDev.Platform.Issuer.IssuerSigningKeys.KeyAge", reach.NonPublic);
        Assert.Contains("SubZeroDev.Platform.Issuer.IssuerKeyStore", reach.NonPublic);
    }

    private static async Task EnrolAsync(IssuerHost host, IssuerDirectory directory, string name)
    {
        EnrolmentLink link;
        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            link = await administration.EnrolAsync(name, CancellationToken.None);
        }

        using var enrolled = await host.EnrolAsync(link.Link, Password);
        Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
    }

    /// <summary>Where an authorize request sends the browser: the sign-in page's path, or null when
    /// the issuer refuses the request outright, as it must for a redirect it has not registered.</summary>
    private static async Task<string?> AuthorizeAsync(IssuerHost host, string clientId, string redirectUri)
    {
        var challenge = IssuerHost.Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(
            IssuerHost.Base64Url(RandomNumberGenerator.GetBytes(32)))));
        using var response = await host.Client.GetAsync(IssuerHost.AuthorizeUri(challenge, clientId, redirectUri));
        if (response.StatusCode == HttpStatusCode.BadRequest)
        {
            return null;
        }

        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
        return host.Resolve(response.Headers.Location!).AbsolutePath;
    }
}

/// <summary>A fixture for the reach check: it uses an internal type, field and type argument.</summary>
internal static class ReachesInternals
{
    internal static object Uses(IServiceProvider services) =>
        new object[]
        {
            typeof(IssuerKeyRingException),
            IssuerSigningKeys.KeyAge,
            Microsoft.Extensions.DependencyInjection.ServiceProviderServiceExtensions.GetService<IssuerKeyStore>(services)!,
        };
}

/// <summary>What some test types reach in the issuer assembly, read from their IL (their nested and
/// compiler-generated types included) and their signatures: each type, method and field, split into
/// those a consumer of the package can reach and those only <c>InternalsVisibleTo</c> lets through.</summary>
internal sealed class IssuerReach
{
    private const BindingFlags Declared =
        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;

    private static readonly Assembly Issuer = typeof(IssuerAdministration).Assembly;

    private static readonly Dictionary<short, OpCode> Codes = typeof(OpCodes)
        .GetFields(BindingFlags.Public | BindingFlags.Static)
        .Select(field => (OpCode)field.GetValue(null)!)
        .ToDictionary(code => code.Value);

    internal SortedSet<string> Public { get; } = new(StringComparer.Ordinal);

    internal SortedSet<string> NonPublic { get; } = new(StringComparer.Ordinal);

    internal static IssuerReach Of(IEnumerable<Type> roots)
    {
        var reach = new IssuerReach();
        foreach (var type in roots.SelectMany(WithNested))
        {
            reach.Type(type.BaseType);
            foreach (var field in type.GetFields(Declared))
            {
                reach.Type(field.FieldType);
            }

            foreach (var method in type.GetMethods(Declared).Cast<MethodBase>().Concat(type.GetConstructors(Declared)))
            {
                foreach (var parameter in method.GetParameters())
                {
                    reach.Type(parameter.ParameterType);
                }

                if (method is MethodInfo info)
                {
                    reach.Type(info.ReturnType);
                }

                var il = method.GetMethodBody()?.GetILAsByteArray();
                foreach (var token in il is null ? [] : Tokens(il))
                {
                    reach.Member(type.Module.ResolveMember(
                        token,
                        type.IsGenericType ? type.GetGenericArguments() : null,
                        method.IsGenericMethod ? method.GetGenericArguments() : null));
                }
            }
        }

        return reach;
    }

    private static IEnumerable<Type> WithNested(Type type) =>
        new[] { type }.Concat(type.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic).SelectMany(WithNested));

    /// <summary>The metadata tokens an IL stream names: the operands of every instruction that
    /// refers to a type, method or field.</summary>
    private static List<int> Tokens(byte[] il)
    {
        var tokens = new List<int>();
        for (var offset = 0; offset < il.Length;)
        {
            var value = il[offset] == 0xFE ? unchecked((short)(0xFE00 | il[offset + 1])) : il[offset];
            offset += il[offset] == 0xFE ? 2 : 1;
            switch (Codes[value].OperandType)
            {
                case OperandType.InlineField:
                case OperandType.InlineMethod:
                case OperandType.InlineType:
                case OperandType.InlineTok:
                    tokens.Add(BitConverter.ToInt32(il, offset));
                    offset += 4;
                    break;
                case OperandType.InlineNone:
                    break;
                case OperandType.ShortInlineBrTarget:
                case OperandType.ShortInlineI:
                case OperandType.ShortInlineVar:
                    offset += 1;
                    break;
                case OperandType.InlineVar:
                    offset += 2;
                    break;
                case OperandType.InlineI8:
                case OperandType.InlineR:
                    offset += 8;
                    break;
                case OperandType.InlineSwitch:
                    offset += 4 + (4 * BitConverter.ToInt32(il, offset));
                    break;
                default:
                    offset += 4;
                    break;
            }
        }

        return tokens;
    }

    private void Member(MemberInfo? member)
    {
        switch (member)
        {
            case Type type:
                Type(type);
                break;
            case MethodBase method:
                Type(method.DeclaringType);
                foreach (var argument in method.IsGenericMethod ? method.GetGenericArguments() : [])
                {
                    Type(argument);
                }

                Record(method.DeclaringType, method.Name, method.IsPublic);
                break;
            case FieldInfo field:
                Type(field.DeclaringType);
                Record(field.DeclaringType, field.Name, field.IsPublic);
                break;
        }
    }

    private void Record(Type? declaringType, string name, bool isPublic)
    {
        if (declaringType?.Assembly == Issuer)
        {
            (isPublic && declaringType.IsVisible ? Public : NonPublic).Add($"{declaringType.FullName}.{name}");
        }
    }

    private void Type(Type? type)
    {
        if (type is null || type.IsGenericParameter)
        {
            return;
        }

        if (type.HasElementType)
        {
            Type(type.GetElementType());
            return;
        }

        if (type.IsGenericType && !type.IsGenericTypeDefinition)
        {
            Type(type.GetGenericTypeDefinition());
            foreach (var argument in type.GetGenericArguments())
            {
                Type(argument);
            }

            return;
        }

        if (type.Assembly == Issuer)
        {
            (type.IsVisible ? Public : NonPublic).Add(type.FullName!);
        }
    }
}

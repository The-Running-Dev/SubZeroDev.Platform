# Brief — the bundled issuer

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.

Typed on 2026-12-12 from the owner's answers to the start condition recorded in
[`../g3/90-decisions.md`](../g3/90-decisions.md) (2026-12-03, *A bundled .NET issuer stays a
recorded option*). That entry's shape and done-when are the starting point; this brief records only
what the owner's answers settle or change.

## Problem

FileManager's operators are identified by issuer plus subject (FileManager FM-32), so a FileManager
installation needs an OpenID Connect issuer it can trust. Today that issuer has to be found and run
by someone else. Keycloak is a Java server that a per-user Windows install on a LAN cannot carry. A
FileManager install should be able to sign its own operators in, with nothing else to deploy.

## What we do instead today (and what it costs)

FileManager points its bearer provider at an external issuer that the operator must already have.
Without one, nobody can sign in remotely, and the product cannot be installed and used on its own.

## Who it is for

The owner, as the operator of a FileManager installation, and the few people that operator lets in.
They are technical enough to run an administrator command line on the host machine. Expect fewer
than ten accounts per installation.

## Non-goals

- Self-service sign-up, email, password-reset email or any other outbound message. Accounts exist
  only because the host's administrator created them.
- Social or external sign-in, federation, or acting as a broker for another issuer.
- Profiles, roles, groups or permissions in the issuer. Authorization stays with the consumer
  (2026-12-03 shape).
- A second credential authority in one installation, except a bounded migration as 2026-12-03
  allows.
- Replacing Keycloak for the Game Engine hosting deployment, Adventures or any other Platform
  consumer.
- A remote administration UI. Every administrative act is a local command on the host machine.
- PostgreSQL, multiple host instances, or high availability for the issuer.
- Client secrets, the implicit flow, the password grant or the client-credentials grant.

## Definition of done

- A FileManager installation carries the issuer as a module in its own host, on its own HTTPS
  origin under `/connect/*`. It needs one port, one certificate and one install.
- The host's administrator runs `fmadmin issuer enrol <name>`. That prints a one-time link that
  stops working after 15 minutes. Opening the link lets the person set a password and enrol a TOTP
  authenticator, and both are required.
- That person signs in from the browser client and from the WinUI app. Each reaches a real protected
  FileManager action that their grants allow, and is refused one their grants do not allow. A token
  minted for another audience is refused.
- Access tokens last 5 minutes. Refresh tokens last 8 hours from sign-in and do not slide.
- `fmadmin issuer reset <name>` issues a new enrolment link, makes every earlier link unusable, and
  ends that user's sessions. Their existing refresh tokens are refused afterwards.
- Signing keys roll over without a restart. A token signed before the rollover keeps validating
  until it expires.
- `fmadmin issuer backup` and `restore` carry the issuer's database and keys. A restored
  installation signs in its existing users with their existing password and authenticator.
- FileManager still trusts the issuer through Platform's provider-neutral bearer seam (ADR-009).
  Nothing in FileManager names OpenIddict or ASP.NET Core Identity.

## Narrowest useful version

One account enrolled by link, signing in with password and TOTP from the browser client of a
FileManager host that composes the issuer. Its access token reaches a protected route through the
existing bearer validator.

## Environment

- Windows 11, a per-user FileManager install (FileManager FM-41), and a LAN or VPN-private HTTPS
  origin (FileManager FM-15).
- One host process, SQLite, offline from the internet.
- Linux runs the Platform test suite and CI.
- Service mode (FileManager phase 2) is a later consumer of the same module.

## Lifespan

Maintained for years, released with Platform's packages.

## Assumptions and open questions

- Assumed: the issuer is Platform's, not FileManager's. The 2026-12-03 entry already sited it in
  Platform, and the extraction guard's second consumer is FileManager service mode or any other
  .NET product that must ship its issuer.
- Assumed: FileManager-side work is planned in FileManager's own design: composing the module, the
  `fmadmin issuer` commands, client changes and the FM-30 reversal.
- Open: none.

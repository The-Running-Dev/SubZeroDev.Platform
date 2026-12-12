# I-K8
Kind: invariant
Status: active
Anchor: I-K8
Enforcement: code
Consumes:
Exposes:
Binds:
Live:
Archival:
Questions:
Work:
Evidence: tests/SubZeroDev.Platform.Tests/IssuerTests.cs, tests/SubZeroDev.Platform.Tests/IssuerNativeClientTests.cs

## Statement
Only registered clients may use the issuer, and they must use the authorization code flow with PKCE S256 (plus refresh). Redirect URIs must match exactly, except that a native client's loopback redirect may use any port (RFC 8252 §7.3). There are no client secrets, no implicit flow, and no password or client-credentials grant. (Owner: the issuer; design/issuer/20-contract.md.)

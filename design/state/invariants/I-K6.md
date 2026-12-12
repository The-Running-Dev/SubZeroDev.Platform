# I-K6
Kind: invariant
Status: active
Anchor: I-K6
Enforcement: code
Consumes:
Exposes:
Binds:
Live:
Archival:
Questions:
Work:
Evidence: tests/SubZeroDev.Platform.Tests/IssuerTests.cs

## Statement
Neither the issuer database nor a backup holds a private key or an authenticator key in clear. The database protects them with the host's key ring, and a backup protects them with a passphrase. (Owner: the issuer; design/issuer/20-contract.md.)

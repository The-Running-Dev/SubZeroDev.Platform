# I-K2
Kind: invariant
Status: active
Anchor: I-K2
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
No token is issued for an account that lacks a password or a verified authenticator. An account that is locked out, or that has been reset and not re-enrolled, cannot sign in. (Owner: the issuer; design/issuer/20-contract.md.)

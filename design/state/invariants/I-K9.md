# I-K9
Kind: invariant
Status: active
Anchor: I-K9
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
Composing the issuer changes no other route's authentication. The host's default schemes stay as they were, and a bearer-protected route behaves identically with or without the issuer. (Owner: the issuer; design/issuer/20-contract.md.)

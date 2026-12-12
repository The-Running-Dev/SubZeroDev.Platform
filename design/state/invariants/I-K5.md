# I-K5
Kind: invariant
Status: active
Anchor: I-K5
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
A signing key is in the published key set before any token is signed with it. It stays published until every access token it can have signed has expired. (Owner: the issuer; design/issuer/20-contract.md.)

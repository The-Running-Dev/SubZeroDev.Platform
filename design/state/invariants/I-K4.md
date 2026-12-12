# I-K4
Kind: invariant
Status: active
Anchor: I-K4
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
Access tokens are signed JWTs, never encrypted, valid for 5 minutes, and carry the configured issuer and audience. Refresh tokens are reference tokens, redeemable once, and expire 8 hours after the sign-in that started the chain, whatever the number of refreshes. After a reset, no refresh token issued before it is honoured. (Owner: the issuer; design/issuer/20-contract.md.)

# I-K3
Kind: invariant
Status: active
Anchor: I-K3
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
An enrolment ticket works once, and for at most 15 minutes after it was issued. Issuing a ticket for an account invalidates every earlier ticket for that account. (Owner: the issuer; design/issuer/20-contract.md.)

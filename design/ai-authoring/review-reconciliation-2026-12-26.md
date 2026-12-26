# Review findings RT-D01 to RT-D09 — reconciliation

Against [PR 540](https://github.com/The-Running-Dev/SubZeroDev.Platform/pull/540) at `b537570`.
Corrections are in [`10-design.md`](10-design.md); scenarios are its `A` numbers. Nothing was built,
so no scenario has run.

| Finding | Correction | Existing contract | Scenario | Still uncertain |
|---|---|---|---|---|
| RT-D01 delegated signing authority lost after verification | Two trust sets; authority and tenant on the principal; default-deny gate; owner routes need `member` | `verifyHandoff`; G3 handoff; G4 invariant 157 | A1, A2 | game-service serves one implicit tenant, so the tenant check has one value today |
| RT-D02 candidate id could act as a credential | Candidate bound to tenant, owner, digest, pack, revision; every lookup by all three keys | G4 invariant 134 | A3 | None |
| RT-D03 concurrency against a pinned version | Expected revision is the latest publish sequence; `state_changed` for visibility or pin; in the lane | G5 invariants 170, 171, 190 | A4, A5 | None |
| RT-D04 campaign-id refusal discloses hidden packs | Minted ids; no hidden pack consulted | G5 invariants 169, 176, 197 | A6 | The upload route's `pack_id_taken` still discloses a pack id (existing, G4 invariant 134) |
| RT-D05 ceilings and provider retries | Serialized reservations, durable attempts, one settlement, retries off, byte-bound hold | Brief RT-04 to RT-07 and the cap rulings | A7, A8 | That billed input never exceeds request bytes plus the allowance, and each SDK's retry settings, to be confirmed at build |
| RT-D06 committed treated as activated | Publication states, state read, publication record | G4 invariant 133; G5 control flow 7, invariants 194, 195, 197 | A9 to A11, A16 | `publishNow` stores `live` before activation (existing, unfixed) |
| RT-D07 validation resources | Separate check workload, admission, queue, quotas, no lane use | G4 invariants 135, 140 | A12 | Host capacity unmeasured; all limits are starting values |
| RT-D08 unsupported content stripped by revision | Refused at read and in the lane | `ContentPack`; G4 invariant 137 | A13 | None |
| RT-D09 cancellation and credential lifecycle | Fencing, data generation, key versions, run limit, event table | G4 invariants 156, 163 | A14, A15 | A stored run does not notice an account disabled at the identity provider |

**Open owner decision:** whether an AI revision may remove a campaign from an existing pack. The
design refuses it until ruled. No finding depends on the answer.

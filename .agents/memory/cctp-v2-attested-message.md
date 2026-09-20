---
name: CCTP V2 attested message mutation
description: How Circle transforms source MessageSent bytes before attestation and what relay validation must permit.
---

CCTP V2 source `MessageSent` bytes are not byte-identical to the message returned and attested by Iris. The source event has a zero 32-byte nonce at header bytes `[12,44)` and zero executed-finality at `[144,148)`. Iris fills those fields.

**Why:** Requiring whole-message equality caused a valid standard-finality message to be rejected. Submitting the source-event bytes with the Iris attestation would also fail because the attestation covers Iris's transformed message.

**How to apply:** Match the source and Iris messages byte-for-byte everywhere except those two Circle-owned fields. Require a nonzero Iris nonce and executed finality at least the requested threshold. Validate all application bindings in both forms, and submit the Iris message to `receiveMessage`.
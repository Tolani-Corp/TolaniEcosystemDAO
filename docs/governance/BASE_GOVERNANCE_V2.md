# Base governance V2

Status: written and tested 2026-12-25. **Not deployed. Not audited.**

## The problem

Checked on Base mainnet on 2026-12-25:

- Bridged TUT (`0xAf7e938741a720508897Bf3a13538f6713A337A4`) has no voting functions, so the
  Governor (`0xeEd65936FaEDb315c598F8b1aF796289BCE2B7f6`) reverts on `getVotes` and `quorum`.
  Nobody can create or pass a proposal.
- The Governor counts delay and period in blocks (7,200 and 50,400). At 0.2 s per block that is
  24 minutes and 2.8 hours, not one day and one week.
- All 10,000,000 TUT on Base is in the Treasury (9,750,000) and the converter (250,000). Even
  with voting functions, nobody would hold enough to vote.

## What replaces it

| Contract | Purpose |
| --- | --- |
| `contracts/governance/TolaniVotesTUT.sol` | vTUT: deposit Base TUT 1:1 to vote; withdraw at any time. No owner, roles or upgrades. |
| `contracts/governance/TolaniEcosystemGovernorV2.sol` | Governor over vTUT, with all durations in seconds. |

The Timelock (48 hours), Treasury and Safe stay as they are.

| Setting | Value |
| --- | --- |
| Voting delay | 1 day |
| Voting period | 7 days, extended by 2 days if quorum is first reached near the end |
| Proposal threshold | 100,000 vTUT |
| Quorum (For + Abstain) | the larger of 4% of vTUT supply and a floor (proposed: 1,000,000) |

A proposal therefore takes about 10 to 12 days from creation to execution.

## Quorum: the trade-off

Quorum as a percentage of *wrapped* TUT is nearly worthless while little is wrapped: with
150,000 vTUT in existence, 4% is 6,000, so one holder at the proposal threshold could pass
anything, including a transfer of the whole Treasury. The floor prevents that.

With a 1,000,000 floor, the floor is the quorum until more than 25,000,000 TUT is wrapped. Only
10,000,000 is on Base today.

| Floor | Capture | Deadlock |
| --- | --- | --- |
| Higher | Needs more TUT to pass anything | More likely that nothing can pass |
| Lower | Cheaper to pass a hostile proposal when few vote | Less likely |

What remains true with any floor:

- Whoever holds more than the floor can pass a proposal if nobody votes against it. The defences
  are the voting delay, the late-quorum extension, the 48-hour timelock and the Safe's veto.
- If the floor is not met, nothing passes. Wyoming W.S. 17-31-114(a)(iv) dissolves a DAO that
  fails to approve any proposals or take any actions for one year.
- The floor can be changed by a passed proposal, to no more than the current vTUT supply. If
  governance is stuck below the floor, only the Safe can recover, by giving the proposer role to
  a replacement Governor.

## What this does not fix

The fix makes voting work. It does not decentralise control:

- The Base Safe is 1-of-1. Its owner can grant or revoke any Timelock role, including giving
  itself the proposer role, and after migration can veto any queued proposal.
- The same account holds 90,000,000 TUT on Ethereum, enough to bridge, wrap and outvote
  everyone else, and holds the admin and upgrade roles on the Ethereum token.

Consider moving the Safe to several independent signers before migrating.

## Migration steps

**Preconditions**

1. The gates in `docs/migrations/TOLANI_PROTOCOL_MONOREPO.md` have passed. It forbids new
   production deployments from this repository. This code belongs in
   `Tolani-Corp/tolani-protocol`, under `packages/contracts-governance`; deploy from there.
2. An independent security review of both contracts.
3. The floor is decided, and holders are ready to bridge and wrap at least that much.

**Rehearse**

4. Run the tests:

   ```bash
   npx hardhat test test/TolaniGovernanceV2.test.js
   npx hardhat --config hardhat.fork.config.js test test/fork/TolaniGovernanceV2.fork.test.js
   ```

   For a rehearsal against the newest state, set `BASE_FORK_BLOCK=latest` for the second command.

**Deploy (changes no roles)**

5. `TOLANI_MIGRATION_GATES_PASSED=yes QUORUM_FLOOR_TUT=1000000 npx hardhat run scripts/governance/deploy-governance-v2.js --network base`

   This deploys vTUT and Governor V2 and writes `deployments/governance-v2-safe-batch-8453.json`.
6. Verify both contracts' source on Basescan.

**Fund the vote**

7. Holders bridge TUT from Ethereum to Base, approve the vTUT contract to spend it, and call
   `depositFor(self, amount)` on vTUT.
   Depositing delegates to yourself if you have no delegate. vTUT *received by transfer* does not
   vote until the recipient calls `delegate`. Never `transfer` TUT straight to the vTUT contract:
   it cannot be recovered.
8. Confirm `vTUT.totalSupply()` is at least the floor.

**Switch roles through the Safe**

9. Import the batch file in the Safe's Transaction Builder. Before signing, check that all three
   calls go to the Timelock `0xb23f0662511ec0ee8d3760e3158a5Ab01551d52d` and decode to:

   | # | Call | Account |
   | --- | --- | --- |
   | 1 | `grantRole(PROPOSER_ROLE, …)` | the new Governor |
   | 2 | `grantRole(CANCELLER_ROLE, …)` | the Safe (new veto power; drop this call if unwanted) |
   | 3 | `revokeRole(PROPOSER_ROLE, …)` | the old Governor `0xeEd65936FaEDb315c598F8b1aF796289BCE2B7f6` |

10. Execute, then confirm with `hasRole` that the results match the table.

**Prove it and record it**

11. Pass one small, low-risk proposal end to end.
12. Point consumers at the new addresses: `frontend/src/config/contracts.ts`,
    `deployments/base-mainnet-ecosystem.json`, `scripts/deployments/base-mainnet-addresses.js`,
    `config/tut/legal-classification-v1.json`, `scripts/validate-tut-utility-authority-v1.mjs`
    and the documents that quote the old Governor or its settings.
13. Amend the Wyoming articles of organization. W.S. 17-31-107(a) requires it when the smart
    contracts are updated or changed, and W.S. 17-31-106(b) requires the articles to carry the
    public identifier of the contracts used to manage the DAO. Have counsel confirm the filing.

**Backing out:** the Safe can revoke the new Governor's proposer role. Re-granting it to the old
Governor would restore nothing, because that Governor cannot count votes.

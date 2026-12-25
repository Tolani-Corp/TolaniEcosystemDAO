const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const deployScript = require("../scripts/governance/deploy-governance-v2");

const E = (n) => ethers.parseEther(String(n));
const DAY = 24 * 60 * 60;
const TIMELOCK_DELAY = 2 * DAY; // same as the live Base timelock
const THRESHOLD = E(100_000);
const FLOOR = E(1_000_000);

const State = {
  Pending: 0n,
  Active: 1n,
  Canceled: 2n,
  Defeated: 3n,
  Succeeded: 4n,
  Queued: 5n,
  Expired: 6n,
  Executed: 7n,
};
const Vote = { Against: 0, For: 1, Abstain: 2 };

/** Mirrors the live wiring: a token with no votes, a 48h timelock, and a Safe as its admin. */
async function fixture() {
  const [safe, alice, bob, small, recipient, oldGovernor] = await ethers.getSigners();

  const tut = await (await ethers.getContractFactory("MockBridgedTUT")).deploy();
  const timelock = await (
    await ethers.getContractFactory("TolaniEcosystemTimelock")
  ).deploy(TIMELOCK_DELAY, [oldGovernor.address], [ethers.ZeroAddress], safe.address);
  const treasury = await (await ethers.getContractFactory("TolaniTreasury")).deploy(timelock.target);

  const { votes, governor } = await deployScript.deployGovernanceV2({
    tut: tut.target,
    timelock: timelock.target,
    quorumFloor: FLOOR,
  });

  const calls = await deployScript.buildMigrationCalls({
    timelock: timelock.target,
    newGovernor: governor.target,
    oldGovernor: oldGovernor.address,
    safe: safe.address,
  });
  for (const { to, data } of calls) {
    await (await safe.sendTransaction({ to, data })).wait();
  }

  await tut.mint(treasury.target, E(9_750_000));
  await tut.mint(alice.address, E(2_000_000));
  await tut.mint(bob.address, E(3_000_000));
  await tut.mint(small.address, E(150_000));

  return { safe, alice, bob, small, recipient, oldGovernor, tut, timelock, treasury, votes, governor, calls };
}

async function wrap(tut, votes, holder, amount) {
  await (await tut.connect(holder).approve(votes.target, amount)).wait();
  await (await votes.connect(holder).depositFor(holder.address, amount)).wait();
}

/** A treasury payment is the simplest action only the Timelock can carry out. */
function payment({ treasury, tut, recipient }, amount = E(1_000)) {
  return {
    targets: [treasury.target],
    values: [0],
    calldatas: [treasury.interface.encodeFunctionData("withdrawTokens", [tut.target, recipient.address, amount])],
  };
}

async function propose(governor, proposer, { targets, values, calldatas }, description) {
  await mine(1); // votes must be checkpointed in an earlier second than the proposal
  const receipt = await (await governor.connect(proposer).propose(targets, values, calldatas, description)).wait();
  const event = receipt.logs
    .map((log) => governor.interface.parseLog(log))
    .find((parsed) => parsed?.name === "ProposalCreated");
  return { id: event.args.proposalId, targets, values, calldatas, hash: ethers.id(description), receipt };
}

const openVoting = async (governor, p) => time.increaseTo((await governor.proposalSnapshot(p.id)) + 1n);
const closeVoting = async (governor, p) => time.increaseTo((await governor.proposalDeadline(p.id)) + 1n);
const queue = (governor, p) => governor.queue(p.targets, p.values, p.calldatas, p.hash);
const execute = (governor, p) => governor.execute(p.targets, p.values, p.calldatas, p.hash);

describe("Tolani governance V2", function () {
  describe("TolaniVotesTUT", function () {
    it("wraps and unwraps 1:1 and lets depositors vote without a second transaction", async function () {
      const { tut, votes, alice } = await loadFixture(fixture);
      await wrap(tut, votes, alice, E(500));

      expect(await votes.balanceOf(alice.address)).to.equal(E(500));
      expect(await votes.getVotes(alice.address)).to.equal(E(500));
      expect(await votes.decimals()).to.equal(18n);
      expect(await tut.balanceOf(votes.target)).to.equal(E(500));

      await votes.connect(alice).withdrawTo(alice.address, E(500));
      expect(await tut.balanceOf(alice.address)).to.equal(E(2_000_000));
      expect(await votes.getVotes(alice.address)).to.equal(0n);
    });

    it("leaves an existing delegate in place on a later deposit", async function () {
      const { tut, votes, alice, bob } = await loadFixture(fixture);
      await wrap(tut, votes, alice, E(100));
      await votes.connect(alice).delegate(bob.address);
      await wrap(tut, votes, alice, E(100));

      expect(await votes.delegates(alice.address)).to.equal(bob.address);
      expect(await votes.getVotes(bob.address)).to.equal(E(200));
      expect(await votes.getVotes(alice.address)).to.equal(0n);
    });

    it("cannot be made to take voting power away by depositing for someone else", async function () {
      const { tut, votes, alice, bob } = await loadFixture(fixture);
      await wrap(tut, votes, bob, E(100));
      await tut.connect(alice).approve(votes.target, E(1));
      await votes.connect(alice).depositFor(bob.address, E(1));

      expect(await votes.delegates(bob.address)).to.equal(bob.address);
      expect(await votes.getVotes(bob.address)).to.equal(E(101));
    });

    it("keeps time in seconds, including for past votes", async function () {
      const { tut, votes, alice } = await loadFixture(fixture);
      await wrap(tut, votes, alice, E(100));
      const depositedAt = await time.latest();
      await time.increase(60);

      expect(await votes.CLOCK_MODE()).to.equal("mode=timestamp");
      expect(await votes.clock()).to.equal(BigInt(await time.latest()));
      expect(await votes.getPastVotes(alice.address, depositedAt)).to.equal(E(100));
      expect(await votes.getPastVotes(alice.address, depositedAt - 1)).to.equal(0n);
    });

    it("supports signed delegation, so a holder can delegate without paying gas", async function () {
      const { tut, votes, alice, bob } = await loadFixture(fixture);
      await wrap(tut, votes, alice, E(100));
      const nonce = await votes.nonces(alice.address);
      const expiry = (await time.latest()) + 3600;
      const { chainId } = await ethers.provider.getNetwork();
      const signature = ethers.Signature.from(
        await alice.signTypedData(
          { name: "Tolani Voting TUT", version: "1", chainId, verifyingContract: votes.target },
          {
            Delegation: [
              { name: "delegatee", type: "address" },
              { name: "nonce", type: "uint256" },
              { name: "expiry", type: "uint256" },
            ],
          },
          { delegatee: bob.address, nonce, expiry }
        )
      );
      await votes.connect(bob).delegateBySig(bob.address, nonce, expiry, signature.v, signature.r, signature.s);

      expect(await votes.getVotes(bob.address)).to.equal(E(100));
      expect(await votes.nonces(alice.address)).to.equal(nonce + 1n);
    });

    it("has no owner, role, pause, mint or upgrade function", async function () {
      const { votes } = await loadFixture(fixture);
      const writes = votes.interface.fragments
        .filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability))
        .map((f) => f.name)
        .sort();

      expect(writes).to.deep.equal(
        ["approve", "delegate", "delegateBySig", "depositFor", "permit", "transfer", "transferFrom", "withdrawTo"].sort()
      );
    });
  });

  describe("Governor parameters", function () {
    it("uses seconds for delay and period and keeps the 100,000 TUT threshold", async function () {
      const { governor, votes, timelock } = await loadFixture(fixture);

      expect(await governor.CLOCK_MODE()).to.equal("mode=timestamp");
      expect(await governor.votingDelay()).to.equal(BigInt(DAY));
      expect(await governor.votingPeriod()).to.equal(BigInt(7 * DAY));
      expect(await governor.proposalThreshold()).to.equal(THRESHOLD);
      expect(await governor.lateQuorumVoteExtension()).to.equal(BigInt(2 * DAY));
      expect(await governor["quorumNumerator()"]()).to.equal(4n);
      expect(await governor.token()).to.equal(votes.target);
      expect(await governor.timelock()).to.equal(timelock.target);
    });

    it("refuses a token that would make those seconds mean blocks", async function () {
      const { timelock, tut, safe } = await loadFixture(fixture);
      const Governor = await ethers.getContractFactory("TolaniEcosystemGovernorV2");
      const blockBased = await (
        await ethers.getContractFactory("TUTTokenReference")
      ).deploy(safe.address, E(1_000_000), E(2_000_000));

      for (const token of [tut.target, blockBased.target]) {
        await expect(Governor.deploy(token, timelock.target, FLOOR)).to.be.revertedWithCustomError(
          Governor,
          "TolaniGovernorTokenNotTimestampBased"
        );
      }
    });

    it("needs 100,000 wrapped TUT to propose", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.small, THRESHOLD - 1n);

      await expect(propose(f.governor, f.small, payment(f), "too small")).to.be.revertedWithCustomError(
        f.governor,
        "GovernorInsufficientProposerVotes"
      );
    });

    it("sets snapshot and deadline in seconds from the proposal", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const p = await propose(f.governor, f.alice, payment(f), "timing");
      const { timestamp } = await ethers.provider.getBlock(p.receipt.blockNumber);

      expect(await f.governor.proposalSnapshot(p.id)).to.equal(BigInt(timestamp + DAY));
      expect(await f.governor.proposalDeadline(p.id)).to.equal(BigInt(timestamp + 8 * DAY));
    });
  });

  describe("Quorum", function () {
    it("holds at the floor while little TUT is wrapped, then follows 4% of supply", async function () {
      const { tut, votes, governor, alice } = await loadFixture(fixture);
      const quorumNow = async () => {
        await mine(1);
        return governor.quorum((await time.latest()) - 1);
      };

      expect(await quorumNow()).to.equal(FLOOR);
      await wrap(tut, votes, alice, E(2_000_000));
      expect(await quorumNow()).to.equal(FLOOR);

      await tut.mint(alice.address, E(38_000_000));
      await wrap(tut, votes, alice, E(38_000_000));
      expect(await quorumNow()).to.equal(E(1_600_000)); // 4% of 40M
    });

    it("stops a small holder passing a proposal alone while little is wrapped", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.small, E(150_000));
      const p = await propose(f.governor, f.small, payment(f, E(9_750_000)), "drain");
      await openVoting(f.governor, p);
      await f.governor.connect(f.small).castVote(p.id, Vote.For);
      await closeVoting(f.governor, p);

      // A plain 4% quorum would be 6,000 TUT here, and this proposal would pass.
      const snapshot = await f.governor.proposalSnapshot(p.id);
      expect(await f.votes.getPastTotalSupply(snapshot)).to.equal(E(150_000));
      expect(await f.governor.quorum(snapshot)).to.equal(FLOOR);
      expect(await f.governor.state(p.id)).to.equal(State.Defeated);
    });

    it("ignores TUT wrapped after the snapshot", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const p = await propose(f.governor, f.alice, payment(f), "late money");
      await openVoting(f.governor, p);
      await wrap(f.tut, f.votes, f.bob, E(3_000_000));
      await f.governor.connect(f.bob).castVote(p.id, Vote.Against);

      const [against] = await f.governor.proposalVotes(p.id);
      expect(against).to.equal(0n);
    });

    it("extends voting when quorum is first reached near the end, so others can answer", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      await wrap(f.tut, f.votes, f.bob, E(3_000_000));
      const p = await propose(f.governor, f.alice, payment(f), "last minute");
      const original = await f.governor.proposalDeadline(p.id);

      await time.increaseTo(original - 60n);
      await f.governor.connect(f.alice).castVote(p.id, Vote.For);
      expect(await f.governor.proposalDeadline(p.id)).to.equal(original - 60n + 1n + BigInt(2 * DAY));

      await time.increaseTo(original + 1n);
      await f.governor.connect(f.bob).castVote(p.id, Vote.Against);
      await closeVoting(f.governor, p);
      expect(await f.governor.state(p.id)).to.equal(State.Defeated);
    });

    it("lets only a passed proposal change the floor, without rewriting earlier quorums", async function () {
      const f = await loadFixture(fixture);
      await expect(f.governor.connect(f.safe).setQuorumFloor(0)).to.be.revertedWithCustomError(
        f.governor,
        "GovernorOnlyExecutor"
      );

      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const action = {
        targets: [f.governor.target],
        values: [0],
        calldatas: [f.governor.interface.encodeFunctionData("setQuorumFloor", [E(500_000)])],
      };
      const p = await propose(f.governor, f.alice, action, "lower floor");
      await openVoting(f.governor, p);
      await f.governor.connect(f.alice).castVote(p.id, Vote.For);
      await closeVoting(f.governor, p);
      await queue(f.governor, p);
      await time.increase(TIMELOCK_DELAY);
      await expect(execute(f.governor, p)).to.emit(f.governor, "QuorumFloorUpdated").withArgs(FLOOR, E(500_000));
      await mine(1);

      expect(await f.governor.quorum((await time.latest()) - 1)).to.equal(E(500_000));
      expect(await f.governor.quorum(await f.governor.proposalSnapshot(p.id))).to.equal(FLOOR);
    });

    it("rejects a floor higher than all the vTUT that exists", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const action = {
        targets: [f.governor.target],
        values: [0],
        calldatas: [f.governor.interface.encodeFunctionData("setQuorumFloor", [E(1_000_000_000)])],
      };
      const p = await propose(f.governor, f.alice, action, "typo");
      await openVoting(f.governor, p);
      await f.governor.connect(f.alice).castVote(p.id, Vote.For);
      await closeVoting(f.governor, p);
      await queue(f.governor, p);
      await time.increase(TIMELOCK_DELAY);

      await expect(execute(f.governor, p)).to.be.revertedWithCustomError(
        f.governor,
        "TolaniGovernorQuorumFloorUnreachable"
      );
    });
  });

  describe("Full cycle and roles", function () {
    it("proposes, votes, queues, waits 48 hours and executes a treasury payment", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const p = await propose(f.governor, f.alice, payment(f), "pay");
      expect(await f.governor.state(p.id)).to.equal(State.Pending);

      await openVoting(f.governor, p);
      expect(await f.governor.state(p.id)).to.equal(State.Active);
      await f.governor.connect(f.alice).castVote(p.id, Vote.For);
      await closeVoting(f.governor, p);
      expect(await f.governor.state(p.id)).to.equal(State.Succeeded);

      await queue(f.governor, p);
      expect(await f.governor.state(p.id)).to.equal(State.Queued);
      await expect(execute(f.governor, p)).to.be.revertedWithCustomError(f.timelock, "TimelockUnexpectedOperationState");

      await time.increase(TIMELOCK_DELAY);
      await execute(f.governor, p);
      expect(await f.governor.state(p.id)).to.equal(State.Executed);
      expect(await f.tut.balanceOf(f.recipient.address)).to.equal(E(1_000));
      expect(await f.tut.balanceOf(f.treasury.target)).to.equal(E(9_749_000));
    });

    it("lets the Safe cancel a queued proposal during the delay", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const p = await propose(f.governor, f.alice, payment(f), "veto me");
      await openVoting(f.governor, p);
      await f.governor.connect(f.alice).castVote(p.id, Vote.For);
      await closeVoting(f.governor, p);
      const receipt = await (await queue(f.governor, p)).wait();
      const scheduled = receipt.logs
        .map((log) => f.timelock.interface.parseLog(log))
        .find((parsed) => parsed?.name === "CallScheduled");

      await f.timelock.connect(f.safe).cancel(scheduled.args.id);
      await time.increase(TIMELOCK_DELAY);
      expect(await f.governor.state(p.id)).to.equal(State.Canceled);
      await expect(execute(f.governor, p)).to.be.revertedWithCustomError(f.governor, "GovernorUnexpectedProposalState");
    });

    it("lets the proposer withdraw a proposal only before voting opens", async function () {
      const f = await loadFixture(fixture);
      await wrap(f.tut, f.votes, f.alice, E(2_000_000));
      const cancel = (p) => f.governor.connect(f.alice).cancel(p.targets, p.values, p.calldatas, p.hash);

      const early = await propose(f.governor, f.alice, payment(f), "withdrawn");
      expect(await f.governor.proposalNeedsQueuing(early.id)).to.equal(true);
      await cancel(early);
      expect(await f.governor.state(early.id)).to.equal(State.Canceled);

      const late = await propose(f.governor, f.alice, payment(f), "too late to withdraw");
      await openVoting(f.governor, late);
      await expect(cancel(late)).to.be.revertedWithCustomError(f.governor, "GovernorUnableToCancel");
    });

    it("moves the proposer role from the old Governor to the new one, and nothing else", async function () {
      const { timelock, governor, oldGovernor, safe, calls } = await loadFixture(fixture);
      const proposer = await timelock.PROPOSER_ROLE();
      const canceller = await timelock.CANCELLER_ROLE();

      expect(calls.map((c) => c.to)).to.deep.equal(Array(3).fill(timelock.target));
      expect(await timelock.hasRole(proposer, governor.target)).to.equal(true);
      expect(await timelock.hasRole(proposer, oldGovernor.address)).to.equal(false);
      expect(await timelock.hasRole(canceller, safe.address)).to.equal(true);
      expect(await timelock.hasRole(proposer, safe.address)).to.equal(false);
    });
  });

  describe("Deploy script helpers", function () {
    it("refuses Base mainnet until the migration gates are confirmed", function () {
      expect(() => deployScript.assertDeployAllowed(8453n, {})).to.throw("migration gates");
      expect(() => deployScript.assertDeployAllowed(8453n, { TOLANI_MIGRATION_GATES_PASSED: "no" })).to.throw();
      expect(() => deployScript.assertDeployAllowed(8453n, { TOLANI_MIGRATION_GATES_PASSED: "yes" })).not.to.throw();
      expect(() => deployScript.assertDeployAllowed(84532n, {})).not.to.throw();
    });

    it("writes the role changes as a Safe Transaction Builder batch", async function () {
      const { calls } = await loadFixture(fixture);
      const batch = deployScript.buildSafeBatch(calls, 8453n);

      expect(batch.chainId).to.equal("8453");
      expect(batch.transactions).to.have.length(3);
      expect(batch.transactions.every((t) => t.value === "0" && t.data.startsWith("0x"))).to.equal(true);
    });
  });
});

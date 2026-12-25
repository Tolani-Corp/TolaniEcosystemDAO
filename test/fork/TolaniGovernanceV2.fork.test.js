/**
 * Runs the migration against a local copy of Base mainnet. Nothing is sent to Base:
 * accounts are impersonated inside the local Hardhat node. Skipped in a normal test run.
 *
 *   npx hardhat --config hardhat.fork.config.js test test/fork/TolaniGovernanceV2.fork.test.js
 */
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time, mine, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const deployScript = require("../../scripts/governance/deploy-governance-v2");

const LIVE = {
  ...deployScript.BASE_ADDRESSES,
  treasury: "0x3FaB09377944144eB991DB2a5ADf2C96A5e8587c",
  converter: "0xF064C89198Ce3c595bf60ac0b6A12045CB49ebeD",
  l2Bridge: "0x4200000000000000000000000000000000000010",
};

const E = (n) => ethers.parseEther(String(n));

async function impersonate(address) {
  await impersonateAccount(address);
  await setBalance(address, E(10));
  return ethers.getSigner(address);
}

async function forkFixture() {
  const forkBlock = await ethers.provider.getBlockNumber();
  await mine(1); // later calls run in locally mined blocks
  return { forkBlock };
}

const tokenAbi = [
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function getVotes(address) view returns (uint256)",
  "function BRIDGE() view returns (address)",
  "function mint(address,uint256)",
];

const safeAbi = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) returns (bool)",
];

/** Executes through the live Safe contract, signing as its (impersonated) sole owner. */
async function execThroughSafe({ to, data }) {
  const safe = await ethers.getContractAt(safeAbi, LIVE.safe);
  const [ownerAddress] = await safe.getOwners();
  const owner = await impersonate(ownerAddress);
  const approvedBySender = ethers.concat([ethers.zeroPadValue(ownerAddress, 32), ethers.ZeroHash, "0x01"]);
  const zero = ethers.ZeroAddress;
  return (await safe.connect(owner).execTransaction(to, 0, data, 0, 0, 0, 0, zero, zero, approvedBySender)).wait();
}

describe("Tolani governance V2 on a Base fork", function () {
  this.timeout(10 * 60 * 1000);

  before(function () {
    if (!network.config.forking) this.skip();
  });

  it("confirms what is broken today", async function () {
    const { forkBlock } = await loadFixture(forkFixture);
    const tut = await ethers.getContractAt(tokenAbi, LIVE.tut);
    const oldGovernor = await ethers.getContractAt("TolaniEcosystemGovernor", LIVE.oldGovernor);

    await expect(tut.getVotes(LIVE.safe)).to.be.reverted;
    await expect(oldGovernor.getVotes(LIVE.safe, forkBlock - 1)).to.be.reverted;
    await expect(oldGovernor.quorum(forkBlock - 1)).to.be.reverted;
    expect(await oldGovernor.votingDelay()).to.equal(7200n);
    expect(await oldGovernor.votingPeriod()).to.equal(50400n);

    const [newer, older] = await Promise.all([forkBlock, forkBlock - 1000].map((n) => ethers.provider.getBlock(n)));
    expect((newer.timestamp - older.timestamp) / 1000).to.be.closeTo(0.2, 0.01);

    // Every Base TUT is held by a contract that cannot vote.
    expect((await tut.balanceOf(LIVE.treasury)) + (await tut.balanceOf(LIVE.converter))).to.equal(
      await tut.totalSupply()
    );
    expect(await tut.BRIDGE()).to.equal(LIVE.l2Bridge);

    const safe = await ethers.getContractAt(safeAbi, LIVE.safe);
    expect(await safe.getThreshold()).to.equal(1n);
    expect(await safe.getOwners()).to.have.length(1);
  });

  it("migrates through the Safe, then proposes, votes, queues and executes a treasury payment", async function () {
    await loadFixture(forkFixture);
    const [voter, recipient] = await ethers.getSigners();
    const tut = await ethers.getContractAt(tokenAbi, LIVE.tut);
    const timelock = await ethers.getContractAt("TolaniEcosystemTimelock", LIVE.timelock);
    const treasury = await ethers.getContractAt("TolaniTreasury", LIVE.treasury);

    // Stands in for bridging TUT from Ethereum, which mints through the L2 bridge.
    await (await tut.connect(await impersonate(LIVE.l2Bridge)).mint(voter.address, E(2_000_000))).wait();

    const { votes, governor } = await deployScript.deployGovernanceV2({
      tut: LIVE.tut,
      timelock: LIVE.timelock,
      quorumFloor: E(deployScript.DEFAULT_QUORUM_FLOOR_TUT),
    });
    const calls = await deployScript.buildMigrationCalls({ ...LIVE, newGovernor: governor.target });
    for (const call of calls) await execThroughSafe(call);

    const proposerRole = await timelock.PROPOSER_ROLE();
    expect(await timelock.hasRole(proposerRole, governor.target)).to.equal(true);
    expect(await timelock.hasRole(proposerRole, LIVE.oldGovernor)).to.equal(false);
    expect(await timelock.hasRole(await timelock.CANCELLER_ROLE(), LIVE.safe)).to.equal(true);
    expect(await timelock.getMinDelay()).to.equal(172_800n);

    await (await tut.connect(voter).approve(votes.target, E(2_000_000))).wait();
    await (await votes.depositFor(voter.address, E(2_000_000))).wait();
    await mine(1);

    const targets = [LIVE.treasury];
    const values = [0];
    const calldatas = [treasury.interface.encodeFunctionData("withdrawTokens", [LIVE.tut, recipient.address, E(1_000)])];
    const description = "Fork test: pay 1,000 TUT from the live treasury";
    const hash = ethers.id(description);
    const id = await governor.hashProposal(targets, values, calldatas, hash);

    await (await governor.propose(targets, values, calldatas, description)).wait();
    await time.increaseTo((await governor.proposalSnapshot(id)) + 1n);
    await (await governor.castVote(id, 1)).wait();
    await time.increaseTo((await governor.proposalDeadline(id)) + 1n);
    await (await governor.queue(targets, values, calldatas, hash)).wait();
    await expect(governor.execute(targets, values, calldatas, hash)).to.be.reverted;

    const before = await tut.balanceOf(LIVE.treasury);
    await time.increase(172_800);
    await (await governor.execute(targets, values, calldatas, hash)).wait();

    expect(await governor.state(id)).to.equal(7n); // Executed
    expect(await tut.balanceOf(recipient.address)).to.equal(E(1_000));
    expect(await tut.balanceOf(LIVE.treasury)).to.equal(before - E(1_000));
  });
});

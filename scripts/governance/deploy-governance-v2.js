/**
 * Deploy vTUT and TolaniEcosystemGovernorV2, then write the role changes as a Safe batch.
 *
 * This script deploys two contracts. It does NOT change any role: the Safe signers do that
 * by reviewing and executing the batch file. See docs/governance/BASE_GOVERNANCE_V2.md.
 *
 * On Base mainnet it refuses to run unless TOLANI_MIGRATION_GATES_PASSED=yes, because
 * docs/migrations/TOLANI_PROTOCOL_MONOREPO.md forbids new production deployments from
 * this repository until the migration gates pass.
 *
 *   QUORUM_FLOOR_TUT=1000000 npx hardhat run scripts/governance/deploy-governance-v2.js --network <name>
 */
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

const BASE_ADDRESSES = Object.freeze({
  tut: "0xAf7e938741a720508897Bf3a13538f6713A337A4",
  timelock: "0xb23f0662511ec0ee8d3760e3158a5Ab01551d52d",
  oldGovernor: "0xeEd65936FaEDb315c598F8b1aF796289BCE2B7f6",
  safe: "0x57dd8B744fd527c4cbd983d2878a29c5116ab855",
});

const DEFAULT_QUORUM_FLOOR_TUT = "1000000";

async function requireCode(label, address) {
  if ((await hre.ethers.provider.getCode(address)) === "0x") {
    throw new Error(`${label} ${address} has no contract code on this network`);
  }
}

async function deployGovernanceV2({ tut, timelock, quorumFloor }) {
  await requireCode("TUT", tut);
  await requireCode("Timelock", timelock);

  const Votes = await hre.ethers.getContractFactory("TolaniVotesTUT");
  const votes = await Votes.deploy(tut);
  await votes.waitForDeployment();

  const Governor = await hre.ethers.getContractFactory("TolaniEcosystemGovernorV2");
  const governor = await Governor.deploy(await votes.getAddress(), timelock, quorumFloor);
  await governor.waitForDeployment();

  return { votes, governor };
}

function assertDeployAllowed(chainId, env) {
  if (BigInt(chainId) === 8453n && env.TOLANI_MIGRATION_GATES_PASSED !== "yes") {
    throw new Error(
      "Refusing to deploy to Base mainnet: the migration gates in docs/migrations/TOLANI_PROTOCOL_MONOREPO.md are not confirmed."
    );
  }
}

/** The role changes, in order. All belong in one Safe transaction so they apply together. */
async function buildMigrationCalls({ timelock, newGovernor, oldGovernor, safe }) {
  const contract = await hre.ethers.getContractAt("TolaniEcosystemTimelock", timelock);
  const proposer = await contract.PROPOSER_ROLE();
  const canceller = await contract.CANCELLER_ROLE();

  const call = (method, role, account, description) => ({
    to: timelock,
    value: "0",
    data: contract.interface.encodeFunctionData(method, [role, account]),
    description,
  });

  return [
    call("grantRole", proposer, newGovernor, "Let Governor V2 queue passed proposals"),
    call("grantRole", canceller, safe, "Let the Safe cancel a queued proposal during the delay"),
    call("revokeRole", proposer, oldGovernor, "Remove the old Governor's proposer role"),
  ];
}

/** Safe Transaction Builder format. */
function buildSafeBatch(calls, chainId) {
  return {
    version: "1.0",
    chainId: String(chainId),
    createdAt: Date.now(),
    meta: {
      name: "Tolani governance V2 role migration",
      description: calls.map((c, i) => `${i + 1}. ${c.description}`).join(" | "),
    },
    transactions: calls.map(({ to, value, data }) => ({
      to,
      value,
      data,
      contractMethod: null,
      contractInputsValues: null,
    })),
  };
}

async function main() {
  const { chainId } = await hre.ethers.provider.getNetwork();
  assertDeployAllowed(chainId, process.env);

  const addresses =
    chainId === 8453n
      ? BASE_ADDRESSES
      : {
          tut: process.env.TUT_ADDRESS,
          timelock: process.env.TIMELOCK_ADDRESS,
          oldGovernor: process.env.OLD_GOVERNOR_ADDRESS,
          safe: process.env.SAFE_ADDRESS,
        };
  const missing = Object.entries(addresses)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length) throw new Error(`Missing addresses: ${missing.join(", ")}`);

  const floor = process.env.QUORUM_FLOOR_TUT || DEFAULT_QUORUM_FLOOR_TUT;
  if (hre.ethers.parseEther(floor) < hre.ethers.parseEther("100000")) {
    throw new Error("QUORUM_FLOOR_TUT must be at least the 100,000 TUT proposal threshold");
  }
  const { votes, governor } = await deployGovernanceV2({
    ...addresses,
    quorumFloor: hre.ethers.parseEther(floor),
  });

  const calls = await buildMigrationCalls({
    ...addresses,
    newGovernor: await governor.getAddress(),
  });

  const outDir = path.join(__dirname, "..", "..", "deployments");
  const outFile = path.join(outDir, `governance-v2-safe-batch-${chainId}.json`);
  fs.writeFileSync(outFile, `${JSON.stringify(buildSafeBatch(calls, chainId), null, 2)}\n`);

  console.log("vTUT:       ", await votes.getAddress());
  console.log("Governor V2:", await governor.getAddress());
  console.log("Safe batch: ", outFile);
  console.log("No role has changed. The Safe signers must review and execute the batch.");
}

module.exports = {
  BASE_ADDRESSES,
  DEFAULT_QUORUM_FLOOR_TUT,
  assertDeployAllowed,
  deployGovernanceV2,
  buildMigrationCalls,
  buildSafeBatch,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

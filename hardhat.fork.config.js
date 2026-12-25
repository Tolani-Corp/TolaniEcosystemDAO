/**
 * The project config with the local Hardhat node forked from Base mainnet, for test/fork.
 *
 *   npx hardhat --config hardhat.fork.config.js test test/fork/TolaniGovernanceV2.fork.test.js
 *
 * BASE_FORK_RPC_URL picks the RPC; BASE_FORK_BLOCK overrides the pinned block ("latest" for newest).
 */
const config = require("./hardhat.config");

const PINNED_BLOCK = "75134587"; // 2026-12-25
const block = process.env.BASE_FORK_BLOCK || PINNED_BLOCK;

module.exports = {
  ...config,
  networks: {
    ...config.networks,
    hardhat: {
      ...config.networks.hardhat,
      forking: {
        url: process.env.BASE_FORK_RPC_URL || "https://mainnet.base.org",
        ...(block === "latest" ? {} : { blockNumber: Number(block) }),
      },
      // Lets Hardhat run calls against Base blocks older than the fork point.
      chains: { 8453: { hardforkHistory: { cancun: 0 } } },
    },
  },
};

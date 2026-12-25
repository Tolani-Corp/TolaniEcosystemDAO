// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Governor} from "@openzeppelin/contracts/governance/Governor.sol";
import {GovernorCountingSimple} from "@openzeppelin/contracts/governance/extensions/GovernorCountingSimple.sol";
import {GovernorPreventLateQuorum} from "@openzeppelin/contracts/governance/extensions/GovernorPreventLateQuorum.sol";
import {GovernorSettings} from "@openzeppelin/contracts/governance/extensions/GovernorSettings.sol";
import {GovernorTimelockControl} from "@openzeppelin/contracts/governance/extensions/GovernorTimelockControl.sol";
import {GovernorVotes} from "@openzeppelin/contracts/governance/extensions/GovernorVotes.sol";
import {GovernorVotesQuorumFraction} from "@openzeppelin/contracts/governance/extensions/GovernorVotesQuorumFraction.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

/**
 * @title TolaniEcosystemGovernorV2
 * @notice Governor for the Tolani Ecosystem DAO on Base, voting with vTUT.
 * @dev Quorum is the larger of 4% of vTUT supply and an absolute floor. The percentage alone
 *      would be trivially small while little TUT is wrapped. A proposal that first reaches
 *      quorum near the end of voting is extended so others can respond.
 *      All durations are in seconds.
 */
contract TolaniEcosystemGovernorV2 is
    Governor,
    GovernorSettings,
    GovernorCountingSimple,
    GovernorVotes,
    GovernorVotesQuorumFraction,
    GovernorPreventLateQuorum,
    GovernorTimelockControl
{
    using Checkpoints for Checkpoints.Trace208;

    Checkpoints.Trace208 private _quorumFloorHistory;

    /// @dev The voting token does not keep time in seconds, so the delays would be wrong.
    error TolaniGovernorTokenNotTimestampBased();

    /// @dev The floor is above all the vTUT that exists, so no vote could ever reach it.
    error TolaniGovernorQuorumFloorUnreachable(uint256 quorumFloor, uint256 votingSupply);

    event QuorumFloorUpdated(uint256 oldQuorumFloor, uint256 newQuorumFloor);

    constructor(
        IVotes votingToken,
        TimelockController timelockController,
        uint256 initialQuorumFloor
    )
        Governor("Tolani Ecosystem Governor V2")
        GovernorSettings(
            1 days, // voting delay
            1 weeks, // voting period
            100_000e18 // proposal threshold
        )
        GovernorVotes(votingToken)
        GovernorVotesQuorumFraction(4)
        GovernorPreventLateQuorum(2 days)
        GovernorTimelockControl(timelockController)
    {
        // GovernorVotes falls back to block numbers if the token has no clock.
        if (clock() != block.timestamp) revert TolaniGovernorTokenNotTimestampBased();
        _setQuorumFloor(initialQuorumFloor);
    }

    /// @notice Absolute minimum quorum in force at `timepoint` (a Unix timestamp).
    function quorumFloor(uint256 timepoint) public view returns (uint256) {
        return _quorumFloorHistory.upperLookupRecent(SafeCast.toUint48(timepoint));
    }

    /**
     * @notice Change the floor. Only through a passed proposal, executed by the Timelock.
     * @dev The new floor cannot exceed the vTUT supply, which catches a mistyped value that
     *      would otherwise deadlock governance.
     */
    function setQuorumFloor(uint256 newQuorumFloor) external onlyGovernance {
        uint256 votingSupply = token().getPastTotalSupply(clock() - 1);
        if (newQuorumFloor > votingSupply) {
            revert TolaniGovernorQuorumFloorUnreachable(newQuorumFloor, votingSupply);
        }
        _setQuorumFloor(newQuorumFloor);
    }

    function quorum(
        uint256 timepoint
    ) public view override(Governor, GovernorVotesQuorumFraction) returns (uint256) {
        return Math.max(super.quorum(timepoint), quorumFloor(timepoint));
    }

    function _setQuorumFloor(uint256 newQuorumFloor) internal {
        uint256 oldQuorumFloor = _quorumFloorHistory.latest();
        _quorumFloorHistory.push(clock(), SafeCast.toUint208(newQuorumFloor));
        emit QuorumFloorUpdated(oldQuorumFloor, newQuorumFloor);
    }

    // Required overrides

    function votingDelay() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingDelay();
    }

    function votingPeriod() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingPeriod();
    }

    function proposalThreshold() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.proposalThreshold();
    }

    function proposalDeadline(
        uint256 proposalId
    ) public view override(Governor, GovernorPreventLateQuorum) returns (uint256) {
        return super.proposalDeadline(proposalId);
    }

    function state(uint256 proposalId) public view override(Governor, GovernorTimelockControl) returns (ProposalState) {
        return super.state(proposalId);
    }

    function proposalNeedsQueuing(
        uint256 proposalId
    ) public view override(Governor, GovernorTimelockControl) returns (bool) {
        return super.proposalNeedsQueuing(proposalId);
    }

    function _tallyUpdated(uint256 proposalId) internal override(Governor, GovernorPreventLateQuorum) {
        super._tallyUpdated(proposalId);
    }

    function _queueOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint48) {
        return super._queueOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _executeOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) {
        super._executeOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _cancel(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint256) {
        return super._cancel(targets, values, calldatas, descriptionHash);
    }

    function _executor() internal view override(Governor, GovernorTimelockControl) returns (address) {
        return super._executor();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {ERC20Wrapper} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Wrapper.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {Time} from "@openzeppelin/contracts/utils/types/Time.sol";

/**
 * @title TolaniVotesTUT (vTUT)
 * @notice 1:1 voting wrapper for TUT bridged to Base, which has no voting functions of its own.
 *         Deposit TUT to receive vTUT; withdraw at any time to get the same amount of TUT back.
 * @dev No owner, roles, pause or upgrade path: nobody, including governance, can move deposits.
 *      The DAO replaces this contract by pointing a new Governor at a new wrapper.
 *      The clock is `block.timestamp`, so Governor delays are in seconds and do not change
 *      when Base changes its block time.
 */
contract TolaniVotesTUT is ERC20, ERC20Permit, ERC20Votes, ERC20Wrapper {
    constructor(
        IERC20 underlyingTUT
    ) ERC20("Tolani Voting TUT", "vTUT") ERC20Permit("Tolani Voting TUT") ERC20Wrapper(underlyingTUT) {}

    /**
     * @dev Also self-delegates an account that has no delegate yet, so deposited TUT can vote
     *      without a second transaction. An existing delegate is left unchanged.
     */
    function depositFor(address account, uint256 value) public override returns (bool) {
        super.depositFor(account, value);
        if (delegates(account) == address(0)) {
            _delegate(account, account);
        }
        return true;
    }

    function clock() public view override returns (uint48) {
        return Time.timestamp();
    }

    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    function decimals() public view override(ERC20, ERC20Wrapper) returns (uint8) {
        return super.decimals();
    }

    function nonces(address owner) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }

    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes) {
        super._update(from, to, value);
    }
}

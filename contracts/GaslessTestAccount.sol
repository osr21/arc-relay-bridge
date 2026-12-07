// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title GaslessTestAccount
 * @notice Minimal ERC-4337 v0.7 account used ONLY to prove that the deployed
 *         Arc Mainnet USDC Paymaster sponsors a real UserOperation.
 *
 * Why this exists instead of a production account:
 *   - The canonical eth-infinitism SimpleAccountFactory (v0.7) is not deployed
 *     on Arc Mainnet, so there is no factory address to build initCode from.
 *   - The proof therefore deploys a single, tiny, self-contained account
 *     directly (no factory, empty initCode) and drives it through the real
 *     EntryPoint v0.7 and the real deployed Paymaster.
 *
 * Conformance:
 *   - validateUserOp() checks a single owner ECDSA signature over the
 *     EntryPoint userOpHash (eth-sign digest) and returns 0 (valid).
 *   - execute() routes the UserOp callData through the account.
 *   - It reads only immutables and runs ecrecover, so it satisfies the
 *     ERC-7562 validation rules enforced by Pimlico (no non-sender storage
 *     writes, no external state reads beyond precompiles).
 *
 * Arc compatibility:
 *   - EntryPoint is a `constant` (never `immutable`) so the contract keeps the
 *     single-immutable 0x60a0 init pattern that Arc requires.
 *   - Compiled with evmVersion "paris" (no PUSH0).
 *
 * NOT FOR PRODUCTION USE.
 */

struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits;
    uint256 preVerificationGas;
    bytes32 gasFees;
    bytes paymasterAndData;
    bytes signature;
}

contract GaslessTestAccount {
    /// @dev ERC-4337 v0.7 EntryPoint — CREATE2, identical on every EVM chain.
    address public constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;

    /// @dev Sole signer / owner of this test account.
    address public immutable owner;

    error NotEntryPoint();
    error NotAuthorized();
    error ExecutionFailed(bytes returnData);

    constructor(address _owner) {
        require(_owner != address(0), "account: zero owner");
        owner = _owner;
    }

    receive() external payable {}

    /// @notice ERC-4337 v0.7 account validation entry point.
    ///         Returns 0 (valid) when the owner's signature over `userOpHash`
    ///         (eth-sign digest) recovers.
    function validateUserOp(
        PackedUserOperation calldata userOp,
        bytes32 userOpHash,
        uint256
    ) external view returns (uint256) {
        if (msg.sender != ENTRY_POINT) revert NotEntryPoint();
        address recovered = _recover(_ethMessageHash(userOpHash), userOp.signature);
        if (recovered == address(0) || recovered != owner) {
            // Return SIG_VALIDATION_FAILED rather than reverting so that bundler
            // gas estimation (which simulates with a dummy signature) still runs.
            return 1;
        }
        return 0; // valid, no time-bounded validity
    }

    /// @notice Single external call, reachable by the EntryPoint (during a
    ///         UserOp) or directly by the owner (for setup transactions).
    function execute(address target, uint256 value, bytes calldata data) external {
        if (msg.sender != ENTRY_POINT && msg.sender != owner) revert NotAuthorized();
        (bool ok, bytes memory ret) = target.call{ value: value }(data);
        if (!ok) revert ExecutionFailed(ret);
    }

    function _ethMessageHash(bytes32 h) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
    }

    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return address(0);
        // Reject the high half of the curve order (EIP-2 malleability guard).
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            return address(0);
        }
        return ecrecover(digest, v, r, s);
    }
}

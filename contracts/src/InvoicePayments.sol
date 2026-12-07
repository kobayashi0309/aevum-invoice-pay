// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice EIP-3009 (USDC-style) signed transfers. tUSD8 on Aevum implements this.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title InvoicePayments
/// @notice Invoice payments in a stablecoin (tUSD8 on QDay Aevum testnet) for the
///         Aevum Builder Challenge #1, Invoice Payments track.
/// @dev The merchant issues an invoice on chain: `issueInvoice(invoiceId, amountDue)`,
///      where `invoiceId` is the invoice number (any bytes32, e.g. keccak256 of the
///      invoice reference). The buyer then pays that exact amount, in one of two ways:
///      1. `pay`: the buyer approves this contract, then calls `pay` (two transactions,
///         buyer pays gas).
///      2. `payWithAuthorization`: the buyer signs an EIP-3009 message off-chain and
///         anyone (a relayer, the merchant, a backend) submits it. The buyer needs no
///         native gas token at all.
///      The `Paid` event is the receipt: it binds the invoice id, the payer, the amount
///      and (through the block) the time, and `invoiceOf` lets anyone verify it.
///
///      Built on the Aevum Starter Kit's `Checkout` (MIT, PQA Labs) and its payment
///      plumbing. What changes versus the kit contract:
///      - Invoices are issued on chain by the merchant, so the amount due is public
///        and fixed before anyone pays.
///      - The paid amount must equal the amount due. The kit contract lets anyone pay
///        any amount and marks the order paid (its README calls this out as a known
///        limit); here a wrong amount reverts with `WrongAmount`.
///      - The signed EIP-3009 nonce is bound to the invoice id, so a relayer cannot
///        reuse a signature to settle a different invoice.
contract InvoicePayments {
    using SafeERC20 for IERC20;

    struct Invoice {
        uint256 amountDue;
        address payer;
        uint64 paidAt;
        uint256 amountPaid;
    }

    /// @notice Same shape as the starter kit's receipt view, kept for tooling compat.
    struct Payment {
        address payer;
        uint64 paidAt;
        uint256 amount;
    }

    IERC20 public immutable token;
    address public immutable merchant;

    mapping(bytes32 invoiceId => Invoice) private _invoices;

    event InvoiceIssued(bytes32 indexed invoiceId, uint256 amountDue);
    event Paid(bytes32 indexed invoiceId, address indexed payer, uint256 amount);

    error AlreadyIssued(bytes32 invoiceId);
    error AlreadyPaid(bytes32 invoiceId);
    error UnknownInvoice(bytes32 invoiceId);
    error WrongAmount(bytes32 invoiceId, uint256 expected, uint256 actual);
    error NotMerchant();
    error ZeroAmount();
    error ZeroAddress();

    constructor(IERC20 token_, address merchant_) {
        if (address(token_) == address(0) || merchant_ == address(0)) revert ZeroAddress();
        token = token_;
        merchant = merchant_;
    }

    /// @notice Issue an invoice. Only the merchant can issue, each id only once.
    function issueInvoice(bytes32 invoiceId, uint256 amountDue) external {
        if (msg.sender != merchant) revert NotMerchant();
        if (amountDue == 0) revert ZeroAmount();
        if (_invoices[invoiceId].amountDue != 0) revert AlreadyIssued(invoiceId);
        _invoices[invoiceId].amountDue = amountDue;
        emit InvoiceIssued(invoiceId, amountDue);
    }

    /// @notice Pay invoice `invoiceId` with tokens you have approved to this contract.
    ///         `amount` must equal the amount due.
    function pay(bytes32 invoiceId, uint256 amount) external {
        _record(invoiceId, msg.sender, amount);
        token.safeTransferFrom(msg.sender, merchant, amount);
    }

    /// @notice Pay invoice `invoiceId` with an EIP-3009 `ReceiveWithAuthorization`
    ///         signed by `from`. The signed nonce must be `authorizationNonce(invoiceId)`
    ///         and `to` in the signed message must be this contract.
    function payWithAuthorization(
        bytes32 invoiceId,
        address from,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        _record(invoiceId, from, amount);
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), amount, validAfter, validBefore, authorizationNonce(invoiceId), v, r, s
        );
        token.safeTransfer(merchant, amount);
    }

    /// @notice The EIP-3009 nonce a buyer must sign to pay `invoiceId` through this contract.
    function authorizationNonce(bytes32 invoiceId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), invoiceId));
    }

    function invoiceOf(bytes32 invoiceId) external view returns (Invoice memory) {
        return _invoices[invoiceId];
    }

    function paymentOf(bytes32 invoiceId) external view returns (Payment memory) {
        Invoice memory inv = _invoices[invoiceId];
        return Payment({payer: inv.payer, paidAt: inv.paidAt, amount: inv.amountPaid});
    }

    function isPaid(bytes32 invoiceId) external view returns (bool) {
        return _invoices[invoiceId].payer != address(0);
    }

    function _record(bytes32 invoiceId, address payer, uint256 amount) private {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.amountDue == 0) revert UnknownInvoice(invoiceId);
        if (inv.payer != address(0)) revert AlreadyPaid(invoiceId);
        if (amount != inv.amountDue) revert WrongAmount(invoiceId, inv.amountDue, amount);
        inv.payer = payer;
        inv.paidAt = uint64(block.timestamp);
        inv.amountPaid = amount;
        emit Paid(invoiceId, payer, amount);
    }
}

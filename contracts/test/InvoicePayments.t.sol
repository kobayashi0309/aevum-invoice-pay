// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {InvoicePayments} from "../src/InvoicePayments.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {Signing} from "./Signing.sol";

contract InvoicePaymentsTest is Test {
    MockUSD8 token;
    InvoicePayments invoices;
    address merchant = makeAddr("merchant");
    address buyer;
    uint256 buyerKey;
    address relayer = makeAddr("relayer");
    address stranger = makeAddr("stranger");

    bytes32 constant INVOICE = keccak256("INV-2026-001");
    uint256 constant DUE = 5e6; // 5 tUSD8

    function setUp() public {
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        token = new MockUSD8();
        invoices = new InvoicePayments(IERC20(address(token)), merchant);
        token.mint(buyer, 100e6);
        vm.prank(merchant);
        invoices.issueInvoice(INVOICE, DUE);
    }

    // ---------- issueInvoice ----------

    function test_issue_recordsAmountDueAndEmits() public {
        bytes32 id = keccak256("INV-2026-002");
        vm.expectEmit(true, false, false, true, address(invoices));
        emit InvoicePayments.InvoiceIssued(id, 7e6);
        vm.prank(merchant);
        invoices.issueInvoice(id, 7e6);
        assertEq(invoices.invoiceOf(id).amountDue, 7e6);
        assertFalse(invoices.isPaid(id));
    }

    function test_issue_revertsForNonMerchant() public {
        vm.prank(stranger);
        vm.expectRevert(InvoicePayments.NotMerchant.selector);
        invoices.issueInvoice(keccak256("INV-X"), DUE);
    }

    function test_issue_revertsOnZeroAmount() public {
        vm.prank(merchant);
        vm.expectRevert(InvoicePayments.ZeroAmount.selector);
        invoices.issueInvoice(keccak256("INV-ZERO"), 0);
    }

    function test_issue_revertsOnDuplicate() public {
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(InvoicePayments.AlreadyIssued.selector, INVOICE));
        invoices.issueInvoice(INVOICE, DUE);
    }

    // ---------- pay (approve + call) ----------

    function test_pay_movesFundsAndRecordsReceipt() public {
        vm.startPrank(buyer);
        token.approve(address(invoices), DUE);
        vm.expectEmit(true, true, false, true, address(invoices));
        emit InvoicePayments.Paid(INVOICE, buyer, DUE);
        invoices.pay(INVOICE, DUE);
        vm.stopPrank();

        assertEq(token.balanceOf(merchant), DUE);
        assertEq(token.balanceOf(address(invoices)), 0);
        assertTrue(invoices.isPaid(INVOICE));
        InvoicePayments.Invoice memory inv = invoices.invoiceOf(INVOICE);
        assertEq(inv.payer, buyer);
        assertEq(inv.amountPaid, DUE);
        assertEq(inv.paidAt, uint64(block.timestamp));
        assertEq(invoices.paymentOf(INVOICE).amount, DUE);
    }

    function test_pay_revertsOnWrongAmount() public {
        vm.startPrank(buyer);
        token.approve(address(invoices), DUE);
        vm.expectRevert(
            abi.encodeWithSelector(InvoicePayments.WrongAmount.selector, INVOICE, DUE, DUE - 1)
        );
        invoices.pay(INVOICE, DUE - 1);
        vm.stopPrank();
        assertFalse(invoices.isPaid(INVOICE));
    }

    function test_pay_revertsOnUnknownInvoice() public {
        bytes32 id = keccak256("INV-MISSING");
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(InvoicePayments.UnknownInvoice.selector, id));
        invoices.pay(id, DUE);
    }

    function test_pay_revertsOnSecondPayment() public {
        vm.startPrank(buyer);
        token.approve(address(invoices), 2 * DUE);
        invoices.pay(INVOICE, DUE);
        vm.expectRevert(abi.encodeWithSelector(InvoicePayments.AlreadyPaid.selector, INVOICE));
        invoices.pay(INVOICE, DUE);
        vm.stopPrank();
    }

    function test_pay_revertsWithoutApproval() public {
        vm.prank(buyer);
        vm.expectRevert();
        invoices.pay(INVOICE, DUE);
        assertFalse(invoices.isPaid(INVOICE));
    }

    // ---------- payWithAuthorization (EIP-3009, gasless for the buyer) ----------

    function _sign(bytes32 invoiceId, uint256 value, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        Signing.Auth memory a = Signing.Auth({
            from: buyer,
            to: address(invoices),
            value: value,
            validAfter: 0,
            validBefore: validBefore,
            nonce: invoices.authorizationNonce(invoiceId)
        });
        return Signing.signReceive(vm, buyerKey, token.DOMAIN_SEPARATOR(), a);
    }

    function test_payWithAuthorization_relayerSubmits() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(INVOICE, DUE, deadline);

        vm.prank(relayer); // the buyer never sends a transaction
        invoices.payWithAuthorization(INVOICE, buyer, DUE, 0, deadline, v, r, s);

        assertEq(token.balanceOf(merchant), DUE);
        assertEq(token.balanceOf(buyer), 95e6);
        assertEq(invoices.invoiceOf(INVOICE).payer, buyer);
    }

    function test_payWithAuthorization_signatureIsBoundToInvoice() public {
        bytes32 other = keccak256("INV-2026-002");
        vm.prank(merchant);
        invoices.issueInvoice(other, DUE);
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(INVOICE, DUE, deadline);

        // Same signature, different invoice id: the nonce no longer matches.
        vm.prank(relayer);
        vm.expectRevert(MockUSD8.InvalidSignature.selector);
        invoices.payWithAuthorization(other, buyer, DUE, 0, deadline, v, r, s);
    }

    function test_payWithAuthorization_revertsOnAmountAboveDue() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(INVOICE, DUE + 1, deadline);

        // Even a validly signed amount is refused when it is not the amount due.
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(InvoicePayments.WrongAmount.selector, INVOICE, DUE, DUE + 1)
        );
        invoices.payWithAuthorization(INVOICE, buyer, DUE + 1, 0, deadline, v, r, s);
    }

    function test_payWithAuthorization_expired() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(INVOICE, DUE, deadline);

        vm.warp(deadline + 1);
        vm.prank(relayer);
        vm.expectRevert(MockUSD8.AuthorizationExpired.selector);
        invoices.payWithAuthorization(INVOICE, buyer, DUE, 0, deadline, v, r, s);
    }
}

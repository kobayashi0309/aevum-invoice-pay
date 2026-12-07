# Invoice Payments on Aevum

**Aevum Builder Challenge #1 — Invoice Payments track** (QDay / DoraHacks).

A freelancer or small business issues an invoice; the client pays it in the tUSD8
stablecoin on **QDay Aevum Testnet** (chain `44005`). The invoice itself lives on
chain: the merchant fixes the amount due with `issueInvoice`, and the contract only
accepts payment of exactly that amount. The `Paid` event is the receipt — anyone can
verify who paid which invoice, how much, and when, with `invoiceOf`.

Two ways to pay the same invoice:

- **Standard** — the buyer approves the contract and calls `pay` (two transactions,
  buyer pays gas).
- **Gasless** — the buyer signs an EIP-3009 `ReceiveWithAuthorization` off-chain and
  a relayer submits it. The buyer needs **no tQDAY at all**.

```
merchant ── issueInvoice(invoiceId, amountDue) ──▶ InvoicePayments
buyer    ── approve(InvoicePayments, amountDue) ─▶ tUSD8
buyer    ── pay(invoiceId, amountDue) ───────────▶ InvoicePayments ──▶ merchant
   or
buyer    ── signs EIP-3009 authorization ── off-chain
relayer  ── payWithAuthorization(invoiceId, …) ──▶ InvoicePayments ──▶ merchant
receipt  =  Paid(invoiceId, payer, amount) event + invoiceOf(invoiceId)
```

## What is different from the starter kit's `Checkout`

This project is built on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit)
(MIT, PQA Labs) and keeps its payment plumbing (EIP-3009 nonce binding, relayer rails,
chunked log reading, Shanghai checks). The contract, `contracts/src/InvoicePayments.sol`,
changes the parts that matter for invoices:

| | Kit `Checkout` | `InvoicePayments` |
|---|---|---|
| Amount due | Decided by the app, never checked on chain | **Issued on chain by the merchant** (`issueInvoice`) |
| Wrong amount | `pay(orderId, 1)` marks an order paid for 0.000001 tUSD8 (the kit README calls this out as a known limit) | Reverts with `WrongAmount` — payment must equal the amount due |
| Paying an unknown id | Accepted | Reverts with `UnknownInvoice` |
| Receipt | `Paid` event + `paymentOf` | `Paid` event + `invoiceOf` (amount due, payer, paid amount, time) and a kit-compatible `paymentOf` |

The signed EIP-3009 nonce is bound to the invoice id
(`keccak256(abi.encode(contract, invoiceId))`), so a relayer cannot reuse a buyer's
signature to settle a different invoice, and `receiveWithAuthorization` (not
`transferWithAuthorization`) means only this contract can pull the signed funds.

## Deployment (Aevum Testnet, chain 44005)

| | |
|---|---|
| InvoicePayments | _pending testnet deployment — filled in at submission_ |
| Token (tUSD8) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |
| Explorer | https://explorer-test.qday.info |

The Aevum explorer's contract verifier is not working yet (see the starter kit
README), so `forge verify-contract` fails for now; the full source is in this repo
at the exact commit that was deployed, which is linked in the submission.

## Quickstart

You need [Node 22+](https://nodejs.org), [pnpm](https://pnpm.io/installation) and
[Foundry](https://book.getfoundry.sh/getting-started/installation).

```bash
make install   # Solidity libs + JS packages
make check     # build, Shanghai opcode check, unit tests, fork tests, typecheck
```

### Run the whole flow locally (no funds needed)

```bash
# terminal 1: local chain with Aevum's EVM rules
make anvil

# terminal 2: deploy MockUSD8 + InvoicePayments (merchant = deployer)
cd contracts && forge script script/DeployInvoice.s.sol \
  --rpc-url http://127.0.0.1:8545 --broadcast --private-key <anvil account 0 key>

# fund the buyer (MockUSD8 mint is open on local chains only)
cast send <MockUSD8> 'mint(address,uint256)' <buyer> 100000000 \
  --rpc-url http://127.0.0.1:8545 --private-key <anvil account 0 key>

# run the demo: issue → standard pay, issue → gasless pay, read the receipts back
cp examples/.env.example examples/.env   # set RPC_URL, INVOICE_CONTRACT and the three keys
pnpm example invoice-flow
```

Verified locally (2026-12-07): both payments settle, the merchant receives
5 + 5 tUSD8, and `invoiceOf` returns the payer, amount and timestamp for each invoice.

### Web app

The kit's Next.js app, adapted to invoices: the checkout page reads the merchant
and the invoice from the chain, lets the merchant issue the demo invoice on chain,
and only then enables payment (standard or gasless through the built-in relayer).

```bash
cp web/.env.example web/.env.local   # NEXT_PUBLIC_CHECKOUT_AEVUM = your deployment
make dev                             # http://localhost:3000
```

### Deploy to Aevum testnet

Get test tokens first (web faucet at https://faucet.qday.info, or the Discord
faucet — see `STARTER-KIT.md`), then:

```bash
cast wallet import aevum-deployer --interactive   # a TEST wallet key, once
cd contracts && forge script script/DeployInvoice.s.sol \
  --rpc-url https://rpc-test.qday.info --broadcast --legacy --account aevum-deployer
```

## Tests

- `contracts/test/InvoicePayments.t.sol` — 13 tests: issuance rules (merchant-only,
  no duplicates, no zero amounts), exact-amount enforcement, unknown invoices,
  double payment, the gasless relayer flow, signature-to-invoice binding, expiry.
- `contracts/test/Checkout.t.sol` — the kit's original 11 tests, unchanged.
- `make test-fork` runs the kit's fork tests against the real tUSD8.

## Layout

```
contracts/src/InvoicePayments.sol   the invoice contract (this project's core)
contracts/src/Checkout.sol          the kit's example contract, kept for reference
contracts/script/DeployInvoice.s.sol
examples/src/invoice-flow.ts        the end-to-end demo script (issue, pay, gasless pay, receipts)
web/                                Next.js app: setup check, invoice checkout, receipts, activity
packages/aevum/                     chain config, ABIs (incl. invoicePaymentsAbi), EIP-3009 helpers
STARTER-KIT.md                      the starter kit's original README
```

## Licenses and credit

MIT licensed. Built on the Aevum Starter Kit (MIT, © 2026 PQA Labs) — its `LICENSE`
file is kept in this repo, and third-party licenses are listed in `NOTICE.md`.

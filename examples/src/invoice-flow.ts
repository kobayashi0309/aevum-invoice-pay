/**
 * Invoice Payments, end to end — the demo flow for this project:
 *   1. MERCHANT issues invoice #1 on chain (the amount due is fixed on chain).
 *   2. BUYER pays invoice #1 the standard way (approve + pay, buyer pays gas).
 *   3. MERCHANT issues invoice #2.
 *   4. BUYER signs an EIP-3009 authorization off-chain (free, no gas) and the
 *      RELAYER submits it — the buyer needs no tQDAY at all for this payment.
 *   5. Both invoices are read back from the chain: the `Paid` events are the
 *      receipts, and `invoiceOf` shows payer, amount and time for each.
 *
 *   INVOICE_CONTRACT=0x… pnpm example invoice-flow
 *   AMOUNT=1 pnpm example invoice-flow        # tUSD8 per invoice (default 1)
 *   INVOICE_PREFIX=INV-2026 pnpm example invoice-flow
 */
import {
  createWalletClient,
  formatUnits,
  http,
  keccak256,
  parseAbi,
  parseSignature,
  parseUnits,
  toHex,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevumTestnet, authorizationWindow, checkoutTypedData, erc20Abi, txUrl } from "@aevum-kit/aevum";
import { connect, requiredAddress, requiredKey } from "./env";

const invoiceAbi = parseAbi([
  "function token() view returns (address)",
  "function merchant() view returns (address)",
  "function issueInvoice(bytes32 invoiceId, uint256 amountDue)",
  "function pay(bytes32 invoiceId, uint256 amount)",
  "function payWithAuthorization(bytes32 invoiceId, address from, uint256 amount, uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationNonce(bytes32 invoiceId) view returns (bytes32)",
  "function invoiceOf(bytes32 invoiceId) view returns ((uint256 amountDue, address payer, uint64 paidAt, uint256 amountPaid))",
  "function isPaid(bytes32 invoiceId) view returns (bool)",
  "event InvoiceIssued(bytes32 indexed invoiceId, uint256 amountDue)",
  "event Paid(bytes32 indexed invoiceId, address indexed payer, uint256 amount)",
]);

const { client, chain, rpcUrl } = await connect();
const contract = requiredAddress("INVOICE_CONTRACT");
const merchant = createWalletClient({
  account: privateKeyToAccount(requiredKey("MERCHANT_KEY")),
  chain,
  transport: http(rpcUrl),
});
const buyer = createWalletClient({
  account: privateKeyToAccount(requiredKey("BUYER_KEY")),
  chain,
  transport: http(rpcUrl),
});
const relayer = createWalletClient({
  account: privateKeyToAccount(requiredKey("RELAYER_KEY")),
  chain,
  transport: http(rpcUrl),
});

const token = await client.readContract({ address: contract, abi: invoiceAbi, functionName: "token" });
const onChainMerchant = await client.readContract({ address: contract, abi: invoiceAbi, functionName: "merchant" });
if (onChainMerchant !== merchant.account.address) {
  console.error(`MERCHANT_KEY (${merchant.account.address}) is not the contract merchant (${onChainMerchant}).`);
  process.exit(1);
}
const decimals = await client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
const amount = parseUnits(process.env.AMOUNT ?? "1", decimals);
const prefix = process.env.INVOICE_PREFIX ?? `INV-${new Date().toISOString().slice(0, 10)}`;
const invoiceId = (n: number) => keccak256(toHex(`${prefix}-${n}-${Date.now()}`));
const link = (hash: string) => (chain.id === aevumTestnet.id ? txUrl(hash) : `tx ${hash}`);
const show = (label: string, value: bigint) => console.log(`  ${label}: ${formatUnits(value, decimals)} tUSD8`);

console.log(`InvoicePayments ${contract} on chain ${chain.id}`);
console.log(`merchant ${merchant.account.address}, buyer ${buyer.account.address}, relayer ${relayer.account.address}`);
show("buyer balance before", await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [buyer.account.address] }));
show("merchant balance before", await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [merchant.account.address] }));

async function send(label: string, hash: `0x${string}`) {
  const receipt = await client.waitForTransactionReceipt({ hash });
  console.log(`${label}: ${receipt.status} in block ${receipt.blockNumber} — ${link(hash)}`);
  if (receipt.status !== "success") process.exit(1);
  return receipt;
}

// ---- Invoice #1: standard payment (approve + pay) ----
const inv1 = invoiceId(1);
await send("issue invoice #1", await merchant.writeContract({ address: contract, abi: invoiceAbi, functionName: "issueInvoice", args: [inv1, amount], type: "legacy" }));
await send("buyer approves", await buyer.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [contract, amount], type: "legacy" }));
await send("buyer pays invoice #1", await buyer.writeContract({ address: contract, abi: invoiceAbi, functionName: "pay", args: [inv1, amount], type: "legacy" }));

// ---- Invoice #2: gasless payment (EIP-3009 signature + relayer) ----
const inv2 = invoiceId(2);
await send("issue invoice #2", await merchant.writeContract({ address: contract, abi: invoiceAbi, functionName: "issueInvoice", args: [inv2, amount], type: "legacy" }));
const nonce = await client.readContract({ address: contract, abi: invoiceAbi, functionName: "authorizationNonce", args: [inv2] });
const { validAfter, validBefore } = authorizationWindow(600);
const signature = await buyer.account.signTypedData(
  checkoutTypedData(chain.id, token, { from: buyer.account.address, to: contract, value: amount, validAfter, validBefore, nonce }),
);
const { v, r, s, yParity } = parseSignature(signature);
const call = {
  account: relayer.account,
  address: contract,
  abi: invoiceAbi,
  functionName: "payWithAuthorization",
  args: [inv2, buyer.account.address, amount, validAfter, validBefore, v !== undefined ? Number(v) : 27 + (yParity ?? 0), r, s],
} as const;
await client.simulateContract(call);
await send("relayer submits gasless payment for invoice #2", await relayer.writeContract({ ...call, type: "legacy" }));

// ---- Receipts: read both invoices back from the chain ----
for (const [label, id] of [["invoice #1", inv1], ["invoice #2", inv2]] as const) {
  const inv = await client.readContract({ address: contract, abi: invoiceAbi, functionName: "invoiceOf", args: [id] });
  console.log(
    `${label} (${id}): due ${formatUnits(inv.amountDue, decimals)} tUSD8, paid ${formatUnits(inv.amountPaid, decimals)} tUSD8 ` +
      `by ${inv.payer} at ${new Date(Number(inv.paidAt) * 1000).toISOString()}`,
  );
}
show("buyer balance after", await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [buyer.account.address] }));
show("merchant balance after", await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [merchant.account.address] }));
console.log("Done: one standard payment and one gasless payment, both settled on chain.");

import { keccak256, toHex, type Hex } from "viem";

/**
 * The demo invoice. The merchant issues it on chain with `issueInvoice(orderId, total)`;
 * the contract then only accepts payment of exactly that total. Everything else about
 * the invoice (the lines below) lives in your app.
 */
export const demoOrder = {
  lines: [
    { label: "Design work — December", amount: "1.00" },
    { label: "Service fee", amount: "0.05" },
  ],
  total: "1.05",
};

/**
 * What the demo invoice costs. The relayer only submits payments for exactly this
 * amount, so nobody can make it pay gas for dust payments — and the contract itself
 * reverts unless the amount equals the issued amount due. In a real app, look the
 * invoice up in your database (or read `invoiceOf` on chain) instead.
 */
export function priceOf(_orderId: Hex): string {
  return demoOrder.total;
}

export function newOrderId(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return keccak256(toHex(bytes));
}

/** Short, human-friendly label for a bytes32 order id. */
export function orderLabel(orderId: Hex): string {
  return `#${orderId.slice(2, 6).toUpperCase()}-${orderId.slice(-4).toUpperCase()}`;
}

export function short(value: string, head = 6, tail = 4): string {
  return value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
}

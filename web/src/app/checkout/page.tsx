"use client";

import { authorizationWindow, checkoutTypedData, erc20Abi, invoicePaymentsAbi, txUrl } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";
import { parseUnits, type Hash, type Hex } from "viem";
import { useAccount, useConfig, useReadContract } from "wagmi";
import { readContract, signTypedData, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { CheckIcon } from "@/components/Icons";
import { useToken } from "@/components/useToken";
import { useNetwork } from "@/lib/network";
import { explain } from "@/lib/errors";
import { demoOrder, newOrderId, orderLabel, short } from "@/lib/order";

type Mode = "gasless" | "standard";
type Phase = "idle" | "working" | "done" | "error";

const STEPS: Record<Mode, { title: string; who: string }[]> = {
  gasless: [
    { title: "Sign payment authorization", who: "EIP-3009 · your wallet signs, no gas" },
    { title: "Relayer submits transaction", who: "payWithAuthorization · the relayer pays gas" },
    { title: "Confirmed on Aevum", who: "The Paid event is your receipt" },
  ],
  standard: [
    { title: "Approve tUSD8", who: "approve(InvoicePayments, exact total) · you pay gas" },
    { title: "Pay invoice", who: "InvoicePayments.pay(invoiceId, amount) · you pay gas" },
    { title: "Confirmed on Aevum", who: "The Paid event is your receipt" },
  ],
};

export default function CheckoutPage() {
  const { net } = useNetwork();
  const appChain = net.chain;
  const checkoutAddress = net.checkout;
  const hasExplorer = net.hasExplorer;
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === appChain.id;
  const token = useToken();

  const [mode, setMode] = useState<Mode>("gasless");
  const [orderId, setOrderId] = useState<Hex | null>(null);
  const [step, setStep] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [block, setBlock] = useState<bigint | null>(null);

  useEffect(() => setOrderId(newOrderId()), []);

  const relay = useQuery({
    queryKey: ["relay-status", appChain.id],
    queryFn: async () => (await fetch(`/api/relay?chainId=${appChain.id}`)).json() as Promise<{ enabled: boolean; relayer: string | null }>,
  });
  const gaslessAvailable = relay.data?.enabled ?? false;
  useEffect(() => {
    if (relay.data) setMode(relay.data.enabled ? "gasless" : "standard");
  }, [relay.data]);

  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: appChain.id,
    query: { enabled: onChain && Boolean(token.address) },
  });

  const amount = parseUnits(demoOrder.total, token.decimals);
  const enoughBalance = balance.data === undefined || balance.data >= amount;
  const busy = phase === "working";

  // The invoice must exist on chain before anyone can pay it: the merchant issues it
  // with issueInvoice, which fixes the amount due. Until then there is nothing to pay.
  const merchant = useReadContract({
    address: checkoutAddress,
    abi: invoicePaymentsAbi,
    functionName: "merchant",
    chainId: appChain.id,
    query: { enabled: onChain && Boolean(checkoutAddress) },
  });
  const invoice = useReadContract({
    address: checkoutAddress,
    abi: invoicePaymentsAbi,
    functionName: "invoiceOf",
    args: orderId ? [orderId] : undefined,
    chainId: appChain.id,
    query: { enabled: onChain && Boolean(checkoutAddress) && Boolean(orderId) },
  });
  const issued = (invoice.data?.amountDue ?? 0n) > 0n;
  const isMerchant = Boolean(address && merchant.data && address === merchant.data);
  const [issuing, setIssuing] = useState(false);

  async function onIssue() {
    if (!checkoutAddress || !orderId) return;
    setError(null);
    setIssuing(true);
    try {
      const hash = await writeContract(config, {
        address: checkoutAddress,
        abi: invoicePaymentsAbi,
        functionName: "issueInvoice",
        args: [orderId, amount],
        chainId: appChain.id,
      });
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("Issuing the invoice reverted on chain.");
      await invoice.refetch();
    } catch (e) {
      setError(explain(e));
    } finally {
      setIssuing(false);
    }
  }

  function reset(nextMode = mode) {
    // A paid invoice can't be paid again (the contract reverts with AlreadyPaid), so start a fresh one.
    if (phase === "done") setOrderId(newOrderId());
    setMode(nextMode);
    setStep(0);
    setPhase("idle");
    setError(null);
    setTxHash(null);
    setBlock(null);
  }

  /** Stop before any signature or gas is spent if this invoice was already paid. */
  async function assertUnpaid(id: Hex) {
    if (!checkoutAddress) return;
    const paid = await readContract(config, { address: checkoutAddress, abi: invoicePaymentsAbi, functionName: "isPaid", args: [id], chainId: appChain.id });
    if (paid) throw new Error("This invoice is already paid. Start a new invoice.");
  }

  async function payGasless() {
    if (!address || !checkoutAddress || !token.address || !orderId) return;
    await assertUnpaid(orderId);
    // 1. Sign. The nonce comes from the contract and ties this signature to this order.
    const nonce = await readContract(config, { address: checkoutAddress, abi: invoicePaymentsAbi, functionName: "authorizationNonce", args: [orderId], chainId: appChain.id });
    const { validAfter, validBefore } = authorizationWindow(600);
    const signature = await signTypedData(config, {
      account: address,
      ...checkoutTypedData(appChain.id, token.address, { from: address, to: checkoutAddress, value: amount, validAfter, validBefore, nonce }),
    });
    setStep(1);
    // 2. Hand it to the relayer (web/src/app/api/relay/route.ts).
    const res = await fetch("/api/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chainId: appChain.id,
        orderId,
        from: address,
        amount: amount.toString(),
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        signature,
      }),
    });
    const data = (await res.json()) as { hash?: Hash; error?: string };
    if (!res.ok || !data.hash) throw new Error(data.error ?? "The relayer didn't accept the payment.");
    setTxHash(data.hash);
    setStep(2);
    return data.hash;
  }

  async function payStandard() {
    if (!address || !checkoutAddress || !token.address || !orderId) return;
    await assertUnpaid(orderId);
    // 1. Approve exactly the order total, never an unlimited amount.
    const allowance = await readContract(config, { address: token.address, abi: erc20Abi, functionName: "allowance", args: [address, checkoutAddress], chainId: appChain.id });
    if (allowance < amount) {
      const approveHash = await writeContract(config, { address: token.address, abi: erc20Abi, functionName: "approve", args: [checkoutAddress, amount], chainId: appChain.id });
      await waitForTransactionReceipt(config, { hash: approveHash, chainId: appChain.id });
    }
    setStep(1);
    // 2. Pay.
    // Simulate first: a revert shows up here with its reason, before the wallet asks for gas.
    const { request } = await simulateContract(config, { account: address, address: checkoutAddress, abi: invoicePaymentsAbi, functionName: "pay", args: [orderId, amount], chainId: appChain.id });
    const hash = await writeContract(config, request);
    setTxHash(hash);
    setStep(2);
    return hash;
  }

  async function onPay() {
    if (phase === "done") {
      reset();
      return;
    }
    setError(null);
    setPhase("working");
    setStep(0);
    try {
      const hash = mode === "gasless" ? await payGasless() : await payStandard();
      if (!hash) throw new Error("Connect your wallet first.");
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: appChain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was charged.");
      setBlock(receipt.blockNumber);
      setStep(3);
      setPhase("done");
      balance.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  const cta = (() => {
    if (!isConnected) return "Connect a wallet to pay";
    if (!onChain) return "Switch network to pay";
    if (!checkoutAddress) return "Deploy InvoicePayments first";
    if (!issued && phase !== "done") return isMerchant ? "Issue the invoice first (above)" : "Waiting for the merchant to issue this invoice";
    if (phase === "done") return "Start a new invoice";
    if (phase === "error") return mode === "gasless" ? "Sign again" : "Try again";
    if (busy) return ["Check your wallet…", mode === "gasless" ? "Waiting for relayer…" : "Check your wallet…", "Confirming…"][step] ?? "Working…";
    return mode === "gasless" ? `Sign & pay ${demoOrder.total} ${token.symbol}` : `Approve & pay ${demoOrder.total} ${token.symbol}`;
  })();
  const ctaDisabled = !onChain || !checkoutAddress || busy || (phase !== "done" && !issued) || (!enoughBalance && phase !== "done");

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Invoice Payments · InvoicePayments.sol</p>
          <h1>Pay an invoice with tUSD8</h1>
          <p className="lede">The merchant issues the invoice on chain first — the amount due is fixed there, and the contract only accepts exactly that amount. Try both payment modes.</p>
        </div>
      </div>

      <div className="row">
        <section className="card stack" aria-label="Invoice" style={{ flex: "1 1 340px" }}>
          <div className="check-top" style={{ alignItems: "baseline" }}>
            <h2>Invoice</h2>
            <span className="mono" style={{ color: "var(--text-muted)" }}>{orderId ? orderLabel(orderId) : "…"}</span>
          </div>
          <div className="lines">
            {demoOrder.lines.map((l, i) => (
              <div key={l.label} className={`line ${i > 0 ? "muted" : ""}`}>
                <span>{l.label}</span>
                <span className="num">{l.amount}</span>
              </div>
            ))}
            <div className="rule" />
            <div className="line" style={{ alignItems: "baseline" }}>
              <span style={{ fontWeight: 600 }}>Total</span>
              <span className="total">
                {demoOrder.total} <small>{token.symbol}</small>
              </span>
            </div>
          </div>
          <dl className="kv" style={{ fontSize: 13 }}>
            <dt>InvoicePayments</dt>
            <dd>{checkoutAddress ? short(checkoutAddress) : "not deployed"}</dd>
            <dt>On-chain status</dt>
            <dd>{!checkoutAddress ? "—" : issued ? "Issued · amount due fixed on chain" : "Not issued yet"}</dd>
            <dt>Your balance</dt>
            <dd>{balance.data !== undefined ? `${(Number(balance.data) / 10 ** token.decimals).toFixed(2)} ${token.symbol}` : "—"}</dd>
          </dl>
        </section>

        <section className="card stack" aria-label="Payment" style={{ flex: "1.3 1 420px" }}>
          <div className="modes" role="radiogroup" aria-label="Payment mode">
            {(
              [
                { id: "gasless", title: "Gasless", tag: "EIP-3009", desc: gaslessAvailable ? "Sign once. A relayer submits it. You need no tQDAY." : "Off: set RELAYER_PRIVATE_KEY in web/.env.local to enable." },
                { id: "standard", title: "Standard", tag: "approve + pay", desc: "Two wallet transactions. You pay gas in tQDAY." },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                className="mode"
                aria-checked={mode === m.id}
                disabled={busy || (m.id === "gasless" && !gaslessAvailable)}
                onClick={() => reset(m.id)}
              >
                <span className="mode-top">
                  {m.title}
                  <span className="tag">{m.tag}</span>
                </span>
                <span className="mode-desc">{m.desc}</span>
              </button>
            ))}
          </div>

          <ol className="steps">
            {STEPS[mode].map((s, i) => {
              const done = step > i;
              const active = busy && step === i;
              return (
                <li key={s.title} className={`step ${done ? "done" : active ? "active" : ""}`}>
                  <div className="step-dot">{done ? <CheckIcon /> : i + 1}</div>
                  <div className="step-body">
                    <div className="step-top">
                      <span className="step-title">{s.title}</span>
                      <span className="step-state">{done ? "Done" : active ? "In progress…" : "Waiting"}</span>
                    </div>
                    <p className="step-who">{s.who}</p>
                  </div>
                </li>
              );
            })}
          </ol>

          {!enoughBalance && phase !== "done" && (
            <div className="notice warn" role="status">
              <strong>Not enough {token.symbol}</strong>
              <span>
                This invoice needs {demoOrder.total} {token.symbol}. See the <Link href="/">Setup</Link> page for how to get test tokens.
              </span>
            </div>
          )}

          {error && (
            <div className="notice bad" role="alert">
              <strong>Payment didn&apos;t go through</strong>
              <span>{error}</span>
            </div>
          )}

          {phase === "done" && orderId && txHash && (
            <div className="notice good" role="status">
              <div className="row-between">
                <strong>
                  Paid {demoOrder.total} {token.symbol}
                  {block !== null ? ` · confirmed in block ${block.toLocaleString("en-US")}` : ""}
                </strong>
                <span style={{ display: "flex", gap: 16 }}>
                  {hasExplorer && (
                    <a href={txUrl(txHash)} target="_blank" rel="noreferrer">
                      Explorer
                    </a>
                  )}
                  <Link href={`/receipts/${orderId}?tx=${txHash}&chain=${appChain.id}`}>View receipt</Link>
                </span>
              </div>
            </div>
          )}

          {onChain && checkoutAddress && !issued && phase !== "done" && (
            <div className="notice warn" role="status">
              <strong>Invoice not issued yet</strong>
              <span>
                {isMerchant
                  ? "You are the merchant. Issue this invoice on chain to fix the amount due — after that, anyone can pay it."
                  : "The merchant issues this invoice on chain first. Once it is issued, the amount due is fixed and you can pay it here."}
              </span>
              {isMerchant && (
                <button type="button" className="btn block" disabled={issuing} onClick={onIssue}>
                  {issuing ? "Issuing… check your wallet" : `Issue invoice · ${demoOrder.total} ${token.symbol} due`}
                </button>
              )}
            </div>
          )}

          <button type="button" className="btn big block" disabled={ctaDisabled} onClick={onPay}>
            {cta}
          </button>
          <p className="fine">
            {mode === "gasless"
              ? "The signature is valid for 10 minutes, for this exact amount, and only for this invoice."
              : "The approval is for the exact invoice total, never unlimited."}
          </p>
        </section>
      </div>
    </main>
  );
}

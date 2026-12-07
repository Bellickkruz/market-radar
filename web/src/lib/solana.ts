// Solana wallets through the Wallet Standard (Phantom, Solflare, Backpack and others).
// The wallet signs and sends; Market Radar never sees a private key.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

export interface Connected { wallet: Wallet; account: WalletAccount; address: string }

const CHAIN = "solana:mainnet";
const CONNECT = "standard:connect";
const SIGN_SEND = "solana:signAndSendTransaction";
const SIGN = "solana:signTransaction";

/** Wallets in this browser that can sign and send Solana transactions. */
export function solanaWallets(): Wallet[] {
  return getWallets().get().filter((w) => SIGN_SEND in w.features && CONNECT in w.features && w.chains.some((c) => c.startsWith("solana:")));
}

/** Call back when a wallet extension finishes loading after the page. */
export function onWalletsChange(cb: () => void): () => void {
  const api = getWallets();
  const a = api.on("register", cb), b = api.on("unregister", cb);
  return () => { a(); b(); };
}

export async function connect(wallet: Wallet): Promise<Connected> {
  const feature = wallet.features[CONNECT] as { connect: () => Promise<{ accounts: readonly WalletAccount[] }> };
  const { accounts } = await feature.connect();
  const account = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
  if (!account) throw new Error("The wallet didn't share an account.");
  return { wallet, account, address: account.address };
}

const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58(bytes: Uint8Array): string {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}

/** Ask the wallet to sign and send a base64 transaction built by Jupiter. Returns the signature. */
export async function signAndSend(c: Connected, transactionB64: string): Promise<string> {
  const feature = c.wallet.features[SIGN_SEND] as {
    signAndSendTransaction: (...inputs: { account: WalletAccount; transaction: Uint8Array; chain: string; options?: object }[]) => Promise<{ signature: Uint8Array }[]>;
  };
  const [out] = await feature.signAndSendTransaction({ account: c.account, transaction: b64ToBytes(transactionB64), chain: CHAIN, options: { skipPreflight: false } });
  if (!out) throw new Error("The wallet didn't return a signature.");
  return bs58(out.signature);
}

const bytesToB64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

/** Can this wallet sign without sending (so Jupiter's /execute can submit it)? */
export const canSignOnly = (c: Connected) => SIGN in c.wallet.features;

/** Ask the wallet to sign (not send) a base64 transaction. Returns the signed transaction, base64. */
export async function signOnly(c: Connected, transactionB64: string): Promise<string> {
  const feature = c.wallet.features[SIGN] as {
    signTransaction: (...inputs: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<{ signedTransaction: Uint8Array }[]>;
  };
  const [out] = await feature.signTransaction({ account: c.account, transaction: b64ToBytes(transactionB64), chain: CHAIN });
  if (!out) throw new Error("The wallet didn't return a signed transaction.");
  return bytesToB64(out.signedTransaction);
}

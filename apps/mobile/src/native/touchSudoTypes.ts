export interface TouchSudoKey {
  /** The 65-byte point in base64. Missing when the key is gone and has to be made again. */
  readonly publicKey?: string;
  /** SHA-256 of the point, in hex. */
  readonly fingerprint?: string;
  readonly fingersChanged: boolean;
  /** The machine that was confirmed for this key. */
  readonly machineId?: string;
  readonly machine?: string;
}

export type TouchSudoResult = { readonly signature: string } | { readonly refusal: string };

/** The functions without a result of their own answer null, or the refusal. */
export interface TouchSudo {
  readonly isAvailable: () => Promise<boolean>;
  readonly getKey: () => Promise<TouchSudoKey | null>;
  readonly makeKey: () => Promise<string | null>;
  readonly confirmMachine: (id: string, name: string) => Promise<string | null>;
  readonly forgetKey: () => Promise<string | null>;
  /** `request` is the card's base64, unchanged. */
  readonly approve: (request: string) => Promise<TouchSudoResult>;
}

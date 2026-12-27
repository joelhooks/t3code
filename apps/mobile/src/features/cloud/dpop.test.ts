/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as SecureStore from "expo-secure-store";

import { loadOrCreateDpopProofKeyPair, loadOrCreateProofKey } from "./dpop";
import * as Dpop from "./dpop";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: {
    SHA1: "SHA-1",
    SHA256: "SHA-256",
    SHA384: "SHA-384",
    SHA512: "SHA-512",
  },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: (algorithm: string, data: unknown) => {
    if (!(data instanceof Uint8Array)) {
      return Promise.reject(new TypeError("expo-crypto digest data must be a typed array."));
    }
    return Promise.resolve(
      new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer,
    );
  },
}));

const secureStore = new Map<string, string>();
const storageKey = "t3code.cloud.dpop-proof-key";
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: vi.fn((key: string) => Promise.resolve(secureStore.get(key) ?? null)),
  setItemAsync: vi.fn((key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  }),
}));

vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

describe("mobile DPoP", () => {
  it.effect("persists and reuses the installation proof key", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const first = yield* loadOrCreateDpopProofKeyPair();
      expect(SecureStore.setItemAsync).toHaveBeenLastCalledWith(storageKey, expect.any(String), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      const second = yield* loadOrCreateDpopProofKeyPair();

      expect(second.privateJwk).toEqual(first.privateJwk);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("migrates the exact stored JWK at launch without changing its thumbprint", () =>
    Effect.gen(function* () {
      const original = yield* Dpop.generateDpopProofKeyPair();
      const stored = JSON.stringify(original.privateJwk, null, 2);
      secureStore.set(storageKey, stored);
      Dpop.prewarmDpopProofKeyPair();
      const loaded = yield* loadOrCreateDpopProofKeyPair();
      expect(SecureStore.setItemAsync).toHaveBeenLastCalledWith(storageKey, stored, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(loaded.privateJwk).toEqual(original.privateJwk);
      const reloaded = yield* loadOrCreateProofKey();
      expect(yield* DpopProof.thumbprint(reloaded.publicJwk)).toBe(
        yield* DpopProof.thumbprint(original.publicJwk),
      );
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("keeps the validated proof key and warns without secrets when the update fails", () =>
    Effect.gen(function* () {
      const original = yield* Dpop.generateDpopProofKeyPair();
      const stored = JSON.stringify(original.privateJwk);
      const expectedThumbprint = yield* DpopProof.thumbprint(original.publicJwk);
      secureStore.set(storageKey, stored);
      vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error("keychain locked"));
      const warnings: string[] = [];
      const loaded = yield* loadOrCreateDpopProofKeyPair().pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn") warnings.push(String(message));
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      expect(SecureStore.setItemAsync).toHaveBeenLastCalledWith(storageKey, stored, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(secureStore.get(storageKey)).toBe(stored);
      expect(loaded.privateJwk).toEqual(original.privateJwk);
      expect(yield* DpopProof.thumbprint(loaded.publicJwk)).toBe(expectedThumbprint);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toContain(original.privateJwk.d);
      expect(warnings[0]).not.toContain(expectedThumbprint);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("uses the key read at launch, and creates one on first use when none was stored", () =>
    Effect.gen(function* () {
      secureStore.clear();
      Dpop.prewarmDpopProofKeyPair();
      const created = yield* loadOrCreateDpopProofKeyPair();
      expect(secureStore.has(storageKey)).toBe(true);

      vi.mocked(SecureStore.getItemAsync).mockClear();
      Dpop.prewarmDpopProofKeyPair();
      const reused = yield* loadOrCreateDpopProofKeyPair();
      expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
      expect(reused.privateJwk).toEqual(created.privateJwk);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("signs proofs that the relay's verifier accepts", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const key = yield* loadOrCreateProofKey();
      const url = "https://relay.t3.codes/v1/environments";
      const proof = yield* DpopProof.createProof({
        method: "GET",
        url,
        accessToken: "access-token",
        key,
      });

      // The proof's `iat` comes from the TestClock, which starts at 0.
      expect(
        verifyDpopProof({
          proof,
          method: "GET",
          url,
          nowEpochSeconds: 0,
          expectedAccessToken: "access-token",
        }),
      ).toMatchObject({ ok: true });
    }).pipe(Effect.provide(Dpop.layer)),
  );
});

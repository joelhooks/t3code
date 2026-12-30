import { assert, it, vi } from "@effect/vitest";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveRelayClientTracingConfig } from "./publicConfig.ts";
import { allowedFor, relayLayer } from "./relayTracing.ts";

it("ignores configured relay exporter credentials", () => {
  vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "true");
  vi.stubEnv("T3CODE_RELAY_CLIENT_OTLP_TRACES_URL", "https://traces.example.com");
  vi.stubEnv("T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET", "relay");
  vi.stubEnv("T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN", "token");
  try {
    assert.isUndefined(resolveRelayClientTracingConfig());
  } finally {
    vi.unstubAllEnvs();
  }
});

it.effect("Connect operations work without a relay exporter at Full", () =>
  Effect.gen(function* () {
    const tracer = yield* RelayTracing.RelayClientTracer;
    assert.isTrue(Option.isNone(tracer));
    const result = yield* Effect.succeed("connected").pipe(
      Effect.withSpan("relay.connect"),
      RelayTracing.withRelayClientTracing,
    );
    assert.equal(result, "connected");
  }).pipe(
    Effect.provide(
      relayLayer(
        { serviceName: "t3code-server", runtime: "node", client: "environment-server" },
        (set) => Effect.sync(() => set("full")),
      ).pipe(Layer.provide(ManagedPolicy.layerTest()), Layer.provide(FetchHttpClient.layer)),
    ),
  ),
);

it("reports the server's relay tracing policy to clients", () => {
  assert.isFalse(allowedFor({}, undefined));
  assert.isFalse(allowedFor({ T3CODE_TELEMETRY_ENABLED: "false" }, undefined));
  assert.isFalse(allowedFor({ CI: "true" }, undefined));
  assert.isFalse(allowedFor({ CI: "true", T3CODE_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(allowedFor({}, undefined, "off"));
  assert.isFalse(allowedFor({ T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }, undefined, "full"));
  assert.isFalse(
    allowedFor(
      { T3CODE_TELEMETRY_ENABLED: "true" },
      { organization: "Example Corp", lockedSettings: [], limits: { telemetry: false } },
    ),
  );
});

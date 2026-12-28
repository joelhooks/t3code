import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  groupedHex,
  ROOT_FORGET_COMMAND,
  rootRequestFailureMessage,
  rootSetupLines,
  rootSetupState,
  touchRefusalMessage,
} from "@t3tools/client-runtime/root-request";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RootCheckerIdentity } from "@t3tools/contracts/rootRequest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { touchSudo } from "../../native/touchSudo";
import type { TouchSudo, TouchSudoKey } from "../../native/touchSudoTypes";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  type EnvironmentPresentation,
  projectEnvironmentPresentation,
} from "../../state/environments";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { rootRequestAtoms } from "../../state/rootRequests";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

/** The key lives in the phone's Secure Enclave, so it is read anew after every change. */
const phoneAtom = Atom.make(
  Effect.promise(async () => {
    if (touchSudo === null) return { available: false, key: null };
    const [available, key] = await Promise.all([touchSudo.isAvailable(), touchSudo.getKey()]);
    return { available, key };
  }),
).pipe(Atom.withLabel("mobile:touch-sudo:phone"));

export function SettingsRootCommandsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Root commands`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            Approve single root commands of an agent with Touch ID. The machine runs only what you
            approved. Your password isn't stored or sent.
          </T>
        </Text>
        {touchSudo === null ? (
          <Note>
            <T>This app can't approve root commands.</T>
          </Note>
        ) : (
          <TouchSudoSettings touch={touchSudo} />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

// Keep queries for machines without a checker mounted so reconnecting checks them again.
const machinesAtom = Atom.make((get) => {
  const machines = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (!presentation.serverConfig?.environment.capabilities.rootRequests) continue;
    const query = serverEnvironment.rootCheckerSetup({ environmentId, input: {} });
    const result = get(query);
    machines.push({
      environment: projectEnvironmentPresentation(environmentId, presentation),
      query,
      absent: AsyncResult.getOrElse(result, () => null)?.identity === null,
    });
  }
  return machines;
}).pipe(Atom.withLabel("mobile:root-command-machines"));

function refreshMachines() {
  for (const { environment, query } of appAtomRegistry.get(machinesAtom)) {
    if (environment.connection.phase === "connected" && !appAtomRegistry.get(query).waiting) {
      appAtomRegistry.refresh(query);
    }
  }
}

function TouchSudoSettings({ touch }: { readonly touch: TouchSudo }) {
  const { data: phone, refresh } = useEnvironmentQuery(phoneAtom);
  const machines = useAtomValue(machinesAtom);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  useFocusEffect(refreshMachines);
  if (phone === null) return null;
  if (!phone.available && phone.key === null) {
    return (
      <Note>
        <T>
          Touch ID isn't available. Add a fingerprint in the iPhone's settings, then come back here.
        </T>
      </Note>
    );
  }
  if (machines.length === 0 && connected.length === 0) {
    return (
      <Note>
        <T>Connect to the machine first.</T>
      </Note>
    );
  }
  if (machines.every((machine) => machine.absent)) {
    return (
      <Note>
        <T>None of your machines has this set up yet.</T>
      </Note>
    );
  }
  return machines.map(({ environment, query }) => (
    <MachineSetup
      key={environment.environmentId}
      touch={touch}
      environment={environment}
      query={query}
      phoneKey={phone.key}
      onChanged={refresh}
    />
  ));
}

function MachineSetup(props: {
  readonly touch: TouchSudo;
  readonly environment: EnvironmentPresentation;
  readonly query: ReturnType<typeof serverEnvironment.rootCheckerSetup>;
  readonly phoneKey: TouchSudoKey | null;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { touch, phoneKey } = props;
  const { environmentId, label } = props.environment;
  const setup = useEnvironmentQuery(props.query);
  const connectionGone = useAtomValue(rootRequestAtoms.connectionGoneAtom(environmentId));
  const retryConnection = useRetryEnvironment();
  const identity = setup.data?.identity;
  const savePhoneKey = useAtomCommand(serverEnvironment.saveRootPhoneKey, {
    label: "save phone key",
    reportFailure: false,
  });
  const [commands, setCommands] = useState<ReturnType<typeof rootSetupLines>>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);

  // No checker on this machine: nothing to set up, so nothing to show.
  if (identity === null) return null;
  // A cached answer can still describe an existing key, but creating one needs a live machine.
  const offline =
    connectionGone || (phoneKey === null && props.environment.connection.phase !== "connected");
  const noReply = offline || setup.failure !== null;
  if (phoneKey === null && identity === undefined && !noReply) return null;

  const run = async (work: () => Promise<string | null | void>) => {
    setBusy(true);
    setError(null);
    setError((await work().catch(() => touchRefusalMessage("failed", m))) ?? null);
    props.onChanged();
    setBusy(false);
  };
  const handOver = async (environment: EnvironmentId, publicKey: string) => {
    const result = await savePhoneKey({ environmentId: environment, input: { publicKey } });
    if (result._tag !== "Success")
      return rootRequestFailureMessage(
        squashAtomCommandFailure(result),
        appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environment)),
        m,
      );
    const lines = rootSetupLines(result.value);
    setCommands(lines);
    if (lines === null)
      return gt`The machine sent a file path that doesn't belong in a command, so there is no line to show.`;
  };
  const start = () =>
    run(async () => {
      const refusal = await touch.makeKey();
      if (refusal !== null) return touchRefusalMessage(refusal, m);
      const key = await touch.getKey();
      return key?.publicKey === undefined
        ? touchRefusalMessage("failed", m)
        : handOver(environmentId, key.publicKey);
    });
  const remove = () =>
    Dialog.confirm({
      title: gt`Remove this iPhone's key?`,
      message: gt`Its approvals no longer count. To also remove it on the machine, run ${{ command: ROOT_FORGET_COMMAND }} there.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () =>
        void run(async () => {
          setCommands(null);
          const refusal = await touch.forgetKey();
          return refusal === null ? null : touchRefusalMessage(refusal, m);
        }),
    });
  const startAgain = () =>
    Dialog.confirm({
      title: gt`Set up this iPhone again?`,
      message: gt`Its key stops working at once. To finish, you need your password on the machine.`,
      confirmText: gt`Set up again`,
      destructive: true,
      onConfirm: () => void start(),
    });
  const confirm = (machine: RootCheckerIdentity) =>
    run(async () => {
      const refusal = await touch.confirmMachine(machine.machineId, machine.machine);
      if (refusal !== null) return touchRefusalMessage(refusal, m);
      setCommands(null);
    });

  const state = rootSetupState(phoneKey, setup, connectionGone);
  const checkAgain = () => {
    setError(null);
    if (offline) void retryConnection(environmentId);
    else setup.refresh();
  };
  const problem =
    error ??
    (noReply
      ? rootRequestFailureMessage(setup.failure, props.environment.connection.phase, m)
      : checked && state === "hand-over" && !setup.isPending
        ? gt`The machine doesn't have this iPhone's key yet.`
        : null);

  const retry = (
    <Button
      label={gt`Try again`}
      tone="primary"
      fullWidth
      loading={busy || (setup.isPending && !offline)}
      onPress={checkAgain}
    />
  );

  return (
    <SettingsSection title={label}>
      <View className="gap-4 p-4">
        {state === "no-key" && noReply ? (
          retry
        ) : state === "no-key" || state === "fingers-changed" || state === "key-gone" ? (
          <>
            <Text className="text-base text-foreground">
              {state === "no-key" ? (
                <T>This iPhone isn't set up yet.</T>
              ) : state === "fingers-changed" ? (
                <T>The fingerprints on this iPhone changed, so its key no longer works.</T>
              ) : (
                <T>This iPhone's key is gone.</T>
              )}
            </Text>
            <Button
              label={state === "no-key" ? gt`Set up` : gt`Set up again`}
              tone="primary"
              fullWidth
              loading={busy}
              onPress={() => void start()}
            />
          </>
        ) : state === "other-key" ? (
          <>
            <Text accessibilityRole="alert" className="text-base text-danger-foreground">
              <T>This machine has a different key, so this iPhone can't approve commands for it.</T>
            </Text>
            <Text className="text-base text-foreground">
              <T>
                If you didn't set up another phone yourself, remove that key on the machine first.
                Then set up this iPhone again.
              </T>
            </Text>
            <Command value={ROOT_FORGET_COMMAND} />
            <Button
              label={gt`Set up again`}
              tone="primary"
              fullWidth
              loading={busy}
              onPress={() => void start()}
            />
          </>
        ) : state === "no-answer" ? (
          <>
            <Text className="text-base text-foreground">
              <T>The app can't tell yet whether this machine takes this iPhone's key.</T>
            </Text>
            {retry}
            <Button
              label={gt`Remove`}
              tone="text"
              fullWidth
              disabled={busy}
              onPress={() => void remove()}
            />
          </>
        ) : state === "ready" ? (
          <>
            <Text className="text-base text-foreground">
              <T>This iPhone can approve commands for this machine.</T>
            </Text>
            <Hex label={gt`This iPhone's fingerprint`} value={phoneKey?.fingerprint ?? ""} />
            <Hex label={gt`The machine's id`} value={phoneKey?.machineId ?? ""} />
            <Button
              label={gt`Set up again`}
              tone="secondary"
              fullWidth
              loading={busy}
              onPress={() => void startAgain()}
            />
            <Button
              label={gt`Remove`}
              tone="text"
              fullWidth
              disabled={busy}
              onPress={() => void remove()}
            />
          </>
        ) : state === "confirm" && identity ? (
          <>
            <Text className="text-base text-foreground">
              <T>
                The machine saved this iPhone's key. Compare its id with the one in your terminal,
                all of it.
              </T>
            </Text>
            <Hex label={gt`The machine's id`} value={identity.machineId} />
            <Button
              label={gt`The ids are the same`}
              tone="primary"
              fullWidth
              loading={busy}
              onPress={() => void confirm(identity)}
            />
            <Button
              label={gt`They differ`}
              tone="text"
              fullWidth
              disabled={busy}
              onPress={() => void remove()}
            />
          </>
        ) : (
          <>
            {commands?.fromLaptop === null ? (
              <>
                <Text accessibilityRole="alert" className="text-base text-danger-foreground">
                  <T>
                    The machine sent a name that doesn't belong in a command, so there is no line
                    for your laptop.
                  </T>
                </Text>
                <Text className="text-base text-foreground">
                  <T>1. At the machine's own screen, run this line. It asks for your password.</T>
                </Text>
              </>
            ) : (
              <Text className="text-base text-foreground">
                <T>
                  1. Open a terminal on your laptop, not a shell on the machine, and run this line.
                  It asks for your password.
                </T>
              </Text>
            )}
            {commands === null ? (
              <Button
                label={gt`Show the command`}
                tone="secondary"
                fullWidth
                loading={busy}
                onPress={() => void run(() => handOver(environmentId, phoneKey?.publicKey ?? ""))}
              />
            ) : (
              <>
                {commands.fromLaptop === null ? null : (
                  <>
                    <Command value={commands.fromLaptop} />
                    <Text className="text-sm text-foreground-muted">
                      <T>Or at the machine's own screen:</T>
                    </Text>
                  </>
                )}
                <Command value={commands.atMachine} />
              </>
            )}
            <Text className="text-base text-foreground">
              <T>
                2. Compare the fingerprint it shows with this one, all of it. Type yes only if they
                are the same.
              </T>
            </Text>
            <Hex label={gt`This iPhone's fingerprint`} value={phoneKey?.fingerprint ?? ""} />
            <Text className="text-base text-foreground">
              <T>3. Leave the terminal open and continue here.</T>
            </Text>
            <Button
              label={gt`Continue`}
              tone="primary"
              fullWidth
              loading={busy || setup.isPending}
              onPress={() => {
                setChecked(true);
                checkAgain();
              }}
            />
          </>
        )}
        {problem === null ? null : (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="text-sm text-danger-foreground"
          >
            {problem}
          </Text>
        )}
      </View>
    </SettingsSection>
  );
}

function Note(props: { readonly children: React.ReactNode }) {
  return <Text className="px-2 text-base text-foreground">{props.children}</Text>;
}

/** Never cut: comparing only a part of it would prove nothing. */
function Hex(props: { readonly label: string; readonly value: string }) {
  return (
    <View className="gap-1">
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <Text className="font-mono text-base leading-7 text-foreground" selectable>
        {groupedHex(props.value)}
      </Text>
    </View>
  );
}

function Command(props: { readonly value: string }) {
  const gt = useGT();
  return (
    <View className="gap-2">
      <Text className="font-mono text-sm leading-5 text-foreground" selectable>
        {props.value}
      </Text>
      <Button label={gt`Copy`} size="compact" onPress={() => copyTextWithHaptic(props.value)} />
    </View>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { environmentCatalog } from "../../connection/catalog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { offlineHandoffTargetsAtom, threadHandoffEnvironment } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useHandoffProject } from "./useHandoffProject";

const TITLE = msg("Continue on another machine");
const OFFLINE_TITLE = msg("Move offline thread");

type HandoffTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/**
 * The linked machines a thread can move to (or online destinations when the source is offline).
 */
export function ThreadHandoffSheet({ route }: StaticScreenProps<HandoffTarget>) {
  const { environmentId, threadId } = route.params;
  const sourceConnected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  if (!sourceConnected) {
    return <OfflineThreadHandoffSheet environmentId={environmentId} threadId={threadId} />;
  }
  return <OnlineThreadHandoffSheet environmentId={environmentId} threadId={threadId} />;
}

function OnlineThreadHandoffSheet({ environmentId, threadId }: HandoffTarget) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId>();
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(environmentId, threadId));
  const close = () => navigation.goBack();

  const choose = async (target: EnvironmentId, projectId?: ProjectId) => {
    void Haptics.selectionAsync();
    setStarting(target);
    setError(null);
    const result = await start({
      environmentId,
      input: { threadId, environmentId: target, ...(projectId === undefined ? {} : { projectId }) },
    });
    setStarting(null);
    if (result._tag === "Success") {
      // Dismissed meanwhile, a plain goBack would pop the screen underneath instead.
      if (navigation.isFocused()) close();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Could not move the thread.`);
  };

  const options = targets.data?.options ?? [];
  const chosen = options.find((option) => option.environmentId === picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId, threadId },
    picked,
    needsProject,
    starting !== null || outboxWaiting,
    chosen?.projectChoices,
  );
  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="pb-2 text-sm leading-normal text-foreground-secondary">
        <T>
          The thread moves with its conversation and its code, including commits you have not pushed
          and uncommitted changes. This copy becomes read-only.
        </T>
      </Text>
      {outboxWaiting ? (
        <Text accessibilityRole="alert" className="pt-2 text-sm text-danger-foreground">
          <T>A message is still waiting to send from this device. Send or discard it first.</T>
        </Text>
      ) : null}
      {targets.data === null ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          {targets.error ?? gt`Asking linked machines…`}
        </Text>
      ) : options.length === 0 ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          <T>This machine has no linked machines. Link one in Settings on desktop or web.</T>
        </Text>
      ) : (
        options.map((option) => {
          const disabled =
            (option.reason !== null && !option.projectSelectionRequired) ||
            starting !== null ||
            outboxWaiting;
          return (
            <Pressable
              key={option.environmentId}
              accessibilityRole="button"
              accessibilityState={{ disabled, busy: starting === option.environmentId }}
              disabled={disabled}
              onPress={() => {
                if (option.projectSelectionRequired) setPicked(option.environmentId);
                else void choose(option.environmentId);
              }}
              className="border-b border-border py-3.5 active:opacity-70 disabled:opacity-50"
            >
              <Text className="text-base font-t3-bold text-foreground">
                {starting === option.environmentId
                  ? gt`Moving to ${{ machine: option.label }}…`
                  : option.label}
              </Text>
              {option.reason === null ? null : (
                <Text className="text-xs text-foreground-muted">{option.reason}</Text>
              )}
            </Pressable>
          );
        })
      )}
      {project.picker}
      {needsProject && picked !== undefined && (project.clone || project.projectId) ? (
        <Button
          label={project.clone ? gt`Add project and move` : gt`Move`}
          tone="primary"
          disabled={starting !== null || outboxWaiting}
          onPress={() => {
            if (project.clone) project.clone();
            else void choose(picked, project.projectId);
          }}
        />
      ) : null}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="pt-3 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function OfflineInspectBody({
  sourceEnvironmentId,
  sourceThreadId,
  targetEnvironmentId,
  targetLabel,
  outboxWaiting,
}: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetLabel: string;
  readonly outboxWaiting: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const inspected = useEnvironmentQuery(
    threadHandoffEnvironment.offlineInspect({
      environmentId: targetEnvironmentId,
      input: { sourceEnvironmentId, sourceThreadId },
    }),
  );
  const startOffline = useAtomCommand(threadHandoffEnvironment.offlineStart, {
    reportFailure: false,
  });
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const data = inspected.data;
  const needsProject = data?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId: sourceEnvironmentId, threadId: sourceThreadId },
    targetEnvironmentId,
    needsProject,
    moving || outboxWaiting,
    data?.projectChoices,
  );
  const effectiveProjectId = project.projectId ?? data?.projectId ?? undefined;
  const canSubmit =
    data !== null &&
    !moving &&
    !outboxWaiting &&
    (data.scratch ||
      !needsProject ||
      effectiveProjectId !== undefined ||
      project.clone !== undefined);

  const runMove = async (projectId?: ProjectId) => {
    if (data === null) return;
    void Haptics.selectionAsync();
    setMoving(true);
    setError(null);
    const result = await startOffline({
      environmentId: targetEnvironmentId,
      input: {
        sourceEnvironmentId,
        sourceThreadId,
        ...(projectId === undefined ? {} : { projectId }),
        acceptReducedFidelity: true,
      },
    });
    setMoving(false);
    if (result._tag === "Success") {
      if (navigation.isFocused()) {
        navigation.dispatch(
          StackActions.replace("Thread", {
            environmentId: result.value.environmentId,
            threadId: result.value.threadId,
          }),
        );
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Could not move the offline thread.`);
  };

  if (data === null) {
    return (
      <Text className="pt-4 text-sm text-foreground-muted">
        {inspected.error ?? gt`Checking synced thread copy in Dockyard 7…`}
      </Text>
    );
  }

  return (
    <View className="mt-4 gap-3">
      {data.warnings.length > 0 ? (
        <View className="rounded-xl border border-warning-border bg-warning-surface p-3.5 gap-2">
          <Text className="text-sm font-t3-bold text-foreground">
            {data.fidelity === "partial"
              ? gt`Partial fidelity handoff: source machine is offline`
              : gt`Offline handoff details`}
          </Text>
          {data.warnings.map((warning) => (
            <Text key={warning.code} className="text-xs leading-normal text-foreground-secondary">
              • {warning.title}: {warning.detail}
            </Text>
          ))}
          <Text className="text-xs text-foreground-muted">
            <T>
              Synced copy has <Var>{data.messageCount}</Var> messages.
            </T>
          </Text>
          {data.alreadyMovedTo ? (
            <Button
              label={gt`Open existing copy on ${{ machine: data.alreadyMovedTo.label }}`}
              tone="secondary"
              onPress={() => {
                const moved = data.alreadyMovedTo!;
                navigation.dispatch(
                  StackActions.replace("Thread", {
                    environmentId: moved.environmentId,
                    threadId: moved.threadId,
                  }),
                );
              }}
            />
          ) : null}
        </View>
      ) : null}
      {data.reason ? <Text className="text-xs text-foreground-muted">{data.reason}</Text> : null}
      {project.picker}
      <Button
        label={
          moving
            ? gt`Moving to ${{ machine: targetLabel }}…`
            : project.clone
              ? gt`Add project and continue anyway`
              : data.fidelity === "partial"
                ? gt`Continue anyway to ${{ machine: targetLabel }}`
                : gt`Move to ${{ machine: targetLabel }}`
        }
        tone="primary"
        disabled={!canSubmit}
        onPress={() => {
          if (project.clone) project.clone();
          else void runMove(effectiveProjectId);
        }}
      />
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}

function OfflineThreadHandoffSheet({ environmentId, threadId }: HandoffTarget) {
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const sourceLabel = catalog.entries.get(environmentId)?.target.label ?? environmentId;
  const targetIds = useAtomValue(offlineHandoffTargetsAtom(environmentId));
  const [picked, setPicked] = useState<EnvironmentId>();
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(environmentId, threadId));
  const close = () => navigation.goBack();

  const targets = targetIds.map((id) => ({
    environmentId: id,
    label: catalog.entries.get(id)?.target.label ?? id,
  }));
  const chosen =
    targets.find((target) => target.environmentId === picked) ??
    (targets.length === 1 ? targets[0] : undefined);

  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="pb-2 text-sm leading-normal text-foreground-secondary">
        <T>
          <Var>{sourceLabel}</Var> is offline. You can still continue this thread on an online
          machine using the copy synced to Dockyard 7.
        </T>
      </Text>
      {outboxWaiting ? (
        <Text accessibilityRole="alert" className="pt-2 text-sm text-danger-foreground">
          <T>A message is still waiting to send from this device. Send or discard it first.</T>
        </Text>
      ) : null}
      {targets.length === 0 ? (
        <Text className="pt-4 text-sm text-foreground-muted">
          <T>
            No connected machine is ready to receive an offline handoff right now. Connect another
            machine running an updated version of T3 Code.
          </T>
        </Text>
      ) : (
        <>
          {targets.map((target) => {
            const selected = chosen?.environmentId === target.environmentId;
            return (
              <Pressable
                key={target.environmentId}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => setPicked(target.environmentId)}
                className="border-b border-border py-3.5 active:opacity-70"
              >
                <Text className="text-base font-t3-bold text-foreground">
                  {selected ? `✓ ${target.label}` : target.label}
                </Text>
              </Pressable>
            );
          })}
          {chosen ? (
            <OfflineInspectBody
              key={chosen.environmentId}
              sourceEnvironmentId={environmentId}
              sourceThreadId={threadId}
              targetEnvironmentId={chosen.environmentId}
              targetLabel={chosen.label}
              outboxWaiting={outboxWaiting}
            />
          ) : null}
        </>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(OFFLINE_TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(OFFLINE_TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

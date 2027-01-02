import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { offlineHandoffTargetsAtom, threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { useHandoffProject } from "./useHandoffProject.tsx";

/**
 * apps/mobile's ThreadHandoffSheet: lists the linked machines a thread can move to,
 * or online destinations with fidelity warnings when the source environment is offline.
 */
export function ThreadHandoffSheet() {
  const params = useRoute().params as DetailRoutes["ThreadHandoff"];
  const { environmentId, threadId } = params;
  const sourceConnected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  if (!sourceConnected) {
    return <OfflineThreadHandoffSheet environmentId={environmentId} threadId={threadId} />;
  }
  return <OnlineThreadHandoffSheet environmentId={environmentId} threadId={threadId} />;
}

function OnlineThreadHandoffSheet({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const targets = useAtomValue(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const targetsData = AsyncResult.getOrElse(targets, () => null);
  const targetsError =
    targets._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targets.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState<EnvironmentId>();
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId),
  );

  const choose = async (target: EnvironmentId, projectId?: ProjectId) => {
    impactHaptic();
    setStarting(target);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId,
        input: {
          threadId,
          environmentId: target,
          ...(projectId === undefined ? {} : { projectId }),
        },
      },
      { reportFailure: false },
    );
    setStarting(null);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : mNow(msg("Could not move the thread.")));
  };

  const options = targetsData?.options ?? [];
  const chosen = options.find((option) => option.environmentId === picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId, threadId },
    picked,
    needsProject,
    starting !== null || outboxWaiting,
    chosen?.projectChoices,
  );

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {m(
          msg(
            "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
          ),
        )}
      </Text>
      {outboxWaiting ? (
        <Text fontSize={14} color={theme.danger}>
          {m(msg("A message is still waiting to send from this device. Send or discard it first."))}
        </Text>
      ) : null}
      {targetsData === null ? (
        <Text fontSize={14} color={theme.muted}>
          {targetsError ?? m(msg("Asking linked machines…"))}
        </Text>
      ) : options.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("This machine has no linked machines. Link one in Settings on desktop or web."))}
        </Text>
      ) : (
        <GroupedSection>
          {options.map((option) => {
            const disabled =
              (option.reason !== null && !option.projectSelectionRequired) ||
              starting !== null ||
              outboxWaiting;
            const selected = picked === option.environmentId;
            return (
              <Pressable
                key={option.environmentId}
                onPress={() => {
                  if (disabled) return;
                  if (option.projectSelectionRequired) setPicked(option.environmentId);
                  else void choose(option.environmentId);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 54,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
                style={{ opacity: disabled ? 0.5 : 1 }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
                    {starting === option.environmentId
                      ? m(msg`Moving to ${{ machine: option.label }}…`)
                      : option.label}
                  </Text>
                  {option.reason === null ? null : (
                    <Text fontSize={12} color={theme.muted}>
                      {option.reason}
                    </Text>
                  )}
                </View>
                {selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
              </Pressable>
            );
          })}
        </GroupedSection>
      )}
      {project.picker}
      {needsProject && picked !== undefined && (project.clone || project.projectId) ? (
        <Button
          label={project.clone ? m(msg("Add project and move")) : m(msg("Move"))}
          tone="primary"
          fullWidth
          disabled={starting !== null || outboxWaiting}
          onPress={() => {
            if (project.clone) project.clone();
            else void choose(picked, project.projectId);
          }}
        />
      ) : null}
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      )}
    </ScrollPage>
  );
}

function OfflineInspectSection({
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
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const inspected = useAtomValue(
    threadHandoffEnvironment.offlineInspect({
      environmentId: targetEnvironmentId,
      input: { sourceEnvironmentId, sourceThreadId },
    }),
  );
  const data = AsyncResult.getOrElse(inspected, () => null);
  const inspectError =
    inspected._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(inspected.cause), m) ??
        m(msg("Could not inspect synced thread copy.")))
      : null;
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    impactHaptic();
    setMoving(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.offlineStart,
      {
        environmentId: targetEnvironmentId,
        input: {
          sourceEnvironmentId,
          sourceThreadId,
          ...(projectId === undefined ? {} : { projectId }),
          acceptReducedFidelity: true,
        },
      },
      { reportFailure: false },
    );
    setMoving(false);
    if (result._tag === "Success") {
      if (navigation.isFocused()) {
        navigation.replace("Thread", {
          environmentId: result.value.environmentId,
          threadId: result.value.threadId,
          title: data.title,
          subtitle: "",
        });
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error ? failure.message : mNow(msg("Could not move the offline thread.")),
    );
  };

  if (data === null) {
    return (
      <Text fontSize={14} color={theme.muted}>
        {inspectError ?? m(msg("Checking synced thread copy in Dockyard 7…"))}
      </Text>
    );
  }

  return (
    <View layout={{ gap: 12 }}>
      {data.warnings.length > 0 ? (
        <View
          layout={{ gap: 6, padding: 14, borderWidth: 1 }}
          style={{
            cornerRadius: 12,
            borderColor: theme.warning,
            background: theme.card,
          }}
        >
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {data.fidelity === "partial"
              ? m(msg("Partial fidelity handoff: source machine is offline"))
              : m(msg("Offline handoff details"))}
          </Text>
          {data.warnings.map((warning) => (
            <Text key={warning.code} fontSize={13} lineHeight={18} color={theme.secondary}>
              {`• ${warning.title}: ${warning.detail}`}
            </Text>
          ))}
          <Text fontSize={12} color={theme.muted}>
            {m(msg`Synced copy has ${{ count: data.messageCount }} messages.`)}
          </Text>
          {data.alreadyMovedTo ? (
            <Button
              label={m(msg`Open existing copy on ${{ machine: data.alreadyMovedTo.label }}`)}
              tone="secondary"
              fullWidth
              onPress={() => {
                const moved = data.alreadyMovedTo!;
                navigation.replace("Thread", {
                  environmentId: moved.environmentId,
                  threadId: moved.threadId,
                  title: data.title,
                  subtitle: "",
                });
              }}
            />
          ) : null}
        </View>
      ) : null}
      {data.reason ? (
        <Text fontSize={12} color={theme.muted}>
          {data.reason}
        </Text>
      ) : null}
      {project.picker}
      <Button
        label={
          moving
            ? m(msg`Moving to ${{ machine: targetLabel }}…`)
            : project.clone
              ? m(msg("Add project and continue anyway"))
              : data.fidelity === "partial"
                ? m(msg`Continue anyway to ${{ machine: targetLabel }}`)
                : m(msg`Move to ${{ machine: targetLabel }}`)
        }
        tone="primary"
        fullWidth
        disabled={!canSubmit}
        onPress={() => {
          if (project.clone) project.clone();
          else void runMove(effectiveProjectId);
        }}
      />
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      )}
    </View>
  );
}

function OfflineThreadHandoffSheet({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const sourceLabel = catalog.entries.get(environmentId)?.target.label ?? environmentId;
  const targetIds = useAtomValue(offlineHandoffTargetsAtom(environmentId));
  const [picked, setPicked] = useState<EnvironmentId>();
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId),
  );

  const targets = targetIds.map((id) => ({
    environmentId: id,
    label: catalog.entries.get(id)?.target.label ?? id,
  }));
  const chosen =
    targets.find((target) => target.environmentId === picked) ??
    (targets.length === 1 ? targets[0] : undefined);

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {m(
          msg`${{ machine: sourceLabel }} is offline. You can still continue this thread on an online machine using the copy synced to Dockyard 7.`,
        )}
      </Text>
      {outboxWaiting ? (
        <Text fontSize={14} color={theme.danger}>
          {m(msg("A message is still waiting to send from this device. Send or discard it first."))}
        </Text>
      ) : null}
      {targets.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(
            msg(
              "No connected machine is ready to receive an offline handoff right now. Connect another machine running an updated version of T3 Code.",
            ),
          )}
        </Text>
      ) : (
        <>
          <GroupedSection>
            {targets.map((target) => {
              const selected = chosen?.environmentId === target.environmentId;
              return (
                <Pressable
                  key={target.environmentId}
                  onPress={() => setPicked(target.environmentId)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    minHeight: 54,
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 12,
                    paddingBottom: 12,
                  }}
                >
                  <View layout={{ flex: 1 }}>
                    <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
                      {target.label}
                    </Text>
                  </View>
                  {selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
                </Pressable>
              );
            })}
          </GroupedSection>
          {chosen ? (
            <OfflineInspectSection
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
    </ScrollPage>
  );
}

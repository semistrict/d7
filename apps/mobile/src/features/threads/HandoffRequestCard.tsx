import {
  handoffRequestDisplay,
  type HandoffRequestItem,
  handoffRequestTarget,
} from "@t3tools/client-runtime/handoff-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useEnvironmentQuery } from "../../state/query";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useHandoffProject } from "./useHandoffProject";

const TITLE = msg("Move this thread");
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "handoff_request") return null;
  const display = handoffRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingHandoffRequest environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere" ? LOCK_SYMBOL : display.accepted ? "checkmark" : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {m(TITLE)} · {display.label}
      </Text>
    </View>
  );
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const gt = useGT();
  const { item } = props;
  const canMove = useCanMoveThreads(props.environmentId);
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: props.environmentId,
      input: { threadId: item.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState<"move" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const outboxWaiting = useQueuedThreadKeys().has(
    scopedThreadKey(props.environmentId, item.threadId),
  );
  const options = targets.data?.options ?? [];
  const wanted = picked ?? item.environmentId;
  const chosen = handoffRequestTarget(options, wanted);
  const suggestedProject =
    chosen?.environmentId === item.environmentId ? item.projectId : undefined;
  const needsProject = suggestedProject === undefined && chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId: props.environmentId, threadId: item.threadId },
    chosen?.environmentId,
    needsProject,
    busy !== null || !canMove,
    chosen?.projectChoices,
    item.id,
  );
  const move = (environmentId: EnvironmentId, projectId?: ProjectId) =>
    start({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        environmentId,
        turnItemId: item.id,
        ...(projectId === undefined ? {} : { projectId }),
      },
    });

  const answer = async (
    key: "move" | "decline",
    send: () => ReturnType<typeof start> | ReturnType<typeof cancel>,
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(key);
    setError(null);
    const result = await send().finally(() => {
      inFlight.current = false;
      setBusy(null);
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`The thread could not be moved.`);
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          <T>Move this thread to another machine?</T>
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {outboxWaiting
            ? gt`A message is still waiting to send from this device. Send or discard it first.`
            : targets.data === null
              ? (targets.error ?? gt`Asking linked machines…`)
              : options.length === 0
                ? gt`No other machines are signed into your Dockyard 7 account.`
                : gt`It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.`}
        </Text>
      </View>
      {error !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error}
        </Text>
      ) : !canMove ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </Text>
      ) : null}
      {options.length > 0 ? (
        <SettingsSection title={gt`Machine`}>
          {options.map((option, index) => (
            <ListChoiceRow
              key={option.environmentId}
              label={option.label}
              {...(option.reason === null ? {} : { description: option.reason })}
              selected={chosen?.environmentId === option.environmentId}
              separated={index > 0}
              disabled={
                busy !== null ||
                (option.reason !== null && !option.projectSelectionRequired) ||
                !canMove
              }
              onPress={() => setPicked(option.environmentId)}
            />
          ))}
        </SettingsSection>
      ) : null}
      {project.picker}
      {needsProject && project.picker === null && project.clone === undefined ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {chosen?.reason ?? gt`No project is available on this machine.`}
        </Text>
      ) : null}
      <Button
        label={project.clone ? gt`Add project and move` : gt`Move`}
        tone="primary"
        fullWidth
        loading={busy === "move"}
        disabled={
          busy !== null ||
          outboxWaiting ||
          !canMove ||
          chosen === undefined ||
          (needsProject && !project.projectId && !project.clone)
        }
        onPress={() => {
          if (project.clone) project.clone();
          else if (chosen !== undefined)
            void answer("move", () =>
              move(chosen.environmentId, project.projectId ?? suggestedProject),
            );
        }}
      />
      <Button
        label={gt`Not now`}
        tone="text"
        loading={busy === "decline"}
        disabled={busy !== null || !canMove}
        onPress={() =>
          void answer("decline", () =>
            cancel({
              environmentId: props.environmentId,
              input: { threadId: item.threadId, turnItemId: item.id },
            }),
          )
        }
      />
    </View>
  );
}

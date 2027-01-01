import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  handoffRequestDisplay,
  type HandoffRequestItem,
  handoffRequestTarget,
} from "@t3tools/client-runtime/handoff-request";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card, RequestError, RequestNote, RequestOutcome } from "./RequestCards.tsx";
import { useHandoffProject } from "./useHandoffProject.tsx";

const TITLE = msg("Move this thread");

function ChoiceRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.label}
        </Text>
        {props.description ? (
          <Text fontSize={12} color={theme.muted}>
            {props.description}
          </Text>
        ) : null}
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.primaryText} /> : null}
    </Pressable>
  );
}

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "handoff_request") return null;
  const display = handoffRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingHandoffRequest environmentId={props.environmentId} item={item} />;
  }
  const icon =
    display.kind === "pending-elsewhere" ? "lock" : display.accepted ? "checkmark" : "minus";
  return <RequestOutcome icon={icon} label={`${m(TITLE)} · ${display.label}`} />;
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const canMove = useCanMoveThreads(props.environmentId);
  const optionsAtom = threadHandoffEnvironment.options({
    environmentId: props.environmentId,
    input: { threadId: item.threadId },
  });
  const targetsResult = useAtomValue(optionsAtom);
  const targetsData = AsyncResult.getOrElse(targetsResult, () => null);
  const targetsError =
    targetsResult._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targetsResult.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState<"move" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some(
      (entry) => entry.environmentId === props.environmentId && entry.threadId === item.threadId,
    ),
  );
  const options = targetsData?.options ?? [];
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
    runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId: props.environmentId,
        input: {
          threadId: item.threadId,
          environmentId,
          turnItemId: item.id,
          ...(projectId === undefined ? {} : { projectId }),
        },
      },
      { reportFailure: false },
    );

  const answer = async (
    key: "move" | "decline",
    send: () => Promise<AtomCommandResult<unknown, unknown>>,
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
    setError(
      failure instanceof Error ? failure.message : mNow(msg("The thread could not be moved.")),
    );
  };

  return (
    <Card>
      <View layout={{ gap: 4 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {m(msg("Move this thread to another machine?"))}
        </Text>
        <RequestNote>
          {outboxWaiting
            ? m(
                msg(
                  "A message is still waiting to send from this device. Send or discard it first.",
                ),
              )
            : targetsData === null
              ? (targetsError ?? m(msg("Asking linked machines…")))
              : options.length === 0
                ? m(msg("No other machines are signed into your Dockyard 7 account."))
                : m(
                    msg(
                      "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
                    ),
                  )}
        </RequestNote>
      </View>
      {error !== null ? (
        <RequestError message={error} />
      ) : !canMove ? (
        <RequestNote>
          {m(msg("Only someone who can run agents on this machine can move it or decline."))}
        </RequestNote>
      ) : null}
      {options.length > 0 ? (
        <GroupedSection title={m(msg("Machine"))}>
          {options.map((option) => (
            <ChoiceRow
              key={option.environmentId}
              label={option.label}
              {...(option.reason === null ? {} : { description: option.reason })}
              selected={chosen?.environmentId === option.environmentId}
              disabled={
                busy !== null ||
                (option.reason !== null && !option.projectSelectionRequired) ||
                !canMove
              }
              onPress={() => setPicked(option.environmentId)}
            />
          ))}
        </GroupedSection>
      ) : null}
      {project.picker}
      {needsProject && project.picker === null && project.clone === undefined ? (
        <RequestNote>
          {chosen?.reason ?? m(msg("No project is available on this machine."))}
        </RequestNote>
      ) : null}
      <Button
        label={
          busy === "move"
            ? m(msg("Moving…"))
            : project.clone
              ? m(msg("Add project and move"))
              : m(msg("Move"))
        }
        tone="primary"
        fullWidth
        disabled={
          busy !== null ||
          outboxWaiting ||
          !canMove ||
          chosen === undefined ||
          (needsProject && !project.projectId && !project.clone)
        }
        onPress={() => {
          if (project.clone) project.clone();
          else if (chosen !== undefined) {
            void answer("move", () =>
              move(chosen.environmentId, project.projectId ?? suggestedProject),
            );
          }
        }}
      />
      <Button
        label={m(msg("Not now"))}
        tone="text"
        fullWidth
        disabled={busy !== null || !canMove}
        onPress={() =>
          void answer("decline", () =>
            runAtomCommand(
              appAtomRegistry,
              threadHandoffEnvironment.cancel,
              {
                environmentId: props.environmentId,
                input: { threadId: item.threadId, turnItemId: item.id },
              },
              { reportFailure: false },
            ),
          )
        }
      />
    </Card>
  );
}

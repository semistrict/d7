import {
  DesktopLiveVoiceOrbActionSchema,
  DesktopLiveVoiceOrbDragInputSchema,
  DesktopLiveVoiceOrbExpressionTrackSchema,
  DesktopLiveVoiceOrbMoveInputSchema,
  DesktopLiveVoiceOrbStateSchema,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopLiveVoiceOrb from "../../liveVoice/DesktopLiveVoiceOrb.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const isOrbAction = Schema.is(DesktopLiveVoiceOrbActionSchema);
const isOrbDragInput = Schema.is(DesktopLiveVoiceOrbDragInputSchema);

export const syncLiveVoiceOrbState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIVE_VOICE_ORB_SYNC_CHANNEL,
  payload: DesktopLiveVoiceOrbStateSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.liveVoiceOrb.syncState")(function* (state) {
    yield* (yield* DesktopLiveVoiceOrb.DesktopLiveVoiceOrb).syncState(state);
  }),
});

export const moveLiveVoiceOrb = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIVE_VOICE_ORB_MOVE_CHANNEL,
  payload: DesktopLiveVoiceOrbMoveInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.liveVoiceOrb.moveTo")(function* (input) {
    yield* (yield* DesktopLiveVoiceOrb.DesktopLiveVoiceOrb).moveTo(input);
  }),
});

export const expressLiveVoiceOrb = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIVE_VOICE_ORB_EXPRESS_CHANNEL,
  payload: DesktopLiveVoiceOrbExpressionTrackSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.liveVoiceOrb.express")(function* (track) {
    yield* (yield* DesktopLiveVoiceOrb.DesktopLiveVoiceOrb).express(track);
  }),
});

export const installLiveVoiceOrbOverlayListeners = Effect.fn(
  "desktop.ipc.liveVoiceOrb.installOverlayListeners",
)(function* () {
  const liveVoiceOrb = yield* DesktopLiveVoiceOrb.DesktopLiveVoiceOrb;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const onAction = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!liveVoiceOrb.isOrbSender(event.sender.id) || !isOrbAction(raw)) return;
    void runPromise(liveVoiceOrb.handleOrbAction(raw)).catch(() => undefined);
  };

  const onSendText = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!liveVoiceOrb.isOrbSender(event.sender.id) || typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    void runPromise(liveVoiceOrb.handleOrbSendText(trimmed)).catch(() => undefined);
  };

  const onDrag = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!liveVoiceOrb.isOrbSender(event.sender.id) || !isOrbDragInput(raw)) return;
    liveVoiceOrb.handleOrbDrag(raw);
  };

  const onInteractive = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!liveVoiceOrb.isOrbSender(event.sender.id) || typeof raw !== "boolean") return;
    liveVoiceOrb.handleOrbInteractive(raw);
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      Electron.ipcMain.on(IpcChannels.LIVE_VOICE_ORB_ACTION_CHANNEL, onAction);
      Electron.ipcMain.on(IpcChannels.LIVE_VOICE_ORB_SEND_TEXT_CHANNEL, onSendText);
      Electron.ipcMain.on(IpcChannels.LIVE_VOICE_ORB_DRAG_CHANNEL, onDrag);
      Electron.ipcMain.on(IpcChannels.LIVE_VOICE_ORB_INTERACTIVE_CHANNEL, onInteractive);
    }),
    () =>
      Effect.sync(() => {
        Electron.ipcMain.removeListener(IpcChannels.LIVE_VOICE_ORB_ACTION_CHANNEL, onAction);
        Electron.ipcMain.removeListener(IpcChannels.LIVE_VOICE_ORB_SEND_TEXT_CHANNEL, onSendText);
        Electron.ipcMain.removeListener(IpcChannels.LIVE_VOICE_ORB_DRAG_CHANNEL, onDrag);
        Electron.ipcMain.removeListener(
          IpcChannels.LIVE_VOICE_ORB_INTERACTIVE_CHANNEL,
          onInteractive,
        );
      }),
  );
});

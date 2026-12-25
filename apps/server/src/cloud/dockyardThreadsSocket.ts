import {
  type CloudCall,
  CloudCallResult,
  CloudCall as CloudCallSchema,
  type CloudFrame,
  CloudFrameJson,
  DOCKYARD_CALL_PATH,
  DOCKYARD_THREADS_PATH,
  DOCKYARD_THREADS_PING,
  DOCKYARD_THREADS_PONG,
  MachineFrameJson,
} from "@t3tools/contracts/dockyardProtocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Undici from "undici";

import { loadUndici } from "../outboundHttp.ts";
import { type DockyardCloud, DockyardUnreachableError } from "./DockyardThreads.ts";

const { WebSocket, fetch } = loadUndici();

const CALL_TIMEOUT_MS = 30_000;
const HEARTBEAT = "30 seconds";

const encodeFrame = Schema.encodeSync(MachineFrameJson);
/** A frame this build does not know is one that a newer Dockyard 7 can do without. */
const decodeFrame = Schema.decodeUnknownOption(CloudFrameJson);
const encodeCall = Schema.encodeSync(Schema.fromJsonString(CloudCallSchema));
const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(CloudCallResult));

const unreachable = (cause: unknown) => new DockyardUnreachableError({ cause });

export function dockyardCloud(input: {
  readonly origin: string;
  readonly key: string;
  readonly environmentId: EnvironmentId;
}): DockyardCloud {
  const headers = { Authorization: `Bearer ${input.key}` };
  const urlOf = (path: string) => {
    const url = new URL(path, input.origin);
    url.searchParams.set("id", input.environmentId);
    return url;
  };

  const open = Effect.callback<Undici.WebSocket, DockyardUnreachableError>((resume) => {
    const url = urlOf(DOCKYARD_THREADS_PATH);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, { headers });
    socket.onopen = () => resume(Effect.succeed(socket));
    socket.onerror = (event) => resume(Effect.fail(unreachable(event.error)));
    socket.onclose = () => resume(Effect.fail(unreachable("The connection was closed.")));
    return Effect.sync(() => socket.close());
  });

  return {
    call: Effect.fn("DockyardCloud.call")((call: CloudCall) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(urlOf(DOCKYARD_CALL_PATH), {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: encodeCall(call),
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
          });
          if (!response.ok) throw new Error(`Dockyard 7 answered ${response.status}`);
          return decodeResult(await response.text());
        },
        catch: unreachable,
      }),
    ),
    connect: Effect.gen(function* () {
      const frames = yield* Queue.unbounded<CloudFrame, Cause.Done>();
      let answered = true;
      const socket = yield* Effect.acquireRelease(open, (opened) =>
        Effect.sync(() => opened.close()),
      );
      socket.onmessage = ({ data }) => {
        if (data === DOCKYARD_THREADS_PONG) {
          answered = true;
          return;
        }
        const frame = decodeFrame(data);
        if (Option.isSome(frame)) Queue.offerUnsafe(frames, frame.value);
      };
      socket.onclose = () => Queue.endUnsafe(frames);
      socket.onerror = () => socket.close();
      const send = (text: string) =>
        Effect.sync(() => {
          if (socket.readyState === WebSocket.OPEN) socket.send(text);
        });
      yield* Effect.forkScoped(
        Effect.suspend(() => {
          if (!answered) return Effect.sync(() => socket.close());
          answered = false;
          return send(DOCKYARD_THREADS_PING);
        }).pipe(Effect.andThen(Effect.sleep(HEARTBEAT)), Effect.forever),
      );
      return {
        send: (frame) => Effect.suspend(() => send(encodeFrame(frame))),
        frames: Stream.fromQueue(frames),
      };
    }),
  };
}

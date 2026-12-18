import type { IncomingMessage, ServerResponse } from "node:http";
import type { PlatformEvent } from "@platform/shared";
import type { EventBus } from "../bus.ts";

export function startSse(res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
}

export function sseSend(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function reqOnClose(res: ServerResponse, callback: () => void): void {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    callback();
  };
  res.on("close", once);
  res.on("error", once);
}

export interface StreamEventsOptions {
  bus: EventBus;
  filter?: (event: PlatformEvent) => boolean;
  initial?: Array<{ event: string; data: unknown }>;
  heartbeatMs?: number;
}

/**
 * Server-Sent Events bridge over the in-process EventBus. Used for task live
 * updates and the global activity feed.
 */
export function streamEvents(req: IncomingMessage, res: ServerResponse, options: StreamEventsOptions): void {
  startSse(res);
  const { bus, filter } = options;
  for (const item of options.initial ?? []) {
    sseSend(res, item.event, item.data);
  }
  const unsubscribe = bus.subscribe((event) => {
    if (filter && !filter(event)) return;
    sseSend(res, event.type, event);
  });
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const timer = setInterval(() => {
    sseSend(res, "heartbeat", { type: "heartbeat", at: Date.now() });
  }, heartbeatMs);
  timer.unref?.();
  reqOnClose(res, () => {
    clearInterval(timer);
    unsubscribe();
  });
  req.on("close", () => {
    clearInterval(timer);
    unsubscribe();
  });
}

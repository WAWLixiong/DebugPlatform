import { EventEmitter } from "node:events";
import type { PlatformEvent } from "@platform/shared";

export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(200);
  }

  publish(event: PlatformEvent): void {
    this.emitter.emit("event", event);
  }

  subscribe(listener: (event: PlatformEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }
}

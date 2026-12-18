import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UserView } from "@platform/shared";
import { AuthService, type RequestActor } from "../auth.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import { AttachmentService } from "./attachment_service.ts";
import { ObjectStorage } from "../storage.ts";
import { PlatformStore } from "../store.ts";

let tmpDir = "";
let store: PlatformStore;
let storage: ObjectStorage;
let service: AttachmentService;
let config: PlatformConfig;
let actor: RequestActor;

function chunks(data: Buffer, size: number): Readable {
  const parts: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += size) parts.push(data.subarray(offset, offset + size));
  return Readable.from(parts);
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-attachments-"));
  config = { ...DEFAULT_CONFIG, maxAttachmentBytes: 64 * 1024 };
  store = new PlatformStore(path.join(tmpDir, "test.db"));
  storage = new ObjectStorage(path.join(tmpDir, "objects"));
  const auth = new AuthService(store, config);
  service = new AttachmentService({ store, config, storage, auth });
  const user: UserView = {
    id: "u-admin",
    tenantId: "t1",
    username: "admin",
    displayName: "Admin",
    role: "admin",
    enabled: true,
    createdAt: Date.now(),
  };
  actor = { user, ip: "127.0.0.1" };
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("AttachmentService streaming uploads", () => {
  it("streams chunks to content-addressed storage and records checksum", async () => {
    const data = Buffer.concat([Buffer.from("2026-12-18 INFO ok\n"), Buffer.alloc(32 * 1024, 0x61)]);
    const attachment = await service.uploadStream(actor, {
      filename: "big.log",
      contentType: "text/plain",
      stream: chunks(data, 4096),
      declaredSize: data.length,
    });
    const checksum = createHash("sha256").update(data).digest("hex");
    expect(attachment.size).toBe(data.length);
    expect(attachment.checksum).toBe(checksum);
    expect(attachment.scanStatus).toBe("clean");
    expect(attachment.filename).toBe("big.log");
    const record = store.getAttachment(attachment.id);
    expect(record?.objectKey).toBe(`attachments/${checksum.slice(0, 2)}/${checksum}`);
    expect(existsSync(storage.pathOf(record!.objectKey))).toBe(true);
    expect(readdirSync(storage.tmpDir)).toEqual([]);
    const download = service.download(actor, attachment.id);
    expect(download.size).toBe(data.length);
    expect(download.filePath).toBe(storage.pathOf(record!.objectKey));
  });

  it("rejects oversized streams with 413 and removes the temp file", async () => {
    const data = Buffer.alloc(64 * 1024 + 1, 0x61);
    await expect(
      service.uploadStream(actor, {
        filename: "too-big.log",
        contentType: "text/plain",
        stream: chunks(data, 4096),
      }),
    ).rejects.toMatchObject({ status: 413 });
    expect(readdirSync(storage.tmpDir)).toEqual([]);
    expect(store.listAttachmentsForExecution("missing")).toEqual([]);
  });

  it("rejects unsafe archives during streaming without leaving temp files", async () => {
    const name = Buffer.from("../../etc/passwd", "utf8");
    const header = Buffer.alloc(30 + name.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(name.length, 26);
    name.copy(header, 30);
    await expect(
      service.uploadStream(actor, {
        filename: "logs.zip",
        contentType: "application/zip",
        stream: chunks(header, 3),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(readdirSync(storage.tmpDir)).toEqual([]);
  });
});

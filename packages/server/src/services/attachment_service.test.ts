import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UserView } from "@platform/shared";
import { AuthService, type RequestActor } from "../auth.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import { AttachmentService } from "./attachment_service.ts";
import { ObjectStorage } from "../storage.ts";
import { PlatformStore } from "../store.ts";

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0014, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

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

  it("validates and stores clean zip archives for platform pre-extraction", async () => {
    const zip = makeZip([{ name: "logs/nested/app.log", data: Buffer.from("ERROR timeout\n") }]);
    const attachment = await service.uploadStream(actor, {
      filename: "logs.zip",
      contentType: "application/zip",
      stream: chunks(zip, 7),
      declaredSize: zip.length,
    });
    expect(attachment.scanStatus).toBe("clean");
    expect(attachment.scanDetail).toContain("zip archive validated");
    expect(attachment.scanDetail).toContain("1 files");
    expect(attachment.checksum).toBe(createHash("sha256").update(zip).digest("hex"));
  });

  it("rejects archives with symlinks or executable contents during upload", async () => {
    const symlink = makeZip([{ name: "logs/ok.log", data: Buffer.from("ok") }]);
    // Flip the central directory external attributes to a symlink mode.
    const centralIndex = symlink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    symlink.writeUInt16LE(0x0314, centralIndex + 4);
    symlink.writeUInt32LE((0o120777 << 16) >>> 0, centralIndex + 38);
    await expect(
      service.uploadStream(actor, {
        filename: "symlink.zip",
        contentType: "application/zip",
        stream: chunks(symlink, 5),
      }),
    ).rejects.toMatchObject({ status: 400 });

    const executable = makeZip([
      { name: "logs/tool.bin", data: Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(16)]) },
    ]);
    await expect(
      service.uploadStream(actor, {
        filename: "exec.zip",
        contentType: "application/zip",
        stream: chunks(executable, 5),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(readdirSync(storage.tmpDir)).toEqual([]);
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

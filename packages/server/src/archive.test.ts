import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  ZIP_MAX_ENTRIES,
  ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  extractZipArchive,
  isZipArchiveFile,
  validateZipArchive,
  ZipArchiveError,
} from "./archive.ts";

interface TestZipEntry {
  name: string;
  data?: Buffer;
  method?: number;
  flags?: number;
  externalAttributes?: number;
  versionMadeBy?: number;
  crcOverride?: number;
  compressedSizeOverride?: number;
  uncompressedSizeOverride?: number;
}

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

function makeZip(entries: TestZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = entry.data ?? Buffer.alloc(0);
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const flags = entry.flags ?? 0x0800;
    const crc = entry.crcOverride ?? crc32(data);
    const compressedSize = entry.compressedSizeOverride ?? compressed.length;
    const uncompressedSize = entry.uncompressedSizeOverride ?? data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? 0x0014, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalAttributes ?? 0, 38);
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

const tempDirs: string[] = [];
function writeTempZip(entries: TestZipEntry[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-zip-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "archive.zip");
  writeFileSync(filePath, makeZip(entries));
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("zip archive validation and extraction", () => {
  it("validates and extracts nested files with UTF-8 names, stored and deflated entries", async () => {
    const log = Buffer.from("ERROR connection refused\n");
    const readme = Buffer.from("说明文档\n", "utf8");
    const zipPath = writeTempZip([
      { name: "logs/app.log", data: log, method: 8 },
      { name: "说明/readme.txt", data: readme, method: 0 },
    ]);
    expect(isZipArchiveFile(zipPath)).toBe(true);
    const info = await validateZipArchive(zipPath, { verifyContents: true });
    expect(info.entryCount).toBe(2);
    expect(info.fileCount).toBe(2);
    expect(info.totalUncompressedBytes).toBe(log.length + readme.length);

    const outputDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-extract-"));
    tempDirs.push(outputDir);
    const extracted = await extractZipArchive(zipPath, outputDir);
    expect(extracted.fileCount).toBe(2);
    expect(extracted.files.map((file) => file.path).sort()).toEqual(["logs/app.log", "说明/readme.txt"]);
    const appLog = extracted.files.find((file) => file.path === "logs/app.log")!;
    expect(appLog.size).toBe(log.length);
    expect(appLog.sha256).toBe(createHash("sha256").update(log).digest("hex"));
    expect(readFileSync(path.join(outputDir, "logs", "app.log")).toString("utf8")).toBe(log.toString("utf8"));
    expect(readFileSync(path.join(outputDir, "说明", "readme.txt")).toString("utf8")).toBe(readme.toString("utf8"));
  });

  it("rejects path traversal, absolute paths, drive letters and Windows-invalid names", async () => {
    for (const name of [
      "../../etc/passwd",
      "logs/../../secret.txt",
      "/etc/shadow",
      "\\windows\\system32\\a.log",
      "C:/Windows/win.ini",
      "dir\\..\\..\\evil.log",
      "a:b.log",
      "CON.txt",
      "trailing./a.log",
      "logs//double.log",
    ]) {
      const zipPath = writeTempZip([{ name, data: Buffer.from("x") }]);
      await expect(validateZipArchive(zipPath)).rejects.toBeInstanceOf(ZipArchiveError);
    }
  });

  it("rejects symlinks, special files, encryption and unsupported compression methods", async () => {
    const symlinkZip = writeTempZip([
      {
        name: "link",
        data: Buffer.from("/etc/passwd"),
        versionMadeBy: 0x0314,
        externalAttributes: (0o120777 << 16) >>> 0,
      },
    ]);
    await expect(validateZipArchive(symlinkZip)).rejects.toThrow(/symbolic link/);

    const fifoZip = writeTempZip([
      {
        name: "pipe",
        data: Buffer.alloc(0),
        versionMadeBy: 0x0314,
        externalAttributes: (0o010644 << 16) >>> 0,
      },
    ]);
    await expect(validateZipArchive(fifoZip)).rejects.toThrow(/special file/);

    const encryptedZip = writeTempZip([{ name: "secret.log", data: Buffer.from("x"), flags: 0x0001 }]);
    await expect(validateZipArchive(encryptedZip)).rejects.toThrow(/encrypted/);

    const unsupportedZip = writeTempZip([{ name: "data.log", data: Buffer.from("x"), method: 12 }]);
    await expect(validateZipArchive(unsupportedZip)).rejects.toThrow(/compression method/);
  });

  it("rejects duplicates, case-insensitive conflicts, blocked extensions and executable content", async () => {
    const duplicateZip = writeTempZip([
      { name: "logs/a.log", data: Buffer.from("a") },
      { name: "LOGS/A.LOG", data: Buffer.from("b") },
    ]);
    await expect(validateZipArchive(duplicateZip)).rejects.toThrow(/duplicate/);

    const conflictZip = writeTempZip([
      { name: "dir", data: Buffer.from("file") },
      { name: "dir/file.log", data: Buffer.from("nested") },
    ]);
    await expect(validateZipArchive(conflictZip)).rejects.toThrow(/conflicting/);

    const blockedExtensionZip = writeTempZip([{ name: "scripts/run.sh", data: Buffer.from("echo hi") }]);
    await expect(validateZipArchive(blockedExtensionZip)).rejects.toThrow(/blocked file extension/);

    const elfZip = writeTempZip([
      { name: "payload.bin", data: Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(32)]) },
    ]);
    await expect(validateZipArchive(elfZip, { verifyContents: true })).rejects.toThrow(/security scan/);
  });

  it("rejects CRC mismatches and size mismatches during content verification and extraction", async () => {
    const badCrcZip = writeTempZip([{ name: "logs/a.log", data: Buffer.from("hello"), crcOverride: 12345 }]);
    await expect(validateZipArchive(badCrcZip, { verifyContents: true })).rejects.toThrow(/CRC mismatch/);
    const outputDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-extract-"));
    tempDirs.push(outputDir);
    await expect(extractZipArchive(badCrcZip, outputDir)).rejects.toThrow(/CRC mismatch/);

    const lyingSizeZip = writeTempZip([
      { name: "logs/a.log", data: Buffer.from("hello"), uncompressedSizeOverride: 10 },
    ]);
    await expect(validateZipArchive(lyingSizeZip, { verifyContents: true })).rejects.toThrow(/size mismatch|larger than declared/);
  });

  it("enforces entry count, total uncompressed size and compression ratio limits", async () => {
    const tooMany = Array.from({ length: ZIP_MAX_ENTRIES + 1 }, (_, index) => ({
      name: `f-${index}.log`,
      data: Buffer.from("x"),
    }));
    await expect(validateZipArchive(writeTempZip(tooMany))).rejects.toThrow(/too many entries/);

    const tooLarge = writeTempZip([
      {
        name: "huge.log",
        data: Buffer.from("x"),
        uncompressedSizeOverride: ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES + 1,
        compressedSizeOverride: 1,
      },
    ]);
    await expect(validateZipArchive(tooLarge)).rejects.toThrow(/too large|exceeds limit/);

    const ratioBomb = writeTempZip([
      {
        name: "bomb.log",
        data: Buffer.from("x"),
        uncompressedSizeOverride: 64 * 1024 * 1024,
        compressedSizeOverride: 10,
      },
    ]);
    await expect(validateZipArchive(ratioBomb)).rejects.toThrow(/compression ratio/);
  });
});

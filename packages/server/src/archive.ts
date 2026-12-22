import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { createInflateRaw } from "node:zlib";
import { isPathInside } from "./util.ts";
import { createStreamScanner } from "./scanner.ts";

export const ZIP_MAX_ENTRIES = 5000;
export const ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
export const ZIP_MAX_COMPRESSION_RATIO = 200;
const ZIP_MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const ZIP_MAX_PATH_LENGTH = 1024;
const ZIP_MAX_SEGMENT_BYTES = 255;
const ZIP_COMPRESSION_RATIO_THRESHOLD_BYTES = 32 * 1024 * 1024;
const DANGEROUS_EXTENSION = /\.(exe|dll|bat|cmd|ps1|sh|so|dylib)$/i;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const WINDOWS_INVALID_CHARS = /[<>:"|?*\x00-\x1f\x7f]/;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const UTF8_FLAG = 0x0800;

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32Update(crc: number, data: Buffer): number {
  let value = (crc ^ 0xffffffff) >>> 0;
  for (let index = 0; index < data.length; index += 1) {
    value = CRC_TABLE[(value ^ data[index]!) & 0xff]! ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export class ZipArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipArchiveError";
  }
}

export interface ZipEntry {
  /** Normalized POSIX-style relative path. */
  path: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  dataOffset: number;
}

export interface ZipArchiveInfo {
  entryCount: number;
  fileCount: number;
  totalUncompressedBytes: number;
  entries: ZipEntry[];
}

export interface ExtractedFile {
  path: string;
  size: number;
  sha256: string;
}

export interface ZipExtractionResult {
  entryCount: number;
  fileCount: number;
  totalSize: number;
  files: ExtractedFile[];
}

export interface ValidateZipOptions {
  /** Also decompress every file to verify CRC, size and security scan. */
  verifyContents?: boolean;
}

function readExact(fd: number, position: number, length: number): Buffer {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0) {
    throw new ZipArchiveError("zip archive offset is invalid");
  }
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, position + offset);
    if (read <= 0) throw new ZipArchiveError("zip archive is truncated");
    offset += read;
  }
  return buffer;
}

function decodeEntryName(bytes: Buffer, flags: number): string {
  if ((flags & UTF8_FLAG) !== 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ZipArchiveError("zip entry name is not valid UTF-8");
    }
  }
  // Windows tools often write GBK/CP936 names without setting the UTF-8 flag.
  for (const encoding of ["utf-8", "gbk"]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // try next encoding
    }
  }
  return bytes.toString("latin1");
}

function normalizeEntryName(
  rawName: string,
  versionMadeBy: number,
  externalAttributes: number,
): { path: string; isDirectory: boolean } {
  if (!rawName || rawName.includes("\0")) throw new ZipArchiveError("zip entry has an empty or invalid name");
  const name = rawName.replace(/\\/g, "/");
  const madeByUnix = versionMadeBy >>> 8 === 3 || versionMadeBy >>> 8 === 19;
  const mode = (externalAttributes >>> 16) & 0xffff;
  const fileType = mode & 0o170000;
  if (madeByUnix || fileType !== 0) {
    if (fileType === 0o120000) throw new ZipArchiveError(`zip archive contains a symbolic link: ${rawName}`);
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw new ZipArchiveError(`zip archive contains an unsupported special file: ${rawName}`);
    }
  }
  const isDirectory = name.endsWith("/") || fileType === 0o040000;
  const trimmed = name.replace(/\/+$/, "");
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new ZipArchiveError(`zip entry uses an absolute path: ${rawName}`);
  }
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "") throw new ZipArchiveError(`zip entry contains an empty path segment: ${rawName}`);
    if (segment === ".") continue;
    if (segment === "..") throw new ZipArchiveError(`zip entry path traversal: ${rawName}`);
    if (WINDOWS_INVALID_CHARS.test(segment)) {
      throw new ZipArchiveError(`zip entry contains unsupported characters: ${rawName}`);
    }
    if (/[ .]$/.test(segment)) {
      throw new ZipArchiveError(`zip entry segment ends with a space or dot: ${rawName}`);
    }
    if (WINDOWS_RESERVED_NAME.test(segment)) {
      throw new ZipArchiveError(`zip entry uses a reserved file name: ${rawName}`);
    }
    if (Buffer.byteLength(segment, "utf8") > ZIP_MAX_SEGMENT_BYTES) {
      throw new ZipArchiveError(`zip entry path segment is too long: ${rawName}`);
    }
    segments.push(segment);
  }
  const normalized = segments.join("/");
  if (normalized.length > ZIP_MAX_PATH_LENGTH) {
    throw new ZipArchiveError(`zip entry path is too long: ${rawName}`);
  }
  if (!normalized && !isDirectory) throw new ZipArchiveError(`zip entry has an invalid name: ${rawName}`);
  return { path: normalized, isDirectory };
}

function parseZipArchive(filePath: string): ZipArchiveInfo {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const fileSize = fstatSync(fd).size;
    if (fileSize < 22) throw new ZipArchiveError("zip archive is truncated");

    const tailLength = Math.min(fileSize, 65557);
    const tailStart = fileSize - tailLength;
    const tail = readExact(fd, tailStart, tailLength);
    let eocdIndex = -1;
    for (let index = tail.length - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) !== EOCD_SIGNATURE) continue;
      const commentLength = tail.readUInt16LE(index + 20);
      if (index + 22 + commentLength === tail.length) {
        eocdIndex = index;
        break;
      }
    }
    if (eocdIndex < 0) throw new ZipArchiveError("zip end of central directory not found");
    const eocdOffset = tailStart + eocdIndex;

    const diskNumber = tail.readUInt16LE(eocdIndex + 4);
    const centralDirectoryDisk = tail.readUInt16LE(eocdIndex + 6);
    const entriesOnDisk = tail.readUInt16LE(eocdIndex + 8);
    let totalEntries = tail.readUInt16LE(eocdIndex + 10);
    let centralDirectorySize = tail.readUInt32LE(eocdIndex + 12);
    let centralDirectoryOffset = tail.readUInt32LE(eocdIndex + 16);
    if (diskNumber !== 0 || centralDirectoryDisk !== 0) {
      throw new ZipArchiveError("multi-disk zip archives are not supported");
    }
    if (entriesOnDisk !== totalEntries && !(entriesOnDisk === 0xffff && totalEntries === 0xffff)) {
      throw new ZipArchiveError("multi-disk zip archives are not supported");
    }

    if (
      totalEntries === 0xffff ||
      centralDirectorySize === 0xffffffff ||
      centralDirectoryOffset === 0xffffffff
    ) {
      if (eocdOffset < 20) throw new ZipArchiveError("zip64 locator is missing");
      const locator = readExact(fd, eocdOffset - 20, 20);
      if (locator.readUInt32LE(0) !== ZIP64_LOCATOR_SIGNATURE) {
        throw new ZipArchiveError("zip64 locator is missing");
      }
      const zip64Disk = locator.readUInt32LE(4);
      const zip64OffsetValue = locator.readBigUInt64LE(8);
      const totalDisks = locator.readUInt32LE(16);
      if (zip64Disk !== 0 || totalDisks > 1) {
        throw new ZipArchiveError("multi-disk zip archives are not supported");
      }
      if (zip64OffsetValue > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new ZipArchiveError("zip64 archive offset is out of range");
      }
      const zip64Offset = Number(zip64OffsetValue);
      if (zip64Offset + 56 > fileSize) throw new ZipArchiveError("zip64 end of central directory is truncated");
      const zip64Record = readExact(fd, zip64Offset, 56);
      if (zip64Record.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
        throw new ZipArchiveError("zip64 end of central directory is invalid");
      }
      const zip64DiskNumber = zip64Record.readUInt32LE(16);
      const zip64CentralDirectoryDisk = zip64Record.readUInt32LE(20);
      const zip64EntriesOnDisk = zip64Record.readBigUInt64LE(24);
      const zip64TotalEntries = zip64Record.readBigUInt64LE(32);
      const zip64CentralDirectorySize = zip64Record.readBigUInt64LE(40);
      const zip64CentralDirectoryOffset = zip64Record.readBigUInt64LE(48);
      if (
        zip64DiskNumber !== 0 ||
        zip64CentralDirectoryDisk !== 0 ||
        zip64EntriesOnDisk !== zip64TotalEntries
      ) {
        throw new ZipArchiveError("multi-disk zip archives are not supported");
      }
      const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
      if (
        zip64TotalEntries > maxSafe ||
        zip64CentralDirectorySize > maxSafe ||
        zip64CentralDirectoryOffset > maxSafe
      ) {
        throw new ZipArchiveError("zip64 archive metadata is out of range");
      }
      totalEntries = Number(zip64TotalEntries);
      centralDirectorySize = Number(zip64CentralDirectorySize);
      centralDirectoryOffset = Number(zip64CentralDirectoryOffset);
    }

    if (totalEntries > ZIP_MAX_ENTRIES) {
      throw new ZipArchiveError(`zip archive has too many entries (max ${ZIP_MAX_ENTRIES})`);
    }
    if (centralDirectorySize > ZIP_MAX_CENTRAL_DIRECTORY_BYTES) {
      throw new ZipArchiveError("zip central directory is too large");
    }
    if (
      centralDirectoryOffset < 0 ||
      centralDirectorySize < 0 ||
      centralDirectoryOffset + centralDirectorySize > fileSize
    ) {
      throw new ZipArchiveError("zip central directory is out of bounds");
    }
    const centralDirectory = readExact(fd, centralDirectoryOffset, centralDirectorySize);

    const entries: ZipEntry[] = [];
    const filePaths = new Set<string>();
    const directoryPaths = new Set<string>();
    let totalUncompressedBytes = 0;
    let position = 0;
    let parsedEntries = 0;

    while (position < centralDirectory.length) {
      if (position + 46 > centralDirectory.length) {
        throw new ZipArchiveError("zip central directory entry is truncated");
      }
      if (centralDirectory.readUInt32LE(position) !== CENTRAL_HEADER_SIGNATURE) {
        throw new ZipArchiveError("zip central directory entry signature is invalid");
      }
      const versionMadeBy = centralDirectory.readUInt16LE(position + 4);
      const flags = centralDirectory.readUInt16LE(position + 8);
      const method = centralDirectory.readUInt16LE(position + 10);
      const expectedCrc32 = centralDirectory.readUInt32LE(position + 16);
      let compressedSize = centralDirectory.readUInt32LE(position + 20);
      let uncompressedSize = centralDirectory.readUInt32LE(position + 24);
      const nameLength = centralDirectory.readUInt16LE(position + 28);
      const extraLength = centralDirectory.readUInt16LE(position + 30);
      const commentLength = centralDirectory.readUInt16LE(position + 32);
      let diskStart = centralDirectory.readUInt16LE(position + 34);
      const externalAttributes = centralDirectory.readUInt32LE(position + 38);
      let localHeaderOffset = centralDirectory.readUInt32LE(position + 42);
      const recordLength = 46 + nameLength + extraLength + commentLength;
      if (position + recordLength > centralDirectory.length) {
        throw new ZipArchiveError("zip central directory entry is truncated");
      }
      const nameBytes = centralDirectory.subarray(position + 46, position + 46 + nameLength);
      const extra = centralDirectory.subarray(
        position + 46 + nameLength,
        position + 46 + nameLength + extraLength,
      );

      if (
        compressedSize === 0xffffffff ||
        uncompressedSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff ||
        diskStart === 0xffff
      ) {
        let foundZip64 = false;
        let extraPosition = 0;
        while (extraPosition + 4 <= extra.length) {
          const headerId = extra.readUInt16LE(extraPosition);
          const dataSize = extra.readUInt16LE(extraPosition + 2);
          const dataStart = extraPosition + 4;
          const dataEnd = dataStart + dataSize;
          if (dataEnd > extra.length) break;
          if (headerId === 0x0001) {
            let cursor = dataStart;
            const take64 = (): number => {
              if (cursor + 8 > dataEnd) throw new ZipArchiveError("zip64 extra field is truncated");
              const value = extra.readBigUInt64LE(cursor);
              cursor += 8;
              if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new ZipArchiveError("zip64 entry size is out of range");
              }
              return Number(value);
            };
            const take32 = (): number => {
              if (cursor + 4 > dataEnd) throw new ZipArchiveError("zip64 extra field is truncated");
              const value = extra.readUInt32LE(cursor);
              cursor += 4;
              return value;
            };
            if (uncompressedSize === 0xffffffff) uncompressedSize = take64();
            if (compressedSize === 0xffffffff) compressedSize = take64();
            if (localHeaderOffset === 0xffffffff) localHeaderOffset = take64();
            if (diskStart === 0xffff) diskStart = take32();
            foundZip64 = true;
            break;
          }
          extraPosition = dataEnd;
        }
        if (!foundZip64) throw new ZipArchiveError("zip64 extra field is missing");
      }

      if (diskStart !== 0) throw new ZipArchiveError("multi-disk zip archives are not supported");
      parsedEntries += 1;
      if (parsedEntries > ZIP_MAX_ENTRIES) {
        throw new ZipArchiveError(`zip archive has too many entries (max ${ZIP_MAX_ENTRIES})`);
      }
      if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
        throw new ZipArchiveError("encrypted zip entries are not supported");
      }
      if ((flags & 0x0020) !== 0) throw new ZipArchiveError("patched zip entries are not supported");
      if (method !== 0 && method !== 8) {
        throw new ZipArchiveError(`unsupported zip compression method: ${method}`);
      }

      const rawName = decodeEntryName(nameBytes, flags);
      const normalized = normalizeEntryName(rawName, versionMadeBy, externalAttributes);
      if (localHeaderOffset < 0 || localHeaderOffset + 30 > fileSize) {
        throw new ZipArchiveError(`zip local header is out of bounds: ${rawName}`);
      }
      const localHeader = readExact(fd, localHeaderOffset, 30);
      if (localHeader.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
        throw new ZipArchiveError(`zip local header signature is invalid: ${rawName}`);
      }
      const localMethod = localHeader.readUInt16LE(8);
      const localNameLength = localHeader.readUInt16LE(26);
      const localExtraLength = localHeader.readUInt16LE(28);
      if (localMethod !== method) {
        throw new ZipArchiveError(`zip local header compression method mismatch: ${rawName}`);
      }
      const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
      if (dataOffset < 0 || compressedSize < 0 || dataOffset + compressedSize > fileSize) {
        throw new ZipArchiveError(`zip entry data is out of bounds: ${rawName}`);
      }

      if (normalized.isDirectory) {
        if (normalized.path) directoryPaths.add(normalized.path.toLowerCase());
        position += recordLength;
        continue;
      }

      const lowerPath = normalized.path.toLowerCase();
      if (filePaths.has(lowerPath)) {
        throw new ZipArchiveError(`zip archive contains duplicate entry: ${normalized.path}`);
      }
      if (DANGEROUS_EXTENSION.test(normalized.path)) {
        throw new ZipArchiveError(`zip archive contains blocked file extension: ${normalized.path}`);
      }
      if (uncompressedSize > ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new ZipArchiveError(`zip entry is too large: ${normalized.path}`);
      }
      if (compressedSize === 0 && uncompressedSize > 0) {
        throw new ZipArchiveError(`zip entry has invalid compressed size: ${normalized.path}`);
      }
      if (method === 0 && compressedSize !== uncompressedSize) {
        throw new ZipArchiveError(`stored zip entry size mismatch: ${normalized.path}`);
      }
      if (
        compressedSize > 0 &&
        uncompressedSize > ZIP_COMPRESSION_RATIO_THRESHOLD_BYTES &&
        uncompressedSize / compressedSize > ZIP_MAX_COMPRESSION_RATIO
      ) {
        throw new ZipArchiveError(`zip entry compression ratio is too high: ${normalized.path}`);
      }
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new ZipArchiveError(
          `zip archive uncompressed size exceeds limit (max ${ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES} bytes)`,
        );
      }

      filePaths.add(lowerPath);
      const segments = lowerPath.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        directoryPaths.add(segments.slice(0, index).join("/"));
      }
      entries.push({
        path: normalized.path,
        method,
        flags,
        crc32: expectedCrc32,
        compressedSize,
        uncompressedSize,
        dataOffset,
      });
      position += recordLength;
    }

    if (parsedEntries !== totalEntries) {
      throw new ZipArchiveError(
        `zip entry count mismatch: central directory declares ${totalEntries}, parsed ${parsedEntries}`,
      );
    }
    for (const filePath of filePaths) {
      if (directoryPaths.has(filePath)) {
        throw new ZipArchiveError(`zip archive has conflicting file/directory entry: ${filePath}`);
      }
    }

    return {
      entryCount: parsedEntries,
      fileCount: entries.length,
      totalUncompressedBytes,
      entries,
    };
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

async function inspectZipEntry(
  filePath: string,
  entry: ZipEntry,
  destinationPath: string | null,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  const scanner = createStreamScanner(path.posix.basename(entry.path), "application/octet-stream");
  let outputBytes = 0;
  let crc = 0;

  if (entry.compressedSize === 0) {
    if (entry.uncompressedSize !== 0 || entry.crc32 !== 0) {
      throw new ZipArchiveError(`zip entry is invalid: ${entry.path}`);
    }
    const scan = scanner.finish();
    if (scan.status === "rejected") {
      throw new ZipArchiveError(
        `zip entry rejected by security scan (${entry.path}): ${scan.detail.join("; ")}`,
      );
    }
    if (destinationPath) {
      try {
        writeFileSync(destinationPath, Buffer.alloc(0), { flag: "wx" });
      } catch (error) {
        throw new ZipArchiveError(
          `failed to extract zip entry ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { size: 0, sha256: hash.digest("hex") };
  }

  const inspector = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        outputBytes += chunk.length;
        if (outputBytes > entry.uncompressedSize) {
          throw new ZipArchiveError(`zip entry is larger than declared: ${entry.path}`);
        }
        if (outputBytes > ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES) {
          throw new ZipArchiveError(`zip entry exceeds uncompressed size limit: ${entry.path}`);
        }
        crc = crc32Update(crc, chunk);
        hash.update(chunk);
        scanner.update(chunk);
        callback(null, chunk);
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
    flush(callback) {
      try {
        const scan = scanner.finish();
        if (scan.status === "rejected") {
          throw new ZipArchiveError(
            `zip entry rejected by security scan (${entry.path}): ${scan.detail.join("; ")}`,
          );
        }
        if (outputBytes !== entry.uncompressedSize) {
          throw new ZipArchiveError(
            `zip entry size mismatch (${entry.path}): expected ${entry.uncompressedSize}, got ${outputBytes}`,
          );
        }
        if (crc !== entry.crc32) {
          throw new ZipArchiveError(`zip entry CRC mismatch: ${entry.path}`);
        }
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });

  const source = createReadStream(filePath, {
    start: entry.dataOffset,
    end: entry.dataOffset + entry.compressedSize - 1,
  });
  const sink = destinationPath
    ? createWriteStream(destinationPath, { flags: "wx" })
    : new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
  try {
    if (entry.method === 0) {
      await pipeline(source, inspector, sink);
    } else {
      await pipeline(source, createInflateRaw(), inspector, sink);
    }
  } catch (error) {
    if (destinationPath) rmSync(destinationPath, { force: true });
    if (error instanceof ZipArchiveError) throw error;
    throw new ZipArchiveError(
      `failed to extract zip entry ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { size: outputBytes, sha256: hash.digest("hex") };
}

/**
 * True when the file is a ZIP archive by magic bytes, or the caller explicitly
 * labelled it as a .zip / zip MIME type (so malformed .zip uploads are still
 * rejected by validateZipArchive instead of silently passing as binary).
 */
export function isZipArchiveFile(filePath: string, filename?: string, contentType?: string): boolean {
  let magicZip = false;
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(4);
    const read = readSync(fd, header, 0, 4, 0);
    if (read === 4) {
      magicZip =
        header[0] === 0x50 &&
        header[1] === 0x4b &&
        ((header[2] === 0x03 && header[3] === 0x04) ||
          (header[2] === 0x05 && header[3] === 0x06) ||
          (header[2] === 0x07 && header[3] === 0x08));
    }
  } catch {
    return false;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  if (magicZip) return true;
  const mime = (contentType ?? "").toLowerCase();
  return mime.includes("zip") || /\.zip$/i.test(filename ?? "");
}

export async function validateZipArchive(
  filePath: string,
  options: ValidateZipOptions = {},
): Promise<ZipArchiveInfo> {
  const info = parseZipArchive(filePath);
  if (options.verifyContents) {
    for (const entry of info.entries) {
      await inspectZipEntry(filePath, entry, null);
    }
  }
  return info;
}

export async function extractZipArchive(filePath: string, destinationDir: string): Promise<ZipExtractionResult> {
  const info = parseZipArchive(filePath);
  mkdirSync(destinationDir, { recursive: true });
  const files: ExtractedFile[] = [];
  let totalSize = 0;
  for (const entry of info.entries) {
    const destinationPath = path.join(destinationDir, ...entry.path.split("/"));
    if (!isPathInside(destinationDir, destinationPath)) {
      throw new ZipArchiveError(`zip entry escapes extraction directory: ${entry.path}`);
    }
    mkdirSync(path.dirname(destinationPath), { recursive: true });
    const extracted = await inspectZipEntry(filePath, entry, destinationPath);
    if (extracted.size !== entry.uncompressedSize) {
      throw new ZipArchiveError(`zip entry size mismatch: ${entry.path}`);
    }
    totalSize += extracted.size;
    files.push({ path: entry.path, size: extracted.size, sha256: extracted.sha256 });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    entryCount: info.entryCount,
    fileCount: files.length,
    totalSize,
    files,
  };
}

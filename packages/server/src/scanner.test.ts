import { describe, expect, it } from "vitest";
import { createStreamScanner, scanAttachment } from "./scanner.ts";

function zipWithEntry(name: string): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  const header = Buffer.alloc(30 + nameBytes.length);
  header.writeUInt32LE(0x04034b50, 0); // local file header signature PK\x03\x04
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(header, 30);
  return header;
}

describe("scanAttachment", () => {
  it("accepts plain text logs as clean untrusted input", () => {
    const result = scanAttachment(Buffer.from("ERROR connection refused\n", "utf8"), "app.log", "text/plain");
    expect(result.status).toBe("clean");
  });

  it("rejects PE, ELF, Mach-O executables and shebang scripts", () => {
    expect(scanAttachment(Buffer.from([0x4d, 0x5a, 0x90, 0x00]), "tool.bin", "application/octet-stream").status).toBe("rejected");
    expect(scanAttachment(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]), "core", "application/octet-stream").status).toBe("rejected");
    expect(scanAttachment(Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0x00]), "mac", "application/octet-stream").status).toBe("rejected");
    expect(scanAttachment(Buffer.from("#!/bin/sh\nrm -rf /\n"), "run.txt", "text/plain").status).toBe("rejected");
  });

  it("rejects dangerous extensions and blocked MIME types", () => {
    expect(scanAttachment(Buffer.from("hello"), "payload.exe", "application/octet-stream").status).toBe("rejected");
    expect(scanAttachment(Buffer.from("hello"), "notes.txt", "application/x-sh").status).toBe("rejected");
    expect(scanAttachment(Buffer.from("hello"), "script.ps1", "text/plain").status).toBe("rejected");
  });

  it("rejects zip archives containing path traversal or absolute entry names", () => {
    const traversal = scanAttachment(zipWithEntry("../../etc/passwd"), "logs.zip", "application/zip");
    expect(traversal.status).toBe("rejected");
    expect(traversal.detail.join(" ")).toContain("path traversal");

    const absolute = scanAttachment(zipWithEntry("/etc/shadow"), "logs.zip", "application/zip");
    expect(absolute.status).toBe("rejected");

    const nested = scanAttachment(zipWithEntry("dir\\..\\..\\windows\\system32"), "logs.zip", "application/zip");
    expect(nested.status).toBe("rejected");
  });

  it("accepts a normal zip archive after scanning entries", () => {
    const clean = scanAttachment(zipWithEntry("logs/app.log"), "logs.zip", "application/zip");
    expect(clean.status).toBe("clean");
    expect(clean.detail.join(" ")).toContain("archive scanned");
  });

  it("accepts images as clean", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    expect(scanAttachment(png, "screenshot.png", "image/png").status).toBe("clean");
  });

  it("streams large inputs with constant state and detects headers split across chunks", () => {
    const payload = Buffer.concat([
      Buffer.alloc(300 * 1024, 0x41),
      zipWithEntry("logs/ok.log"),
      Buffer.alloc(128 * 1024, 0x42),
      zipWithEntry("../../etc/passwd"),
      Buffer.alloc(64 * 1024, 0x43),
    ]);
    const scanner = createStreamScanner("logs.zip", "application/zip");
    // Odd chunk size splits the 30-byte local header and entry names.
    for (let offset = 0; offset < payload.length; offset += 997) {
      scanner.update(payload.subarray(offset, offset + 997));
    }
    const result = scanner.finish();
    expect(result.status).toBe("rejected");
    expect(result.detail.join(" ")).toContain("../../etc/passwd");
  });

  it("streams clean archives and executable headers split byte-by-byte", () => {
    const zip = zipWithEntry("logs/app.log");
    const zipScanner = createStreamScanner("logs.zip", "application/octet-stream");
    for (const byte of zip) zipScanner.update(Buffer.from([byte]));
    const clean = zipScanner.finish();
    expect(clean.status).toBe("clean");
    expect(clean.detail.join(" ")).toContain("archive scanned");

    const exeScanner = createStreamScanner("tool.bin", "application/octet-stream");
    for (const byte of [0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]) exeScanner.update(Buffer.from([byte]));
    expect(exeScanner.finish().status).toBe("rejected");
  });
});

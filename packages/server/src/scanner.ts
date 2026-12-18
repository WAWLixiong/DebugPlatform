export interface ScanResult {
  status: "clean" | "suspicious" | "rejected";
  detail: string[];
}

export interface StreamScanner {
  /** Feed the next chunk of the uploaded file. Chunks may split headers or entry names. */
  update(chunk: Buffer): void;
  /** Finish scanning and return the verdict. Safe to call once. */
  finish(): ScanResult;
}

const BLOCKED_MIME = new Set([
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/x-executable",
  "application/x-sh",
  "application/x-bat",
  "application/x-powershell",
]);

const ZIP_LOCAL_SIG = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
// A local file header is 30 bytes + up to 1024 bytes of entry name. Keep this
// many tail bytes between chunks so headers split across chunks are detected.
const ZIP_MAX_HEADER = 30 + 1024;

function looksExecutable(data: Buffer): string | null {
  if (data.length >= 2 && data[0] === 0x4d && data[1] === 0x5a) return "PE executable (MZ header)";
  if (data.length >= 4 && data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) {
    return "ELF executable";
  }
  if (data.length >= 4) {
    const magic = data.subarray(0, 4).toString("hex");
    if (magic === "feedface" || magic === "feedfacf" || magic === "cefaedfe" || magic === "cffaedfe") {
      return "Mach-O executable";
    }
  }
  if (data.length >= 2 && data[0] === 0x23 && data[1] === 0x21) return "script with shebang";
  return null;
}

function isZipHeader(data: Buffer): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05);
}

function isUnsafeZipEntryName(name: string): boolean {
  return name.startsWith("/") || name.startsWith("\\") || /(^|[\\/])\.\.([\\/]|$)/.test(name);
}

class AttachmentStreamScanner implements StreamScanner {
  private readonly filename: string;
  private readonly mime: string;
  private readonly blockedMime: boolean;
  private readonly zipMime: boolean;
  private header = Buffer.alloc(0);
  private headerDecided = false;
  private pending: Buffer[] = [];
  private zipMode = false;
  private zipBuf = Buffer.alloc(0);
  private issues: string[] = [];
  private finished = false;
  private result: ScanResult | null = null;

  constructor(filename: string, contentType: string) {
    this.filename = filename;
    this.mime = contentType.toLowerCase().split(";")[0]!.trim();
    this.blockedMime = BLOCKED_MIME.has(this.mime);
    this.zipMime = this.mime.includes("zip");
  }

  update(chunk: Buffer): void {
    if (this.finished) throw new Error("stream scanner already finished");
    if (chunk.length === 0) return;
    if (!this.headerDecided) {
      const need = 4 - this.header.length;
      if (need > 0) this.header = Buffer.concat([this.header, chunk.subarray(0, need)]);
      this.pending.push(chunk);
      if (this.header.length < 4) return;
      this.decideZipMode();
      const buffered = this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending);
      this.pending = [];
      if (this.zipMode) this.feedZip(buffered);
      return;
    }
    if (this.zipMode) this.feedZip(chunk);
  }

  finish(): ScanResult {
    if (this.result) return this.result;
    this.finished = true;
    if (!this.headerDecided) {
      this.decideZipMode();
      if (this.zipMode && this.pending.length > 0) {
        const buffered = this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending);
        this.feedZip(buffered);
      }
      this.pending = [];
    }

    const detail: string[] = [];
    if (this.blockedMime) {
      this.result = { status: "rejected", detail: [`blocked content type: ${this.mime}`] };
      return this.result;
    }
    const exe = looksExecutable(this.header);
    if (exe) {
      this.result = { status: "rejected", detail: [`executable content detected: ${exe}`] };
      return this.result;
    }
    if (this.issues.length > 0) {
      this.result = { status: "rejected", detail: this.issues };
      return this.result;
    }
    if (this.zipMode) detail.push("archive scanned for path traversal");
    if (/\.(exe|dll|bat|cmd|ps1|sh|so|dylib)$/i.test(this.filename)) {
      this.result = { status: "rejected", detail: [`blocked file extension: ${this.filename}`] };
      return this.result;
    }
    if (this.mime.startsWith("image/")) {
      detail.push("image content accepted");
    } else if (this.mime.startsWith("text/") || this.mime === "application/json" || this.mime === "application/xml") {
      detail.push("text content treated as untrusted input");
    } else if (this.mime === "" || this.mime === "application/octet-stream") {
      detail.push("binary content accepted as untrusted input");
    } else {
      detail.push(`content type ${this.mime} accepted as untrusted input`);
    }
    this.result = { status: "clean", detail };
    return this.result;
  }

  private decideZipMode(): void {
    if (this.headerDecided) return;
    this.headerDecided = true;
    this.zipMode = isZipHeader(this.header) || this.zipMime;
  }

  /**
   * Scan the stream for ZIP local file headers (PK\x03\x04) and reject entries
   * with absolute or `..` paths. Only the tail needed to complete a split header
   * is retained, so memory use is constant regardless of archive size.
   */
  private feedZip(chunk: Buffer): void {
    if (this.issues.length >= 5) return;
    const buf = this.zipBuf.length > 0 ? Buffer.concat([this.zipBuf, chunk]) : chunk;
    let pos = 0;
    while (this.issues.length < 5) {
      const idx = buf.indexOf(ZIP_LOCAL_SIG, pos);
      if (idx === -1) {
        pos = Math.max(pos, buf.length - ZIP_MAX_HEADER);
        break;
      }
      if (idx + 30 > buf.length) {
        pos = idx;
        break;
      }
      const nameLen = buf.readUInt16LE(idx + 26);
      if (nameLen <= 0 || nameLen > 1024) {
        pos = idx + 1;
        continue;
      }
      if (idx + 30 + nameLen > buf.length) {
        pos = idx;
        break;
      }
      const name = buf.subarray(idx + 30, idx + 30 + nameLen).toString("utf8");
      if (isUnsafeZipEntryName(name)) {
        this.issues.push(`zip entry path traversal: ${name}`);
      }
      pos = idx + 1;
    }
    if (this.issues.length >= 5) {
      this.zipBuf = Buffer.alloc(0);
      return;
    }
    const keepFrom = Math.max(pos, buf.length - ZIP_MAX_HEADER);
    this.zipBuf = keepFrom >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(keepFrom));
  }
}

export function createStreamScanner(filename: string, contentType: string): StreamScanner {
  return new AttachmentStreamScanner(filename, contentType);
}

export function scanAttachment(data: Buffer, filename: string, contentType: string): ScanResult {
  const scanner = createStreamScanner(filename, contentType);
  scanner.update(data);
  return scanner.finish();
}

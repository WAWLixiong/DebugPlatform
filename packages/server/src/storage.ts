import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { isPathInside } from "./util.ts";

export interface StoredObject {
  key: string;
  size: number;
  checksum: string;
}

/**
 * Local object storage. Keys are content-addressed or namespaced paths and are
 * validated so they can never escape the storage root. The interface mirrors
 * S3/MinIO put/get/delete so it can be swapped for a remote object store later.
 */
export class ObjectStorage {
  readonly root: string;
  readonly tmpDir: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    mkdirSync(this.root, { recursive: true });
    this.tmpDir = path.join(this.root, ".tmp");
    mkdirSync(this.tmpDir, { recursive: true });
    this.cleanupTmp();
  }

  private resolveKey(key: string): string {
    if (!key || key.startsWith("/") || key.startsWith("\\") || key.includes("..")) {
      throw new Error("invalid object key");
    }
    if (!/^[a-zA-Z0-9._\-/]+$/.test(key)) {
      throw new Error("invalid object key characters");
    }
    const full = path.resolve(this.root, key);
    if (!isPathInside(this.root, full)) throw new Error("object key escapes storage root");
    return full;
  }

  /** Remove stale upload temp files left behind by a previous crash. */
  private cleanupTmp(maxAgeMs = 24 * 60 * 60 * 1000): void {
    try {
      const now = Date.now();
      for (const entry of readdirSync(this.tmpDir, { withFileTypes: true })) {
        const full = path.join(this.tmpDir, entry.name);
        try {
          if (now - statSync(full).mtimeMs > maxAgeMs) {
            rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // best effort
        }
      }
    } catch {
      // best effort
    }
  }

  createTempPath(prefix = "upload"): string {
    return path.join(this.tmpDir, `${prefix}-${randomUUID()}.part`);
  }

  removeTemp(tempPath: string): void {
    const full = path.resolve(tempPath);
    if (!isPathInside(this.tmpDir, full)) return;
    try {
      rmSync(full, { force: true });
    } catch {
      // best effort
    }
  }

  put(key: string, data: Buffer): StoredObject {
    const full = this.resolveKey(key);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, data);
    const checksum = createHash("sha256").update(data).digest("hex");
    return { key, size: data.length, checksum };
  }

  putContentAddressed(data: Buffer, prefix = "blobs"): StoredObject {
    const checksum = createHash("sha256").update(data).digest("hex");
    const key = `${prefix}/${checksum.slice(0, 2)}/${checksum}`;
    const full = this.resolveKey(key);
    if (!existsSync(full)) {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, data);
    }
    return { key, size: data.length, checksum };
  }

  /**
   * Move an already-written temp file (e.g. a streamed upload) into the
   * content-addressed store. If the object already exists the temp file is
   * discarded, so deduplicated uploads never overwrite shared data.
   */
  putFileContentAddressed(tempPath: string, checksum: string, prefix = "attachments"): StoredObject {
    if (!/^[0-9a-f]{64}$/.test(checksum)) throw new Error("invalid checksum for content-addressed object");
    const key = `${prefix}/${checksum.slice(0, 2)}/${checksum}`;
    const full = this.resolveKey(key);
    if (!existsSync(full)) {
      mkdirSync(path.dirname(full), { recursive: true });
      try {
        renameSync(tempPath, full);
      } catch {
        // Fall back to copy+remove when temp and storage are on different volumes.
        copyFileSync(tempPath, full);
        rmSync(tempPath, { force: true });
      }
    } else {
      rmSync(tempPath, { force: true });
    }
    return { key, size: statSync(full).size, checksum };
  }

  get(key: string): Buffer {
    return readFileSync(this.resolveKey(key));
  }

  getStream(key: string): Readable {
    return createReadStream(this.resolveKey(key));
  }

  getText(key: string): string {
    return this.get(key).toString("utf8");
  }

  exists(key: string): boolean {
    try {
      return existsSync(this.resolveKey(key));
    } catch {
      return false;
    }
  }

  delete(key: string): void {
    const full = this.resolveKey(key);
    if (existsSync(full)) rmSync(full, { force: true });
  }

  deletePrefix(prefix: string): number {
    const clean = prefix.replace(/^\/+|\/+$/g, "");
    if (!clean || clean.includes("..")) return 0;
    const full = path.resolve(this.root, clean);
    if (!isPathInside(this.root, full) || full === this.root) return 0;
    if (!existsSync(full)) return 0;
    let removed = 0;
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(target);
        else {
          rmSync(target, { force: true });
          removed += 1;
        }
      }
    };
    walk(full);
    rmSync(full, { recursive: true, force: true });
    return removed;
  }

  pathOf(key: string): string {
    return this.resolveKey(key);
  }
}

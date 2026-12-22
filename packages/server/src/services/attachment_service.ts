import { createHash } from "node:crypto";
import { createWriteStream, statSync } from "node:fs";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AttachmentView, UserView } from "@platform/shared";
import type { PlatformConfig } from "../config.ts";
import { canAccessTask, type RequestActor } from "../auth.ts";
import type { PlatformStore } from "../store.ts";
import type { ObjectStorage } from "../storage.ts";
import { createStreamScanner } from "../scanner.ts";
import { isZipArchiveFile, validateZipArchive } from "../archive.ts";
import { errorMessage, HttpError, sanitizeFilename, uuid } from "../util.ts";
import type { AuthService } from "../auth.ts";

export interface UploadStreamInput {
  filename: string;
  contentType: string;
  stream: Readable;
  declaredSize?: number;
}

export class AttachmentService {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly storage: ObjectStorage;
  private readonly auth: AuthService;

  constructor(deps: {
    store: PlatformStore;
    config: PlatformConfig;
    storage: ObjectStorage;
    auth: AuthService;
  }) {
    this.store = deps.store;
    this.config = deps.config;
    this.storage = deps.storage;
    this.auth = deps.auth;
  }

  /**
   * Stream a raw upload to a temp file while hashing and scanning incrementally.
   * Memory use stays bounded even for 1GB attachments; only the final file is
   * moved into content-addressed storage.
   */
  async uploadStream(actor: RequestActor, input: UploadStreamInput): Promise<AttachmentView> {
    const filename = sanitizeFilename(input.filename || "attachment.bin");
    const contentType =
      (input.contentType || "application/octet-stream").split(";")[0]!.trim().toLowerCase().slice(0, 120) ||
      "application/octet-stream";
    const maxBytes = this.config.maxAttachmentBytes;
    if (input.declaredSize !== undefined && input.declaredSize > maxBytes) {
      throw new HttpError(413, `附件超过大小限制（最大 ${maxBytes} 字节）`);
    }

    const tempPath = this.storage.createTempPath("upload");
    const hash = createHash("sha256");
    const scanner = createStreamScanner(filename, contentType);
    let size = 0;
    const inspector = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > maxBytes) {
          callback(new HttpError(413, `附件超过大小限制（最大 ${maxBytes} 字节）`));
          return;
        }
        hash.update(chunk);
        try {
          scanner.update(chunk);
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(input.stream, inspector, createWriteStream(tempPath, { flags: "wx" }));
    } catch (error) {
      this.storage.removeTemp(tempPath);
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, `上传附件失败：${errorMessage(error)}`);
    }

    try {
      if (size === 0) throw new HttpError(400, "附件内容为空");
      const scan = scanner.finish();
      if (scan.status === "rejected") {
        this.auth.audit(actor, "attachment.rejected", "attachment", null, {
          filename,
          contentType,
          size,
          detail: scan.detail,
        });
        throw new HttpError(400, `附件被安全扫描拒绝：${scan.detail.join("; ")}`);
      }
      const scanDetail = [...scan.detail];
      if (isZipArchiveFile(tempPath, filename, contentType)) {
        try {
          const info = await validateZipArchive(tempPath, { verifyContents: true });
          scanDetail.push(
            `zip archive validated (${info.entryCount} entries, ${info.fileCount} files, ${info.totalUncompressedBytes} bytes uncompressed)`,
          );
        } catch (error) {
          const reason = errorMessage(error);
          this.auth.audit(actor, "attachment.rejected", "attachment", null, {
            filename,
            contentType,
            size,
            detail: [reason],
          });
          throw new HttpError(400, `附件被安全扫描拒绝：${reason}`);
        }
      }
      const checksum = hash.digest("hex");
      const stored = this.storage.putFileContentAddressed(tempPath, checksum, "attachments");
      const id = uuid();
      const attachment = this.store.createAttachment({
        id,
        tenantId: actor.user.tenantId,
        taskId: null,
        objectKey: stored.key,
        filename,
        contentType,
        size: stored.size,
        checksum,
        scanStatus: scan.status,
        scanDetail: scanDetail.length > 0 ? scanDetail.join("; ") : null,
        createdAt: Date.now(),
      });
      this.auth.audit(actor, "attachment.upload", "attachment", id, {
        filename,
        contentType,
        size: stored.size,
        scanStatus: scan.status,
      });
      return attachment;
    } catch (error) {
      this.storage.removeTemp(tempPath);
      throw error;
    }
  }

  private assertAccessible(user: UserView, attachment: { tenantId: string; taskId: string | null } | null): void {
    if (!attachment) throw new HttpError(404, "附件不存在");
    if (attachment.tenantId !== user.tenantId) throw new HttpError(404, "附件不存在");
    if (attachment.taskId) {
      const task = this.store.getTask(attachment.taskId);
      if (!task || !canAccessTask(user, task)) throw new HttpError(403, "无权访问该附件");
    }
  }

  get(actor: RequestActor, id: string): AttachmentView {
    const record = this.store.getAttachment(id);
    this.assertAccessible(actor.user, record);
    if (!record) throw new HttpError(404, "附件不存在");
    return {
      id: record.id,
      taskId: record.taskId,
      filename: record.filename,
      contentType: record.contentType,
      size: record.size,
      checksum: record.checksum,
      scanStatus: record.scanStatus,
      scanDetail: record.scanDetail,
      createdAt: record.createdAt,
    };
  }

  download(actor: RequestActor, id: string): { attachment: AttachmentView; filePath: string; size: number } {
    const record = this.store.getAttachment(id);
    this.assertAccessible(actor.user, record);
    if (!record) throw new HttpError(404, "附件不存在");
    const filePath = this.storage.pathOf(record.objectKey);
    let size: number;
    try {
      size = statSync(filePath).size;
    } catch {
      throw new HttpError(404, "附件对象不存在或已过保留期");
    }
    return {
      attachment: {
        id: record.id,
        taskId: record.taskId,
        filename: record.filename,
        contentType: record.contentType,
        size: record.size,
        checksum: record.checksum,
        scanStatus: record.scanStatus,
        scanDetail: record.scanDetail,
        createdAt: record.createdAt,
      },
      filePath,
      size,
    };
  }

  remove(actor: RequestActor, id: string): void {
    const record = this.store.getAttachment(id);
    this.assertAccessible(actor.user, record);
    if (!record) throw new HttpError(404, "附件不存在");
    if (record.taskId) throw new HttpError(409, "已关联任务的附件不能删除");
    this.store.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
    this.auth.audit(actor, "attachment.delete", "attachment", id, { filename: record.filename });
  }
}

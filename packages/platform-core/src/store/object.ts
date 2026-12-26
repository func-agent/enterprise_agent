/**
 * 对象存储（对应 3.1 存储组件 MinIO —— 原始文档 / 审计归档，开启版本化）。
 * 开发用本地文件系统，生产用 MinIO / S3 兼容接口。
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync, rmdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export interface ObjectMeta {
  key: string;
  /** 对象最后修改时间；旧实现/测试替身可不提供（自动 GC 对缺失时间按 fail-closed 跳过）。 */
  lastModified?: Date;
}

export interface ObjectStore {
  readonly kind: string;
  init(): Promise<void>;
  put(key: string, data: Buffer | string, contentType?: string): Promise<{ key: string; etag: string }>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  /** 可选：带最后修改时间的列表，供孤儿自动 GC 的最小年龄门槛使用。 */
  listWithMeta?(prefix: string): Promise<ObjectMeta[]>;
  /** 删除对象；不存在时静默成功（幂等）。 */
  delete(key: string): Promise<void>;
  /** 归档保留期（天） */
  retentionDays: number;
}

/** 本地文件系统实现 —— POC / 单机开发 */
export class FsObjectStore implements ObjectStore {
  readonly kind = 'fs';

  constructor(private readonly root: string, readonly retentionDays = 90) {}

  async init(): Promise<void> {
    mkdirSync(this.root, { recursive: true });
  }

  private path(key: string): string {
    const full = resolve(this.root, key);
    // 防目录穿越
    if (!full.startsWith(resolve(this.root))) throw new Error(`非法对象 key: ${key}`);
    return full;
  }

  async put(key: string, data: Buffer | string): Promise<{ key: string; etag: string }> {
    const p = this.path(key);
    mkdirSync(join(p, '..'), { recursive: true });
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    writeFileSync(p, buf);
    const etag = createHash('md5').update(buf).digest('hex');
    return { key, etag };
  }

  async get(key: string): Promise<Buffer> {
    return readFileSync(this.path(key));
  }

  async exists(key: string): Promise<boolean> {
    return existsSync(this.path(key));
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listWithMeta(prefix)).map((item) => item.key);
  }

  async listWithMeta(prefix: string): Promise<ObjectMeta[]> {
    const base = resolve(this.root);
    const target = resolve(base, prefix);
    if (!target.startsWith(base) || !existsSync(target)) return [];
    const out: ObjectMeta[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          let lastModified: Date | undefined;
          try {
            lastModified = statSync(full).mtime;
          } catch {
            lastModified = undefined;
          }
          out.push({ key: relative(base, full), lastModified });
        }
      }
    };
    walk(target);
    return out;
  }

  async delete(key: string): Promise<void> {
    const p = this.path(key);
    if (!existsSync(p)) return;
    unlinkSync(p);
    // 顺带清掉空目录，避免归档目录越积越深（目录本身也要占用存储元数据）
    let dir = join(p, '..');
    const base = resolve(this.root);
    while (dir.startsWith(base) && dir !== base) {
      try {
        if (readdirSync(dir).length > 0) break;
        rmdirSync(dir);
      } catch {
        break;
      }
      dir = join(dir, '..');
    }
  }
}

/** MinIO / S3 兼容实现 —— 生产审计归档 */
export class MinioObjectStore implements ObjectStore {
  readonly kind = 'minio';
  // 动态导入，避免无 MinIO 环境下产生硬依赖
  private client: any = null;

  constructor(
    private readonly opts: {
      endPoint: string;
      port: number;
      accessKey: string;
      secretKey: string;
      bucket: string;
      useSSL?: boolean;
    },
    readonly retentionDays = 90,
  ) {}

  async init(): Promise<void> {
    const { Client } = await import('minio');
    this.client = new Client({
      endPoint: this.opts.endPoint,
      port: this.opts.port,
      accessKey: this.opts.accessKey,
      secretKey: this.opts.secretKey,
      useSSL: this.opts.useSSL ?? false,
    });
    const exists = await this.client.bucketExists(this.opts.bucket).catch(() => false);
    if (!exists) {
      await this.client.makeBucket(this.opts.bucket, 'us-east-1');
    }
    // 开启版本化（见 3.1 MinIO 组件说明）
    await this.client.setBucketVersioning(this.opts.bucket, { Status: 'Enabled' }).catch(() => undefined);
  }

  async put(key: string, data: Buffer | string): Promise<{ key: string; etag: string }> {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const res = await this.client.putObject(this.opts.bucket, key, buf, buf.length);
    return { key, etag: res.etag ?? '' };
  }

  async get(key: string): Promise<Buffer> {
    const stream = await this.client.getObject(this.opts.bucket, key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.statObject(this.opts.bucket, key);
      return true;
    } catch {
      return false;
    }
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listWithMeta(prefix)).map((item) => item.key);
  }

  async listWithMeta(prefix: string): Promise<ObjectMeta[]> {
    const out: ObjectMeta[] = [];
    const stream = this.client.listObjectsV2(this.opts.bucket, prefix, true);
    for await (const obj of stream) {
      const raw = obj.lastModified;
      const lastModified = raw instanceof Date && !Number.isNaN(raw.getTime())
        ? raw
        : raw ? new Date(raw) : undefined;
      out.push({
        key: obj.name,
        lastModified: lastModified && !Number.isNaN(lastModified.getTime()) ? lastModified : undefined,
      });
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    // MinIO 开启了版本化：普通删除只打删除标记，旧版本仍占空间。
    // 这里显式清掉所有版本，归档保留期才是真的到期。
    try {
      await this.client.removeObject(this.opts.bucket, key);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'NoSuchKey' || code === 'NoSuchObject') return;
      throw err;
    }
    try {
      const versions = this.client.listObjectsV2(this.opts.bucket, key, true, true);
      for await (const obj of versions) {
        if (obj.name !== key || !obj.versionId) continue;
        await this.client.removeObject(this.opts.bucket, key, obj.versionId).catch(() => undefined);
      }
    } catch {
      // 版本清理失败不阻断主流程：对象已删除，残留版本由生命周期策略兜底
    }
  }
}

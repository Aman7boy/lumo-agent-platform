import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

export interface StorageDriver {
  put(key: string, data: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  describe(): string;
}

export class LocalStorage implements StorageDriver {
  private root: string;

  constructor(root: string = config.uploadDir) {
    this.root = root;
  }

  private resolve(key: string): string {
    const target = path.resolve(this.root, key);
    if (!target.startsWith(path.resolve(this.root))) throw new Error('Invalid storage key');
    return target;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const target = this.resolve(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
  }

  async get(key: string): Promise<Buffer> {
    return fs.readFile(this.resolve(key));
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }

  describe(): string {
    return 'local-disk';
  }
}

/**
 * Minimal S3-compatible driver (AWS S3, Cloudflare R2, MinIO) with SigV4
 * request signing. Enabled when S3_BUCKET is configured.
 */
export class S3Storage implements StorageDriver {
  constructor(
    private bucket: string,
    private region: string,
    private endpoint: string,
    private accessKey: string,
    private secretKey: string,
    private forcePathStyle: boolean,
  ) {}

  private sign(method: string, key: string, payloadHash: string) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const url = new URL(this.endpoint);
    const encodedKey = key.split('/').map(encodeURIComponent).join('/');
    const canonicalUri = this.forcePathStyle
      ? `/${this.bucket}/${encodedKey}`
      : `/${encodedKey}`;
    const host = this.forcePathStyle ? url.host : `${this.bucket}.${url.host}`;
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');
    const hmac = (keyBuf: Buffer | string, data: string) => crypto.createHmac('sha256', keyBuf).update(data).digest();
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.secretKey}`, dateStamp), this.region), 's3'), 'aws4_request');
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    return {
      url: `${url.protocol}//${host}${canonicalUri}`,
      headers: {
        host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
    };
  }

  async put(key: string, data: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    const signed = this.sign('PUT', key, hash);
    const response = await fetch(signed.url, {
      method: 'PUT',
      headers: { ...signed.headers, 'content-type': contentType, 'content-length': String(data.length) },
      body: new Uint8Array(data),
    });
    if (!response.ok) throw new Error(`S3 upload failed (${response.status}): ${await response.text()}`);
  }

  async get(key: string): Promise<Buffer> {
    const signed = this.sign('GET', key, crypto.createHash('sha256').update('').digest('hex'));
    const response = await fetch(signed.url, { method: 'GET', headers: signed.headers });
    if (!response.ok) throw new Error(`S3 download failed (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const signed = this.sign('DELETE', key, crypto.createHash('sha256').update('').digest('hex'));
    await fetch(signed.url, { method: 'DELETE', headers: signed.headers });
  }

  describe(): string {
    return `s3:${this.bucket}`;
  }
}

let driver: StorageDriver | null = null;

/**
 * Per-organization storage. When the workspace has an active, tested storage
 * provider it is used; otherwise the server default (env S3 or local disk).
 */
export async function storageFor(orgId: string): Promise<StorageDriver> {
  if (orgId) {
    try {
      const { tryResolveRuntimeProvider } = await import('../services/configuration.js');
      const runtime = await tryResolveRuntimeProvider(orgId, 'storage');
      if (runtime) {
        const cfg = runtime.config;
        if (runtime.adapter === 'local_disk') {
          const root = path.resolve(config.dataDir);
          const target = path.resolve(root, String(cfg.localPath || 'uploads'));
          if (target.startsWith(root)) return new LocalStorage(target);
        }
        if (runtime.adapter === 's3' && cfg.bucket && runtime.secrets.secretAccessKey) {
          return new S3Storage(
            String(cfg.bucket),
            String(cfg.region || 'us-east-1'),
            String(cfg.endpoint || `https://s3.${cfg.region || 'us-east-1'}.amazonaws.com`).replace(/\/+$/, ''),
            String(cfg.accessKeyId || ''),
            runtime.secrets.secretAccessKey,
            cfg.forcePathStyle !== false,
          );
        }
      }
    } catch {
      /* fall back to the server default */
    }
  }
  return storage();
}

export function storage(): StorageDriver {
  if (driver) return driver;
  const bucket = process.env.S3_BUCKET;
  if (bucket && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY) {
    driver = new S3Storage(
      bucket,
      process.env.S3_REGION ?? 'us-east-1',
      process.env.S3_ENDPOINT ?? `https://s3.${process.env.S3_REGION ?? 'us-east-1'}.amazonaws.com`,
      process.env.S3_ACCESS_KEY_ID,
      process.env.S3_SECRET_ACCESS_KEY,
      (process.env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
    );
  } else {
    driver = new LocalStorage();
  }
  return driver;
}

export function storageKey(orgId: string, sourceId: string, filename: string): string {
  const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  return `orgs/${orgId}/knowledge/${sourceId}/${Date.now()}-${safe}`;
}

import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';
import { normalizeKubernetes } from '../adapters/kubernetes.js';
import type { AdapterContext, InfraEvent } from '../types.js';

const REQUEST_TIMEOUT_MS = 10_000;

export interface KubernetesPollerOptions {
  apiUrl: string;
  namespaces: string[];
  tokenFile?: string;
  caFile?: string;
  ctx: AdapterContext;
  pollIntervalMs?: number;
  onEvents: (events: InfraEvent[]) => void;
  onError: (err: unknown) => void;
}

export class KubernetesPoller {
  private readonly baseUrl: string;
  private readonly namespaces: string[];
  private readonly tokenFile?: string;
  private readonly ca?: Buffer;
  private readonly ctx: AdapterContext;
  private readonly pollIntervalMs: number;
  private readonly onEvents: (events: InfraEvent[]) => void;
  private readonly onError: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(options: KubernetesPollerOptions) {
    this.baseUrl = options.apiUrl.replace(/\/+$/, '');
    this.namespaces = options.namespaces.filter((ns) => ns.trim().length > 0);
    this.tokenFile = options.tokenFile;
    this.ca = options.caFile ? readFileSync(options.caFile) : undefined;
    this.ctx = options.ctx;
    this.pollIntervalMs = Math.max(5_000, options.pollIntervalMs ?? 20_000);
    this.onEvents = options.onEvents;
    this.onError = options.onError;
  }

  start(): void {
    if (this.timer || this.namespaces.length === 0) {
      return;
    }
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      const token = this.tokenFile ? readFileSync(this.tokenFile, 'utf8').trim() : '';
      const collected: InfraEvent[] = [];
      for (const ns of this.namespaces) {
        const encodedNs = encodeURIComponent(ns);
        // Only read-only GET on events, pods, and deployments. Never secrets or configmaps.
        const paths = [
          `/api/v1/namespaces/${encodedNs}/events`,
          `/api/v1/namespaces/${encodedNs}/pods`,
          `/apis/apps/v1/namespaces/${encodedNs}/deployments`,
        ];
        for (const path of paths) {
          try {
            const payload = await this.getJson(path, token);
            collected.push(
              ...normalizeKubernetes(payload, {
                ...this.ctx,
                namespace: ns,
              }),
            );
          } catch (err) {
            this.onError(err);
          }
        }
      }
      if (collected.length > 0) {
        this.onEvents(collected);
      }
    } catch (err) {
      this.onError(err);
    } finally {
      this.inFlight = false;
    }
  }

  private getJson(path: string, token: string): Promise<unknown> {
    const parsed = new URL(`${this.baseUrl}${path}`);
    const requester = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = requester(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers: {
            accept: 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          ...(this.ca && parsed.protocol === 'https:' ? { ca: this.ca } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new Error(`Kubernetes GET ${path} returned ${status}`));
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        req.destroy(new Error(`Kubernetes GET ${path} timed out`));
      });
      req.on('error', reject);
      req.end();
    });
  }
}

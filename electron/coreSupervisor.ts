import { app } from 'electron';
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import WebSocket from 'ws';

export interface CoreReadyPayload {
  port: number;
  version: number;
}

export interface LlmStreamCallbacks {
  onHeaders: (info: {
    status: number;
    contentType: string | null;
    turnState: string | null;
  }) => void;
  onChunk: (chunk: Uint8Array) => void;
  onDone: () => void;
  onError: (message: string) => void;
}

export class CoreSupervisor {
  private child: ChildProcessWithoutNullStreams | null = null;
  private port: number | null = null;
  private readonly token: string;
  private stopping = false;
  private ws: WebSocket | null = null;
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private readonly eventListeners = new Set<(event: string, payload: unknown) => void>();
  private readonly activeStreams = new Map<string, http.ClientRequest>();

  constructor() {
    this.token = crypto.randomBytes(32).toString('hex');
  }

  private resolveBinaryPath(): string {
    const exeName = process.platform === 'win32' ? 'ekaki-core.exe' : 'ekaki-core';
    const candidate = app.isPackaged
      ? path.join(process.resourcesPath, 'bin', exeName)
      : path.join(app.getAppPath(), 'dist-electron', 'bin', exeName);
    if (!fs.existsSync(candidate)) {
      throw new Error(
        `找不到 Ekaki Rust 核心程序：${candidate}。请先运行 npm run build:core 编译 ekaki-core。`,
      );
    }
    return candidate;
  }

  private resolveLegacyDirectories() {
    const identifier = 'dev.ekaki.studio';
    const appData = app.getPath('appData');
    const localAppData =
      process.platform === 'win32'
        ? process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local')
        : appData;
    return {
      dataDir: path.join(appData, identifier),
      configDir: path.join(appData, identifier),
      logDir: path.join(localAppData, identifier, 'logs'),
    };
  }

  async start(): Promise<void> {
    if (this.port !== null) return;
    this.stopping = false;
    const binPath = this.resolveBinaryPath();
    const dirs = this.resolveLegacyDirectories();
    fs.mkdirSync(dirs.dataDir, { recursive: true });
    fs.mkdirSync(dirs.logDir, { recursive: true });

    const child = spawn(
      binPath,
      ['--data-dir', dirs.dataDir, '--config-dir', dirs.configDir, '--log-dir', dirs.logDir],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    this.child = child;

    const ready = await new Promise<CoreReadyPayload>((resolve, reject) => {
      let settled = false;
      const rl = readline.createInterface({ input: child.stdout });
      const stderrLines: string[] = [];

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        rl.close();
        reject(new Error(`ekaki-core 启动超时。${stderrLines.join(' ')}`.trim()));
      }, 15_000);

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (text) stderrLines.push(text);
      });

      rl.on('line', (line) => {
        if (settled) return;
        try {
          const parsed = JSON.parse(line) as CoreReadyPayload;
          if (typeof parsed.port === 'number' && parsed.port > 0) {
            settled = true;
            clearTimeout(timer);
            rl.close();
            child.stdout.resume();
            resolve(parsed);
          }
        } catch {
          // Ignore any unexpected stdout noise before ready JSON.
        }
      });

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.close();
        reject(error);
      });

      child.once('exit', (code) => {
        this.port = null;
        this.child = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rl.close();
          reject(
            new Error(
              `ekaki-core 提前退出（code=${code ?? 'null'}）${stderrLines.length ? `：${stderrLines.join(' ')}` : ''}`,
            ),
          );
        }
      });

      // Pass token securely over stdin first line, keep stdin open for EOF watchdog.
      child.stdin.write(`${this.token}\n`);
    });

    this.port = ready.port;
    this.connectEvents();
  }

  onEvent(listener: (event: string, payload: unknown) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private connectEvents() {
    if (this.stopping || this.port === null) return;
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }

    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/events`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    this.ws = ws;

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as { event?: string; payload?: unknown };
        if (!msg.event) return;
        for (const listener of this.eventListeners) {
          listener(msg.event, msg.payload);
        }
      } catch {
        // Ignore malformed event frames.
      }
    });

    ws.on('close', () => {
      if (this.ws === ws) this.ws = null;
      if (!this.stopping && this.port !== null) {
        this.wsReconnectTimer = setTimeout(() => this.connectEvents(), 1000);
      }
    });

    ws.on('error', () => {
      // 'close' handler schedules reconnection if needed.
    });
  }

  private requirePort(): number {
    if (this.port === null) {
      throw new Error('Ekaki 核心服务尚未就绪，请稍候重试');
    }
    return this.port;
  }

  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    const port = this.requirePort();
    const res = await fetch(
      `http://127.0.0.1:${port}/rpc/${encodeURIComponent(command)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args ?? {}),
      },
    );

    const contentType = res.headers.get('content-type') ?? '';
    if (!res.ok) {
      const text = await res.text();
      let message = text;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) message = parsed.error;
      } catch {
        // Keep plain text error.
      }
      throw new Error(message || `核心命令 ${command} 调用失败 (${res.status})`);
    }

    if (contentType.includes('application/octet-stream')) {
      return (await res.arrayBuffer()) as T;
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  startLlmStream(
    streamId: string,
    requestBody: Record<string, unknown>,
    callbacks: LlmStreamCallbacks,
  ) {
    let port: number;
    try {
      port = this.requirePort();
    } catch (error) {
      callbacks.onError(error instanceof Error ? error.message : String(error));
      return;
    }

    const bodyText = JSON.stringify(requestBody);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/stream/llm',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyText),
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 500;
        if (statusCode < 200 || statusCode >= 300) {
          const errChunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => errChunks.push(chunk));
          res.on('end', () => {
            this.activeStreams.delete(streamId);
            const raw = Buffer.concat(errChunks).toString('utf8');
            let message = raw;
            try {
              const parsed = JSON.parse(raw) as { error?: string };
              if (parsed.error) message = parsed.error;
            } catch {
              // Keep raw text.
            }
            callbacks.onError(message || `LLM 流式转发失败 (${statusCode})`);
          });
          return;
        }

        const upstreamStatusHeader = res.headers['x-upstream-status'];
        const upstreamStatus = Number(
          Array.isArray(upstreamStatusHeader) ? upstreamStatusHeader[0] : upstreamStatusHeader,
        ) || 200;
        const ctHeader = res.headers['x-upstream-content-type'];
        const contentType = Array.isArray(ctHeader) ? ctHeader[0] ?? null : ctHeader ?? null;
        const tsHeader = res.headers['x-codex-turn-state'];
        const turnState = Array.isArray(tsHeader) ? tsHeader[0] ?? null : tsHeader ?? null;

        callbacks.onHeaders({ status: upstreamStatus, contentType, turnState });

        res.on('data', (chunk: Buffer) => {
          callbacks.onChunk(new Uint8Array(chunk));
        });
        res.on('end', () => {
          this.activeStreams.delete(streamId);
          callbacks.onDone();
        });
        res.on('error', (err) => {
          this.activeStreams.delete(streamId);
          callbacks.onError(err.message);
        });
      },
    );

    req.on('error', (err) => {
      if (this.activeStreams.get(streamId) !== req) return;
      this.activeStreams.delete(streamId);
      callbacks.onError(err.message);
    });

    this.activeStreams.set(streamId, req);
    req.write(bodyText);
    req.end();
  }

  abortLlmStream(streamId: string) {
    const req = this.activeStreams.get(streamId);
    if (!req) return;
    this.activeStreams.delete(streamId);
    req.destroy();
  }

  async proxyMedia(routeWithQuery: string): Promise<Response> {
    if (this.port === null) {
      return new Response('Core unavailable', { status: 503 });
    }
    try {
      const upstream = await fetch(`http://127.0.0.1:${this.port}${routeWithQuery}`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      const headers = new Headers();
      const ct = upstream.headers.get('content-type');
      const xcto = upstream.headers.get('x-content-type-options');
      if (ct) headers.set('content-type', ct);
      if (xcto) headers.set('x-content-type-options', xcto);
      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    } catch {
      return new Response('Media proxy failed', { status: 502 });
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const [id, req] of this.activeStreams) {
      this.activeStreams.delete(id);
      req.destroy();
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    const child = this.child;
    if (!child) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const forceKill = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore already exited child.
        }
        finish();
      }, 3000);

      child.once('exit', () => {
        clearTimeout(forceKill);
        finish();
      });

      try {
        child.stdin.end();
      } catch {
        clearTimeout(forceKill);
        finish();
      }
    });
    this.child = null;
    this.port = null;
  }
}

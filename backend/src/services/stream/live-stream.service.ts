import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../../config/app.config';
import { LocalCacheService } from '../local-cache.service';
import { EventBus, PlayerStateEvent, StreamStatusEvent } from '../../events/event-bus';
import { PlayableMusic } from '../../dto/dto';
import { CacheStatus } from '../../enums/enums';
import { StreamBroadcaster } from './stream-broadcaster';
import { spawn, ChildProcess } from 'child_process';
import { Writable } from 'stream';
import * as fs from 'fs';
import * as path from 'path';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * 直播音频流服务，对应原 LiveStreamService。
 * FFmpeg 转码 -> 分发给所有 HTTP 客户端（如 VRChat 场景）。
 */
@Injectable()
export class LiveStreamService implements OnModuleInit, OnModuleDestroy {
  // 开关状态（可以通过 AdminController 修改）
  private enabled = false;

  // 是否有客户端连接
  private hasListeners = false;

  // 播放器状态
  private currentMusic: PlayableMusic | null = null;
  private isPaused = true;
  private currentPosition = 0;

  // FFmpeg 进程
  private transcoderProcess: ChildProcess | null = null;

  // 广播器：负责将转码后的数据分发给所有 HTTP 客户端
  private readonly broadcaster = new StreamBroadcaster();

  // 统计唯一收听人数（按 IP 地址去重）
  private readonly ipConnectionCount = new Map<string, number>();
  private readonly streamToIp = new Map<Writable, string>();

  constructor(
    private readonly localCacheService: LocalCacheService,
    private readonly eventBus: EventBus,
  ) {}

  onModuleInit(): void {
    this.broadcaster.setOnClientRemoved((client) => this.handleClientRemoved(client));
    this.eventBus.on<PlayerStateEvent>('playerState', (event) => this.onPlayerState(event));
  }

  onModuleDestroy(): void {
    this.stopTranscoding();
  }

  private handleClientRemoved(client: Writable): void {
    const ip = this.streamToIp.get(client);
    if (ip != null) {
      this.streamToIp.delete(client);
      const count = (this.ipConnectionCount.get(ip) ?? 0) - 1;
      if (count > 0) {
        this.ipConnectionCount.set(ip, count);
      } else {
        this.ipConnectionCount.delete(ip);
      }

      const currentCount = this.getStreamListenerCount();
      if (currentCount === 0) {
        if (this.hasListeners) {
          this.hasListeners = false;
          this.eventBus.publish('streamStatus', new StreamStatusEvent(false, 0));
        }
        this.checkState();
      } else {
        this.eventBus.publish('streamStatus', new StreamStatusEvent(true, currentCount));
      }
    }
  }

  // --- Public Control Methods ---

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.checkState();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getStreamListenerCount(): number {
    return this.ipConnectionCount.size;
  }

  addListener(outputStream: Writable, remoteAddr: string | null): void {
    this.hasListeners = true;
    this.broadcaster.addClient(outputStream);

    if (remoteAddr != null) {
      this.streamToIp.set(outputStream, remoteAddr);
      this.ipConnectionCount.set(remoteAddr, (this.ipConnectionCount.get(remoteAddr) ?? 0) + 1);
    }

    this.eventBus.publish('streamStatus', new StreamStatusEvent(true, this.getStreamListenerCount()));

    this.checkState();
  }

  removeListener(outputStream: Writable, remoteAddr: string | null): void {
    this.broadcaster.removeClient(outputStream);
    // broadcaster.removeClient 会触发 handleClientRemoved（已处理 IP 计数与事件发布）
    // 这里作为兜底，确保连接没加入 broadcaster 时也能清理状态
    this.handleClientRemoved(outputStream);
  }

  // --- Event Handling ---

  private onPlayerState(event: PlayerStateEvent): void {
    if (!this.enabled) return;

    const state = event.state;
    this.isPaused = state.isPaused;

    if (state.nowPlaying != null) {
      this.currentMusic = state.nowPlaying.music;
      this.currentPosition = state.nowPlaying.currentPosition;
    } else {
      this.currentMusic = null;
      this.currentPosition = 0;
    }

    this.checkState();
  }

  // --- Core Logic ---

  private checkState(): void {
    const shouldRun = this.enabled && this.hasListeners && this.currentMusic != null && !this.isPaused;

    if (shouldRun) {
      this.startTranscodingIfNotRunning();
    } else {
      this.stopTranscoding();
      if (this.hasListeners) {
        this.broadcaster.sendSilence();
      }
    }
  }

  private startTranscodingIfNotRunning(): void {
    let inputSource: string | null = null;
    const httpHeaders = new Map<string, string>();

    // 1. 尝试使用本地缓存（优先）
    const entry = this.localCacheService.getCacheEntry(this.currentMusic!.id);
    if (entry != null && entry.status === CacheStatus.COMPLETED && entry.fileName != null) {
      const filePath = path.join(LocalCacheService.CACHE_DIR, entry.fileName);
      if (fs.existsSync(filePath)) {
        inputSource = path.resolve(filePath);
      }
    }

    // 2. 如果本地没有，使用网络 URL
    if (inputSource == null) {
      const url = this.currentMusic!.url;
      if (url == null || url === '' || url === 'PENDING_DOWNLOAD') {
        this.stopTranscoding();
        return;
      }
      inputSource = url;

      // 针对特定平台添加必要 Header
      if (this.currentMusic!.platform === 'bilibili') {
        httpHeaders.set('Referer', 'https://www.bilibili.com/');
        httpHeaders.set('User-Agent', UA);
      }
    }

    this.stopTranscoding(); // 先杀掉旧的

    const command: string[] = [appConfig.ffmpegPath];

    // 如果是网络流，添加 Headers
    if (inputSource.startsWith('http') && httpHeaders.size > 0) {
      const sb: string[] = [];
      httpHeaders.forEach((v, k) => sb.push(`${k}: ${v}\r\n`));
      command.push('-headers', sb.join(''));
    }

    const startSeconds = this.currentPosition / 1000.0;
    command.push('-ss', startSeconds.toFixed(2));
    command.push('-re');
    command.push('-i', inputSource);

    // 输出参数
    command.push('-vn');
    command.push('-acodec', 'libmp3lame');
    command.push('-ab', '128k');
    command.push('-ac', '2');
    command.push('-ar', '44100');
    command.push('-f', 'mp3');
    command.push('pipe:1');

    try {
      const proc = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] });
      this.transcoderProcess = proc;

      // 异步读取 stdout 并写入 broadcaster
      proc.stdout.on('data', (chunk: Buffer) => {
        this.broadcaster.broadcast(chunk);
      });
      proc.stdout.on('close', () => {
        // 转码结束/停止
      });
      proc.on('error', () => {
        // ffmpeg 启动失败
      });
    } catch (e) {
      // 启动 ffmpeg 失败
    }
  }

  private stopTranscoding(): void {
    if (this.transcoderProcess != null) {
      if (!this.transcoderProcess.killed) {
        this.transcoderProcess.kill();
      }
      this.transcoderProcess = null;
    }
  }
}

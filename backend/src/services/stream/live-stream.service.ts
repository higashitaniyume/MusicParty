import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../../config/app.config';
import { LocalCacheService } from '../local-cache.service';
import { EventBus, PlayerStateEvent, StreamStatusEvent } from '../../events/event-bus';
import { PlayableMusic } from '../../dto/dto';
import { CacheStatus } from '../../enums/enums';
import { StreamBroadcaster } from './stream-broadcaster';
import { StreamClient } from './stream-client';
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

interface TranscodeTarget {
  input: string;
  headers: Map<string, string>;
  /** 源标识：源变化时触发转码重启；必须含 music id（两首歌可能共用同一 URL） */
  key: string;
}

/**
 * 直播流（radio）核心服务，对应原 LiveStreamService（直播流重构版）。
 *
 * 架构：单 ffmpeg 进程共享编码 → StreamBroadcaster 非阻塞 fan-out → 每个收听者独立缓冲 + 泵循环。
 *
 * 修复了原实现的三个并发缺陷：
 * 1. 重启抖动：只在【源变化 / 明显 seek / 进程未运行】时重启转码，听众加入/离开、普通房间事件不触发。
 * 2. 头阻塞：广播循环只做非阻塞 offer，慢客户端只影响自身的泵循环。
 * 3. 线程泄漏：连接由 Express 的 res 'close' 事件管理，经 removeListener 清理（幂等）。
 */
@Injectable()
export class LiveStreamService implements OnModuleInit, OnModuleDestroy {
  /** 同源 seek 重启的最小间隔，防止位置事件风暴导致反复重启 */
  private static readonly MIN_SEEK_RESTART_INTERVAL_MS = 5000;
  /** ffmpeg 意外退出后的重启冷却，防止网络源 rebuffer 崩溃循环 */
  private static readonly CRASH_RESTART_BACKOFF_MS = 30000;
  /** 首字节重锚定时允许吸收的最大启动偏移：超出部分视为"启动窗口内的 seek"，触发重启对齐 */
  private static readonly MAX_STARTUP_OFFSET_MS = 8000;
  /** 退出码 0 时判定"自然播完"的位置容差：位置距歌曲末尾超过该值即视为异常退出，需重启 */
  private static readonly NATURAL_END_TOLERANCE_MS = 10000;
  /** 静音填充的分块大小，约等于 128kbps 一秒的数据量 */
  private static readonly SILENCE_CHUNK_BYTES = 16 * 1024;
  /** 看门狗：转码器启动后超过该时长仍无首个输出字节 → 判定卡住，重启 */
  private static readonly TRANSCODER_STARTUP_TIMEOUT_MS = 15000;
  /** 看门狗：转码器运行中超过该时长无任何输出 → 判定停滞（网络源卡住），重启 */
  private static readonly TRANSCODER_STALL_TIMEOUT_MS = 10000;

  // 开关状态（管理员面板控制）
  private enabled = false;

  // 播放器状态镜像（由 PlayerStateEvent 驱动）
  private currentMusic: PlayableMusic | null = null;
  private isPaused = true;
  private currentPosition = 0;
  /** 最近一次 PlayerStateEvent 的时刻，用于估算播放器实时位置（事件稀疏时避免误判 seek） */
  private lastPlayerEventTimeMs = 0;

  // FFmpeg 进程管理
  private transcoderProcess: ChildProcess | null = null;
  private transcoderStartTimeMs = 0;
  private lastTranscoderOutputMs = 0;

  // 广播器：非阻塞分发给所有客户端
  private readonly broadcaster = new StreamBroadcaster();

  // 常驻静音基底：预生成的 MP3 静音，无歌/暂停/转码间隙时广播，保证连接始终能收到数据
  private silenceChunk: Buffer | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceOffset = 0;
  // 当前是否有歌曲转码器在产出真实音频（true 时静音填充暂停）
  private songActive = false;

  // 统计唯一收听人数（按 IP 地址去重）
  private readonly ipConnectionCount = new Map<string, number>();

  // 转码会话状态（用于"仅在必要时重启"的判断）
  private runningSourceKey: string | null = null;
  private runningStartPosMs = 0;
  private runningStartTimeMs = 0;
  private hasProducedFirstByte = false;
  private launchStartPosMs = 0;
  private lastSeekRestartTimeMs = 0;
  private lastCrashRestartTimeMs = 0;

  constructor(
    private readonly localCacheService: LocalCacheService,
    private readonly eventBus: EventBus,
  ) {}

  onModuleInit(): void {
    this.broadcaster.setOnClientRemoved((client) => this.handleClientRemoved(client));
    this.eventBus.on<PlayerStateEvent>('playerState', (event) => this.onPlayerState(event));
    // 预生成 MP3 静音作为常驻基底，保证任何连接随时能收到数据（不依赖歌曲转码器状态）
    void this.generateSilence().then((chunk) => {
      this.silenceChunk = chunk;
      if (this.silenceChunk != null && this.silenceChunk.length > 0) {
        this.silenceTimer = setInterval(() => this.silenceLoop(), 1000);
      } else {
        console.warn('[STREAM] silence fallback unavailable; idle connections may stall');
      }
    });
    // 看门狗：检测"进程活着但没在产出"的情况，超时后杀掉重启
    setInterval(() => this.transcodeWatchdog(), 5000);
  }

  onModuleDestroy(): void {
    if (this.silenceTimer != null) {
      clearInterval(this.silenceTimer);
      this.silenceTimer = null;
    }
    this.stopTranscoding();
    this.broadcaster.closeAll();
  }

  private handleClientRemoved(client: StreamClient): void {
    // 只在确实计过 IP 时递减去重计数（ipCounted 保证恰好一次）
    if (client.ipCounted && client.getClientIp() != null) {
      client.ipCounted = false;
      const ip = client.getClientIp()!;
      const count = (this.ipConnectionCount.get(ip) ?? 0) - 1;
      if (count > 0) {
        this.ipConnectionCount.set(ip, count);
      } else {
        this.ipConnectionCount.delete(ip);
      }
    }
    // 以广播器当前连接数为准判断是否还有收听者，
    // 避免与并发的 addListener 产生"陈旧清空"竞态（旧实现用布尔量，会被新连接误清）
    const anyConnected = this.broadcaster.getClientCount() > 0;
    if (anyConnected) {
      this.eventBus.publish('streamStatus', new StreamStatusEvent(true, this.getStreamListenerCount()));
    } else {
      this.eventBus.publish('streamStatus', new StreamStatusEvent(false, 0));
      this.checkState();
    }
  }

  /**
   * 一次性生成约 10 秒的 MP3 静音（128kbps 44.1kHz 立体声，与歌曲转码输出格式一致），
   * 供静音填充在无歌/暂停/转码间隙时广播。
   */
  private async generateSilence(): Promise<Buffer | null> {
    try {
      const command = [
        appConfig.ffmpegPath,
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'anullsrc=r=44100:cl=stereo',
        '-t', '10',
        '-c:a', 'libmp3lame',
        '-b:a', '128k',
        '-ac', '2',
        '-ar', '44100',
        '-f', 'mp3',
        'pipe:1',
      ];
      const proc = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      return await new Promise<Buffer | null>((resolve) => {
        const timer = setTimeout(() => {
          console.warn('[STREAM] silence generation timed out');
          proc.kill();
          resolve(null);
        }, 10000);
        proc.on('close', () => {
          clearTimeout(timer);
          const data = Buffer.concat(chunks);
          if (data.length > 0) {
            console.log(`[STREAM] generated ${data.length} bytes of silence`);
          }
          resolve(data.length > 0 ? data : null);
        });
        proc.on('error', () => resolve(null));
      });
    } catch (e) {
      console.warn('[STREAM] failed to generate silence, silence fallback disabled');
      return null;
    }
  }

  /**
   * 静音填充：无歌/暂停/转码器启动或死亡的空窗期，按实时码率（约 16KB/s）广播静音，
   * 让已连接的客户端缓冲始终有数据、永不判断流。有歌曲转码器产出时（songActive）自动让位。
   */
  private silenceLoop(): void {
    const shouldBroadcast =
      this.enabled &&
      this.broadcaster.getClientCount() > 0 &&
      !this.songActive &&
      this.silenceChunk != null &&
      this.silenceChunk.length > 0;
    if (!shouldBroadcast) return;

    // 按实时码率（约 16KB/s ≈ 128kbps）循环切片广播静音
    const len = Math.min(LiveStreamService.SILENCE_CHUNK_BYTES, this.silenceChunk!.length - this.silenceOffset);
    const chunk = this.silenceChunk!.subarray(this.silenceOffset, this.silenceOffset + len);
    this.silenceOffset = (this.silenceOffset + len) % this.silenceChunk!.length;
    this.broadcaster.broadcast(chunk);
  }

  // --- Public Control Methods ---

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    console.log(`[STREAM] LiveStreamService enabled: ${enabled}`);
    this.checkState();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** 唯一收听人数（按 IP 去重）。PlayerState 与 StreamStatusEvent 消费方依赖此语义。 */
  getStreamListenerCount(): number {
    return this.ipConnectionCount.size;
  }

  /** 当前连接的收听者数量（按连接数）。用于容量判定与 MusicPlayerService 的空闲守卫。 */
  getStreamConnectionCount(): number {
    return this.broadcaster.getClientCount();
  }

  /**
   * 注册一个收听者连接。容量不足时返回 false（由控制器关闭该连接）。
   * JS 单线程下检查与添加天然原子，无"先查后加"竞态。
   */
  addListener(client: StreamClient): boolean {
    if (this.broadcaster.getClientCount() >= appConfig.stream.maxClients) {
      console.warn(`[STREAM] max clients reached (${appConfig.stream.maxClients}), rejecting connection`);
      return false;
    }
    this.broadcaster.addClient(client);
    if (client.getClientIp() != null) {
      client.ipCounted = true;
      this.ipConnectionCount.set(client.getClientIp()!, (this.ipConnectionCount.get(client.getClientIp()!) ?? 0) + 1);
    }
    this.eventBus.publish('streamStatus', new StreamStatusEvent(true, this.getStreamListenerCount()));
    this.checkState();
    return true;
  }

  /** 移除一个收听者连接。幂等：重复调用 / 并发终态回调汇聚到同一路径，清理恰好一次。 */
  removeListener(client: StreamClient): void {
    client.close();
    this.broadcaster.removeClient(client); // removeClient 触发 handleClientRemoved（已处理 IP 计数与事件发布）
  }

  // --- Event Handling ---

  private onPlayerState(event: PlayerStateEvent): void {
    if (!this.enabled) return;

    const state = event.state;
    this.isPaused = state.isPaused;
    this.lastPlayerEventTimeMs = Date.now();

    if (state.nowPlaying != null) {
      this.currentMusic = state.nowPlaying.music;
      this.currentPosition = state.nowPlaying.currentPosition;
    } else {
      this.currentMusic = null;
      this.currentPosition = 0;
    }

    this.checkState();
  }

  // --- Core State Machine ---

  /**
   * 估算播放器当前实时位置。
   * PlayerStateEvent 只在离散事件时触发，安静房间内本服务的 currentPosition 会陈旧；
   * 播放器未暂停时按墙钟推进，据此估算实时位置，避免把"长时间无事件"误判为 seek。
   */
  private estimatePlayerPosition(): number {
    if (this.lastPlayerEventTimeMs === 0) return this.currentPosition;
    if (this.isPaused) return this.currentPosition;
    return this.currentPosition + (Date.now() - this.lastPlayerEventTimeMs);
  }

  private checkState(): void {
    // 转码器不随连接数启停：只要开关开启且有歌在播就持续转码（"常驻热转码"）。
    // 否则新连接会先吃到几秒静音（转码器冷启动），VRC 等不到真实音频就判定失败重试。
    const shouldRun = this.enabled && this.currentMusic != null && !this.isPaused && this.resolveTarget() != null;

    if (shouldRun) {
      this.startTranscodingIfNeeded();
    } else {
      this.stopTranscoding();
    }
  }

  /**
   * 仅在真正需要时启动/重启转码：
   * - 进程未运行 → 启动；
   * - 源（歌曲/缓存/URL）变化 → 重启（切歌，不受节流限制）；
   * - 位置相对实时进度漂移超过阈值 → 重启（seek，带最小间隔）；
   * - 其他情况（听众加入/离开、点赞、普通事件）→ 保持运行，不重启。
   */
  private startTranscodingIfNeeded(): void {
    const target = this.resolveTarget();
    if (target == null) {
      this.stopTranscoding();
      return;
    }
    const alive = this.transcoderProcess != null && this.transcoderProcess.exitCode == null;
    if (!alive) {
      // 同一源近期崩溃过则进入冷却，避免每次事件都重新拉起死源（绕过 handleTranscoderExit 的冷却）
      const now = Date.now();
      if (target.key === this.runningSourceKey && now - this.lastCrashRestartTimeMs < LiveStreamService.CRASH_RESTART_BACKOFF_MS) {
        console.warn('[STREAM] source recently crashed, skipping restart (backoff)');
        return;
      }
      this.startTranscoding(target);
      return;
    }
    if (target.key !== this.runningSourceKey) {
      console.log(`[STREAM] source changed -> restarting for ${this.currentMusic!.name}`);
      this.doRestart();
      return;
    }
    // 仅在锚点有效（本进程已产出首字节）时才做漂移检测，避免残留旧进程锚点导致伪重启
    if (this.hasProducedFirstByte && this.runningStartTimeMs !== 0) {
      const expectedLive = this.runningStartPosMs + (Date.now() - this.runningStartTimeMs);
      if (Math.abs(this.estimatePlayerPosition() - expectedLive) > appConfig.stream.seekThresholdMs) {
        this.restartForSeek();
      }
    }
  }

  /** 切歌 / 源变化：立即重启，不受节流限制。 */
  private doRestart(): void {
    this.stopTranscoding();
    const target = this.resolveTarget();
    if (target != null) {
      this.startTranscoding(target);
    }
  }

  /** seek（同源漂移）：带最小间隔，防位置事件风暴反复重启。 */
  private restartForSeek(): void {
    const now = Date.now();
    if (now - this.lastSeekRestartTimeMs < LiveStreamService.MIN_SEEK_RESTART_INTERVAL_MS) {
      return;
    }
    this.lastSeekRestartTimeMs = now;
    console.log(`[STREAM] position drifted -> restarting at ${this.estimatePlayerPosition()}ms`);
    this.doRestart();
  }

  private startTranscoding(target: TranscodeTarget): void {
    this.stopTranscoding();

    const launchPos = this.estimatePlayerPosition();
    this.runningSourceKey = target.key;
    this.launchStartPosMs = launchPos;
    this.runningStartPosMs = launchPos;
    this.runningStartTimeMs = 0; // 锚点置无效：新进程产出首字节时才会重新锚定
    this.hasProducedFirstByte = false;

    const startSeconds = launchPos / 1000.0;

    const command: string[] = [appConfig.ffmpegPath];
    command.push('-loglevel', 'error'); // stderr 只输出错误，便于看门狗/日志诊断拉流失败

    // 网络源需要携带的请求头（如 Bilibili 防盗链）
    if (target.input.startsWith('http') && target.headers.size > 0) {
      const sb: string[] = [];
      target.headers.forEach((v, k) => sb.push(`${k}: ${v}\r\n`));
      command.push('-headers', sb.join(''));
    }
    command.push('-ss', startSeconds.toFixed(2));
    command.push('-re');
    // HTTP 拉流自动重连：网易云 CDN 偶发切断连接（TLS IO error: End of file），
    // 让 ffmpeg 自动重连继续拉取，而不是直接退出触发看门狗循环
    command.push('-reconnect', '1');
    command.push('-reconnect_delay_max', '5');
    command.push('-i', target.input);
    command.push('-vn');
    command.push('-acodec', 'libmp3lame');
    command.push('-ab', '128k');
    command.push('-ac', '2');
    command.push('-ar', '44100');
    command.push('-f', 'mp3');
    command.push('pipe:1');

    console.log(`[STREAM] starting transcoding for ${this.currentMusic!.name} at ${this.estimatePlayerPosition()}ms`);

    try {
      const now = Date.now();
      this.transcoderStartTimeMs = now;
      this.lastTranscoderOutputMs = now;
      const proc = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
      this.transcoderProcess = proc;

      this.readLoop(proc, target);
      this.readErrorLoop(proc);
    } catch (e) {
      console.error('[STREAM] failed to start ffmpeg', e);
      this.transcoderProcess = null;
    }
  }

  /** 读取 ffmpeg stderr 并打日志（配合 -loglevel error，只有真正的错误会出现）。 */
  private readErrorLoop(proc: ChildProcess): void {
    let buffer = '';
    proc.stderr!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line !== '') {
          console.warn(`[STREAM] ffmpeg: ${line}`);
        }
      }
    });
  }

  private stopTranscoding(): void {
    // 清空各客户端缓冲，丢弃暂停/切歌前的过期音频
    this.broadcaster.flushAll();
    // 交还静音基底：此后由静音填充维持连接数据流
    this.songActive = false;
    if (this.transcoderProcess != null) {
      if (this.transcoderProcess.exitCode == null && !this.transcoderProcess.killed) {
        this.transcoderProcess.kill();
      }
      this.transcoderProcess = null;
    }
  }

  /**
   * 读取 ffmpeg stdout 并分发给所有客户端（事件驱动，等效 Java readLoop）。
   */
  private readLoop(proc: ChildProcess, target: TranscodeTarget): void {
    const chunkSize = appConfig.stream.chunkSizeBytes;
    let buffer = Buffer.alloc(0);

    proc.stdout!.on('data', (chunk: Buffer) => {
      this.lastTranscoderOutputMs = Date.now();
      // 锚定"首个输出字节"的时刻：网络源启动期（1-5s）内的任意事件不应触发 seek 重启
      if (!this.hasProducedFirstByte && proc === this.transcoderProcess) {
        this.hasProducedFirstByte = true;
        // 以"首个输出字节"时刻重新锚定：吸收 ffmpeg 启动延迟(网络源可达 1-5s)，
        // 否则 expectedLive 会恒落后播放器一个固定偏移，导致每个事件都误判 seek。
        // 锚定量被 MAX_STARTUP_OFFSET_MS 钳制：启动窗口内的大幅 seek 不会被吸收掉，
        // 仍会被漂移检测捕获并触发重启对齐。
        const estimate = this.estimatePlayerPosition();
        const anchor =
          this.launchStartPosMs +
          Math.max(
            -LiveStreamService.MAX_STARTUP_OFFSET_MS,
            Math.min(LiveStreamService.MAX_STARTUP_OFFSET_MS, estimate - this.launchStartPosMs),
          );
        this.runningStartPosMs = anchor;
        this.runningStartTimeMs = Date.now();
        // 成功产出 = 源已恢复健康：清除崩溃冷却，避免"已恢复的源"在 30s 内
        // 因暂停/恢复被错误静默拦截（真正死源不会产出首字节，冷却仍会生效）
        this.lastCrashRestartTimeMs = 0;
        // 切换到真实音频：标记 songActive 让静音填充让位，
        // 并清空客户端已缓冲的静音，避免歌前先播一段静音
        this.songActive = true;
        this.broadcaster.flushAll();
      }

      // 按 chunkSize 分块广播
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= chunkSize) {
        this.broadcaster.broadcast(buffer.subarray(0, chunkSize));
        buffer = buffer.subarray(chunkSize);
      }
    });

    proc.stdout!.on('end', () => {
      if (buffer.length > 0) {
        this.broadcaster.broadcast(buffer);
        buffer = Buffer.alloc(0);
      }
    });

    proc.on('close', () => {
      console.debug('[STREAM] transcoding finished/stopped.');
      this.handleTranscoderExit();
    });
  }

  /** ffmpeg 意外退出时的自愈看门狗。主动 stopTranscoding 会将字段置 null，不会误触发。 */
  private handleTranscoderExit(): void {
    const process = this.transcoderProcess;
    if (process == null || process.exitCode == null) {
      return; // 进程仍存活（close 事件理论不会这样）或已被主动清理
    }
    this.transcoderProcess = null;

    // 退出码 0：只在"确实产出过音频 且 位置接近歌曲末尾"时才视为自然播完；
    // 否则（未产出首字节 / 远未到末尾就退出）是异常，需要重启恢复
    if (process.exitCode === 0) {
      const nearEnd =
        this.currentMusic != null &&
        this.currentMusic.duration > 0 &&
        this.estimatePlayerPosition() >= this.currentMusic.duration - LiveStreamService.NATURAL_END_TOLERANCE_MS;
      if (this.hasProducedFirstByte && nearEnd) {
        this.songActive = false;
        console.debug('[STREAM] transcoder reached natural EOF');
        return;
      }
      console.warn(
        `[STREAM] transcoder exited 0 without completing the song (produced=${this.hasProducedFirstByte}, pos=${this.estimatePlayerPosition()}ms, dur=${this.currentMusic?.duration ?? -1}ms), restarting`,
      );
    }

    const shouldRun = this.enabled && this.currentMusic != null && !this.isPaused && this.resolveTarget() != null;
    if (shouldRun) {
      const now = Date.now();
      if (now - this.lastCrashRestartTimeMs < LiveStreamService.CRASH_RESTART_BACKOFF_MS) {
        this.songActive = false;
        console.error('[STREAM] transcoder died repeatedly, backing off restart');
        return;
      }
      this.lastCrashRestartTimeMs = now;
      console.warn('[STREAM] transcoder died unexpectedly, restarting');
      this.doRestart(); // doRestart -> stopTranscoding 会置 songActive=false，空窗由静音基底覆盖
    } else {
      this.songActive = false;
    }
  }

  /**
   * 转码器看门狗：检测"进程活着但没在产出"的情况（网络源拉流卡住 / 静默失败），
   * 超时后杀掉重启——否则当前歌曲会整首静音，VRC 只能等到切歌才有声。
   */
  private transcodeWatchdog(): void {
    const process = this.transcoderProcess;
    if (process == null || process.exitCode != null) {
      return; // 未运行或已退出（退出由 handleTranscoderExit 处理）
    }
    const now = Date.now();
    if (!this.hasProducedFirstByte && now - this.transcoderStartTimeMs > LiveStreamService.TRANSCODER_STARTUP_TIMEOUT_MS) {
      console.warn(`[STREAM] transcoder started but produced no output in ${LiveStreamService.TRANSCODER_STARTUP_TIMEOUT_MS}ms, restarting`);
      this.restartForWatchdog();
    } else if (this.hasProducedFirstByte && now - this.lastTranscoderOutputMs > LiveStreamService.TRANSCODER_STALL_TIMEOUT_MS) {
      console.warn(`[STREAM] transcoder stalled (no output for ${LiveStreamService.TRANSCODER_STALL_TIMEOUT_MS}ms), restarting`);
      this.restartForWatchdog();
    }
  }

  /** 看门狗触发的重启，带 30s 崩溃冷却防反复。 */
  private restartForWatchdog(): void {
    const now = Date.now();
    if (now - this.lastCrashRestartTimeMs < LiveStreamService.CRASH_RESTART_BACKOFF_MS) {
      console.error('[STREAM] transcoder keeps failing, backing off watchdog restart');
      return;
    }
    this.lastCrashRestartTimeMs = now;
    this.doRestart();
  }

  /**
   * 解析当前歌曲的转码源。优先本地缓存文件，否则使用网络 URL。
   *
   * @return 转码目标；源未就绪（PENDING_DOWNLOAD / 空 URL）时返回 null
   */
  private resolveTarget(): TranscodeTarget | null {
    const music = this.currentMusic;
    if (music == null) return null;

    const entry = this.localCacheService.getCacheEntry(music.id);
    if (entry != null && entry.status === CacheStatus.COMPLETED && entry.fileName != null) {
      const filePath = path.join(LocalCacheService.CACHE_DIR, entry.fileName);
      if (fs.existsSync(filePath)) {
        return {
          input: path.resolve(filePath),
          headers: new Map(),
          key: `file:${entry.fileName}#${music.id}`,
        };
      }
    }

    const url = music.url;
    if (url == null || url === '' || url === 'PENDING_DOWNLOAD') {
      console.warn(`[STREAM] music source not ready for ${music.name}`);
      return null;
    }

    const headers = new Map<string, string>();
    let finalUrl = url;
    if (music.platform === 'netease') {
      // 根因：NeteaseMusicApiService.upgradeToHttps 会把 CDN 直链强制转成 https（供浏览器在
      // https 页面上直连，避免混合内容拦截）。但实测网易云 CDN 从服务器走 HTTPS 的 TLS 极不稳定：
      // 随机 [tls] Unknown error / 握手挂起 → 转码器零产出 → 看门狗反复重启 → 切歌卡顿。
      // 转码器是服务器侧拉流，改走 http 输入稳定可用；浏览器侧仍用 https 的 music.url，不受影响。
      if (finalUrl.startsWith('https://')) {
        finalUrl = 'http://' + finalUrl.substring('https://'.length);
      }
      // 网易云 CDN 对非浏览器请求（ffmpeg 默认 UA、无 Referer）有限流/丢弃行为，
      // 实测会导致 ffmpeg TLS 连接被切断（IO error: End of file）→ 转码器无输出 → 断断续续。
      // 带上浏览器 UA + Referer 后请求特征接近真实浏览器，显著降低被切断概率。
      headers.set('User-Agent', UA);
      headers.set('Referer', 'https://music.163.com/');
    } else if (music.platform === 'bilibili') {
      headers.set('Referer', 'https://www.bilibili.com/');
      headers.set('User-Agent', UA);
    }
    // key 必须含 music id：两首歌可能共用同一 URL
    return { input: finalUrl, headers, key: `net:${music.platform}:${finalUrl}#${music.id}` };
  }
}

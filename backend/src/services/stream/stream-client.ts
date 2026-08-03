import { appConfig } from '../../config/app.config';
import { StreamSink } from './stream-sink';

/**
 * 一个直播流收听者（客户端连接），对应原 StreamClient。
 *
 * 每个客户端持有自己的有界缓冲队列与独立的泵循环（异步调度）。
 * 广播侧只做非阻塞 offer()，慢客户端造成的阻塞只发生在它自己的泵循环上，
 * 从而彻底隔离"一个慢客户端拖垮所有人"的头阻塞问题。
 *
 * 缓冲满时采用 drop-oldest 策略：丢弃最旧音频、保持连接（VRChat 断线需手动重贴链接，不可接受；
 * MP3 是自同步帧编码，丢块后解码器会在毫秒级重新同步）。
 */
export class StreamClient {
  private readonly id: string;
  private readonly clientIp: string | null;
  private readonly sink: StreamSink;
  private readonly maxBufferChunks: number;

  private readonly queue: Buffer[] = [];
  private readonly waiters: (() => void)[] = [];
  private closed = false;
  private pumping = false;

  /**
   * 该客户端的 IP 是否已被计入 unique-IP 收听数。
   * 由 LiveStreamService 在 addListener/removeListener 中读写，保证清理逻辑恰好执行一次。
   */
  ipCounted = false;

  constructor(sink: StreamSink, clientIp: string | null) {
    this.id = randomId();
    this.clientIp = clientIp;
    this.sink = sink;
    this.maxBufferChunks = Math.max(1, appConfig.stream.bufferChunks);
  }

  getId(): string {
    return this.id;
  }

  getClientIp(): string | null {
    return this.clientIp;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /**
   * 非阻塞加入一块音频数据。队列满时丢弃最旧数据（drop-oldest），保证永不移除客户端。
   * 广播侧可安全调用，永不阻塞。
   *
   * @return false 表示客户端已关闭，调用方应将其从广播器移除
   */
  offer(chunk: Buffer): boolean {
    if (this.closed) {
      return false;
    }
    this.queue.push(chunk);
    while (this.queue.length > this.maxBufferChunks) {
      this.queue.shift();
    }
    // 唤醒一个等待中的泵
    const waiter = this.waiters.shift();
    if (waiter != null) {
      waiter();
    } else if (!this.pumping) {
      this.pumping = true;
      setImmediate(() => void this.pumpLoop());
    }
    return !this.closed;
  }

  /** 清空缓冲（暂停 / 切歌 / seek 时丢弃过期音频）。 */
  flush(): void {
    this.queue.length = 0;
  }

  /** 当前缓冲的块数（测试/诊断用）。 */
  getBufferedChunks(): number {
    return this.queue.length;
  }

  /** 当前缓冲中的块内容（测试/诊断用）。 */
  snapshot(): Buffer[] {
    return [...this.queue];
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.sink.complete();
      // 唤醒所有等待中的泵，使其退出
      while (this.waiters.length > 0) {
        this.waiters.shift()!();
      }
    }
  }

  // --- 泵循环 ---

  private async nextChunk(): Promise<Buffer | null> {
    while (!this.closed && this.queue.length === 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return this.queue.shift() ?? null;
  }

  private async pumpLoop(): Promise<void> {
    while (!this.closed) {
      const data = await this.nextChunk();
      if (data == null) {
        break;
      }
      if (!(await this.sendWithRetry(data))) {
        break;
      }
    }
    // 兜底：pumpLoop 退出时若队列中仍有残留数据（offer 竞态），再调度一轮
    if (!this.closed && this.queue.length > 0 && !this.pumping) {
      this.pumping = true;
      setImmediate(() => void this.pumpLoop());
    } else {
      this.pumping = false;
    }
    if (this.closed) {
      this.close(); // 幂等：确保 sink.complete 已调用
    }
  }

  private static readonly SEND_INIT_RETRIES = 20; // 每次 5ms，共约 100ms，覆盖响应初始化窗口

  /**
   * 发送一块数据。
   * 响应在控制器返回、框架完成初始化之前 send 可能短暂失败；该窗口极短（微秒级），
   * 短暂重试即可，避免把"初始化竞态"误判为断连、丢掉刚接入的收听者。
   * 若客户端已关闭或连接真正断开，则终止。
   */
  private async sendWithRetry(data: Buffer): Promise<boolean> {
    for (let attempt = 0; attempt < StreamClient.SEND_INIT_RETRIES; attempt++) {
      try {
        await this.sink.send(data);
        return true;
      } catch (e) {
        if (this.closed) {
          return false;
        }
        // 初始化竞态：等待 5ms 后重试；连接真正断开时 sink 抛错也会在这里被区分
        await sleep(5);
      }
    }
    return false;
  }
}

function randomId(): string {
  // 避免 crypto.randomUUID 依赖：短随机 id 足够区分客户端
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import { StreamClient } from './stream-client';

/**
 * 将共享的音频流分发给所有 HTTP 收听者，对应原 StreamBroadcaster。
 *
 * 分发是非阻塞的：只向每个 StreamClient 的缓冲队列做 offer，
 * 慢客户端造成的阻塞只发生在它自己的泵循环上，不会拖慢广播循环或影响其他客户端。
 */
export class StreamBroadcaster {
  /**
   * 新客户端首连时预填的最近音频块数：约 8s。
   *
   * 首连若从空队列开始，第一个字节要等下一个转码块（-re 实时 ≈1s 一块），
   * 响应头也随首个数据延迟 ~1s 才提交，VRC 等不及会断开重试。
   * 预填最近音频后：首字节/响应头毫秒级到达，且客户端自带一段初始缓冲，播放器不会欠缓冲。
   */
  private static readonly RECENT_CHUNKS_FOR_NEW_CLIENT = 8;

  private readonly clients = new Set<StreamClient>();
  /** 最近广播的音频块环形缓冲：无监听者时也持续记录，供新客户端首连立即拿到数据、立即提交响应头 */
  private readonly recentChunks: Buffer[] = [];
  private onClientRemoved: ((client: StreamClient) => void) | null = null;

  setOnClientRemoved(handler: (client: StreamClient) => void): void {
    this.onClientRemoved = handler;
  }

  addClient(client: StreamClient): void {
    // 先预填最近音频再加入集合：保证首连立即有数据（响应头随之立即提交），
    // 且队列顺序为"最近→实时"，不会出现旧音频排在新音频之后的乱序。
    for (const chunk of this.recentChunks) {
      client.offer(chunk);
    }
    this.clients.add(client);
    console.log(`[STREAM] client connected. Total: ${this.clients.size}`);
  }

  /**
   * 移除客户端。仅在确实从集合中移除时触发一次 onClientRemoved 回调
   * （配合 StreamClient.ipCounted 保证清理逻辑恰好执行一次）。
   *
   * @return true 表示该客户端此前在集合中、本次被移除；false 表示本就不存在（幂等）
   */
  removeClient(client: StreamClient): boolean {
    if (this.clients.delete(client)) {
      console.log(`[STREAM] client disconnected. Total: ${this.clients.size}`);
      if (this.onClientRemoved != null) {
        this.onClientRemoved(client);
      }
      return true;
    }
    return false;
  }

  getClientCount(): number {
    return this.clients.size;
  }

  /**
   * 将一块音频分发给所有客户端。非阻塞：只做 offer，永不失败、永不移除（drop-oldest）。
   * 已关闭的客户端会被顺带清理。
   *
   * 环形缓冲在无监听者时也持续记录（热转码 0 连接场景），这样第一个听众加入时
   * 立即有最近音频可预填，而不必等下一个转码块。
   */
  broadcast(chunk: Buffer): void {
    this.recentChunks.push(chunk);
    while (this.recentChunks.length > StreamBroadcaster.RECENT_CHUNKS_FOR_NEW_CLIENT) {
      this.recentChunks.shift();
    }
    if (this.clients.size === 0) {
      return;
    }
    for (const client of [...this.clients]) {
      if (!client.offer(chunk)) {
        this.removeClient(client);
      }
    }
  }

  /** 清空所有客户端的缓冲与环形缓冲（暂停 / 切歌 / seek 时丢弃过期音频，避免新听众被预填旧歌音频）。 */
  flushAll(): void {
    this.recentChunks.length = 0;
    for (const client of this.clients) {
      client.flush();
    }
  }

  /** 关闭并移除所有客户端（服务关闭时调用）。 */
  closeAll(): void {
    for (const client of [...this.clients]) {
      client.close();
      this.removeClient(client);
    }
  }
}

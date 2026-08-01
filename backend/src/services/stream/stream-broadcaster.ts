import { Writable } from 'stream';

/**
 * 将音频数据分发给多个 HTTP 连接，对应原 StreamBroadcaster。
 */
export class StreamBroadcaster {
  private readonly clients = new Set<Writable>();
  private onClientRemoved: ((client: Writable) => void) | null = null;

  setOnClientRemoved(handler: (client: Writable) => void): void {
    this.onClientRemoved = handler;
  }

  addClient(client: Writable): void {
    this.clients.add(client);
  }

  removeClient(client: Writable): void {
    if (this.clients.delete(client)) {
      if (this.onClientRemoved != null) {
        this.onClientRemoved(client);
      }
    }
  }

  getClientCount(): number {
    return this.clients.size;
  }

  broadcast(data: Buffer): void {
    if (this.clients.size === 0) return;

    for (const client of [...this.clients]) {
      try {
        client.write(data);
      } catch (e) {
        // 客户端断开
        this.removeClient(client);
      }
    }
  }

  /** 空闲时不发送数据（MP3 解码器可能对全 0 数据报错） */
  sendSilence(): void {
    // no-op：与 Java 版行为一致
  }
}

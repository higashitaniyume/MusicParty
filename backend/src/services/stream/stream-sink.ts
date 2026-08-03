import { Response } from 'express';

/**
 * 单个直播流客户端的传输抽象，对应原 StreamSink。
 * 将底层响应通道（当前为 Express Response）隔离出来，
 * 使 StreamClient 的核心逻辑（缓冲、泵循环、drop-oldest）可脱离 HTTP 层复用。
 */
export interface StreamSink {
  /**
   * 向客户端写入一块音频数据。实现方负责阻塞语义：
   * 慢客户端导致的阻塞只会发生在各自的泵循环上，不会影响广播线程。
   * 客户端断开/连接已结束时抛错。
   */
  send(data: Buffer): Promise<void>;

  /**
   * 结束输出（等价于响应正常完成）。须幂等。
   */
  complete(): void;
}

/**
 * 基于 Express Response 的 StreamSink 实现。
 * 连接生命周期（断开/关闭）由 Express 通过 res 'close' 事件管理，
 * 这里只负责把音频块写进响应流（处理背压：write 返回 false 时等待 drain）。
 */
export class ExpressResponseStreamSink implements StreamSink {
  private completed = false;

  constructor(private readonly res: Response) {}

  send(data: Buffer): Promise<void> {
    if (this.completed || this.res.writableEnded || this.res.destroyed) {
      return Promise.reject(new Error('stream ended'));
    }
    if (this.res.write(data)) {
      return Promise.resolve();
    }
    // 背压：等待 drain；客户端断开时 drain 不会触发，需同时监听 close/error
    return new Promise<void>((resolve, reject) => {
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error('client disconnected'));
      };
      const cleanup = (): void => {
        this.res.off('drain', onDrain);
        this.res.off('close', onClose);
        this.res.off('error', onClose);
      };
      this.res.once('drain', onDrain);
      this.res.once('close', onClose);
      this.res.once('error', onClose);
    });
  }

  complete(): void {
    this.completed = true;
    // 不主动 end()：连接生命周期由 Express/控制器管理（res 'close' 回调负责清理）
  }
}

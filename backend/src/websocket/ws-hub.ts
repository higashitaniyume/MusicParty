import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * WebSocket 会话中枢：所有服务的发布入口。
 * 对应 Spring 的 SimpMessagingTemplate 能力（convertAndSend / convertAndSendToUser）。
 *
 * WsGateway 在连接建立时注册会话；广播器通过 publish/sendToUser 下发消息。
 */
export interface WsSessionAdapter {
  /** 发送一帧 MESSAGE 到该会话的某个订阅（由网关实现 STOMP 编码） */
  sendToSubscription(subscriptionId: string, destination: string, payload: string): boolean;
  close(): void;
}

export interface SessionRecord {
  id: string;
  adapter: WsSessionAdapter;
  /** subscriptionId -> 订阅信息（topic 或 user 队列） */
  topicSubs: Map<string, string>; // subscriptionId -> destination
  /** user 队列订阅：queueDest（如 /queue/me） -> subscriptionId */
  userSubs: Map<string, string>;
}

@Injectable()
export class WsHub {
  private readonly sessions = new Map<string, SessionRecord>();

  createSession(adapter: WsSessionAdapter): SessionRecord {
    const session: SessionRecord = {
      id: randomUUID(),
      adapter,
      topicSubs: new Map(),
      userSubs: new Map(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  removeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  getSession(sessionId: string): SessionRecord | null {
    return this.sessions.get(sessionId) ?? null;
  }

  /** 广播到主题（对应 convertAndSend） */
  publish(destination: string, payload: unknown): void {
    const body = JSON.stringify(payload);
    for (const session of this.sessions.values()) {
      for (const [subId, dest] of session.topicSubs) {
        if (dest === destination) {
          session.adapter.sendToSubscription(subId, destination, body);
        }
      }
    }
  }

  /** 发送到指定用户的队列（对应 convertAndSendToUser） */
  sendToUser(sessionId: string, destination: string, payload: unknown): void {
    const session = this.sessions.get(sessionId);
    if (session == null) return;
    const body = JSON.stringify(payload);
    const subId = session.userSubs.get(destination);
    if (subId != null) {
      session.adapter.sendToSubscription(subId, destination, body);
    }
  }

  /** 会话是否在线（用于 SendToUser 的兜底判断） */
  isSessionActive(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }
}

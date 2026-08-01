import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Server as HttpServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { randomUUID } from 'crypto';
import { UserSummary } from '../dto/dto';
import { MessageType } from '../enums/enums';
import { AuthService } from '../services/auth.service';
import { ChatService } from '../services/chat.service';
import { MusicPlayerService } from '../services/music-player.service';
import { UserService } from '../services/user.service';
import { WsHub, SessionRecord } from './ws-hub';
import { StompFrame, decodeFrame, encodeFrame, negotiateHeartbeat } from './stomp-protocol';

const HEARTBEAT_CONFIG: [number, number] = [10000, 10000]; // [发, 收] 均为 10 秒（与 Spring 配置一致）

/**
 * WebSocket 网关：对应 Spring 的 WebSocketConfig + MusicSocketController + WebSocketEventListener。
 * 挂在 HTTP 服务器 /ws 路径上，实现 STOMP 1.2 服务端。
 */
@Injectable()
export class WsGateway implements OnModuleInit, OnModuleDestroy {
  private wss: WebSocketServer | null = null;

  private httpServer!: HttpServer;

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly authService: AuthService,
    private readonly userService: UserService,
    private readonly musicPlayerService: MusicPlayerService,
    private readonly chatService: ChatService,
    private readonly wsHub: WsHub,
  ) {}

  onModuleInit(): void {
    this.httpServer = this.httpAdapterHost.httpAdapter.getHttpServer();
    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
  }

  onModuleDestroy(): void {
    this.wss?.close();
    this.wss = null;
  }

  private handleConnection(socket: WebSocket): void {
    const session = this.wsHub.createSession({
      sendToSubscription: (subId, destination, payload) => {
        return this.sendMessageFrame(socket, subId, destination, payload);
      },
      close: () => socket.close(),
    });

    let buffer = Buffer.alloc(0);
    let authenticated = false;
    let lastInboundTime = Date.now();
    let lastOutboundTime = Date.now();
    let sendInterval = 0;
    let checkInterval = 0;

    // 服务器 -> 客户端心跳
    const sendTimer = setInterval(() => {
      if (sendInterval > 0 && Date.now() - lastOutboundTime >= sendInterval) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send('\n');
          lastOutboundTime = Date.now();
        }
      }
    }, 1000);

    // 客户端 -> 服务器心跳检测（超时断开）
    const checkTimer = setInterval(() => {
      if (checkInterval > 0 && Date.now() - lastInboundTime > Math.max(checkInterval * 3, 30000)) {
        socket.close();
      }
    }, 5000);

    const cleanup = () => {
      clearInterval(sendTimer);
      clearInterval(checkTimer);
      if (authenticated) {
        this.userService.disconnectUser(session.id);
        this.musicPlayerService.broadcastOnlineUsers();
      }
      this.wsHub.removeSession(session.id);
    };

    socket.on('close', cleanup);
    socket.on('error', () => cleanup());

    socket.on('message', (raw) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      lastInboundTime = Date.now();

      // 跳过心跳字节（裸 \n）
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length > 0 && buffer[0] === 0x0a) {
        buffer = buffer.subarray(1);
        lastInboundTime = Date.now();
      }

      while (buffer.length > 0) {
        const { frame, consumed } = decodeFrame(buffer);
        if (frame == null) break; // 不完整，等待更多数据
        buffer = buffer.subarray(consumed);

        if (!authenticated && frame.command !== 'CONNECT' && frame.command !== 'STOMP') {
          this.sendErrorFrame(socket, 'NOT_CONNECTED', 'Connection not established.');
          socket.close();
          return;
        }

        switch (frame.command) {
          case 'CONNECT':
          case 'STOMP':
            if (authenticated) break;
            authenticated = this.handleConnect(socket, session, frame);
            if (!authenticated) return; // 鉴权失败，已发送 ERROR 并关闭
            // 心跳协商
            const clientHb = frame.headers['heart-beat'];
            if (clientHb != null) {
              const [tx, rx] = clientHb.split(',').map((v: string) => Number(v) || 0);
              const negotiated = negotiateHeartbeat(HEARTBEAT_CONFIG, [tx, rx]);
              sendInterval = negotiated.sendInterval;
              checkInterval = negotiated.checkInterval;
            }
            this.sendFrame(socket, 'CONNECTED', {
              version: '1.2',
              session: session.id,
              'heart-beat': `${HEARTBEAT_CONFIG[0]},${HEARTBEAT_CONFIG[1]}`,
            });
            lastOutboundTime = Date.now();
            break;

          case 'SUBSCRIBE':
            this.handleSubscribe(socket, session, frame.headers);
            break;

          case 'UNSUBSCRIBE':
            {
              const subId = frame.headers['id'];
              if (subId != null) {
                session.topicSubs.delete(subId);
                for (const [dest, id] of [...session.userSubs]) {
                  if (id === subId) session.userSubs.delete(dest);
                }
              }
            }
            break;

          case 'SEND':
            this.handleSend(session, frame);
            break;

          case 'DISCONNECT':
            if (frame.headers['receipt'] != null) {
              this.sendFrame(socket, 'RECEIPT', { 'receipt-id': frame.headers['receipt'] });
            }
            socket.close();
            return;

          default:
            // BEGIN/COMMIT/ABORT/ACK/NACK：无需处理
            break;
        }
      }
    });
  }

  // ---------- CONNECT ----------

  private handleConnect(socket: WebSocket, session: SessionRecord, frame: StompFrame): boolean {
    const inputPassword = frame.headers['room-password'] ?? null;

    // 校验房间密码（对应 WebSocketAuthInterceptor）
    if (!this.authService.isPasswordValid(inputPassword)) {
      this.sendErrorFrame(socket, 'INVALID_ROOM_PASSWORD', 'INVALID_ROOM_PASSWORD');
      socket.close();
      return false;
    }

    const initialName = frame.headers['user-name'] ?? null;
    const token = frame.headers['user-token'] ?? null;

    this.userService.handleConnect(session.id, token, initialName);
    this.musicPlayerService.broadcastOnlineUsers();
    return true;
  }

  // ---------- SUBSCRIBE ----------

  private handleSubscribe(socket: WebSocket, session: SessionRecord, headers: Record<string, string>): void {
    const subId = headers['id'];
    const destination = headers['destination'];
    if (subId == null || destination == null) return;

    if (destination.startsWith('/user/')) {
      // 用户私有队列订阅（Spring 的 userDestinationPrefix）
      const queueDest = destination.substring('/user'.length); // /user/queue/me -> /queue/me
      session.userSubs.set(queueDest, subId);
      this.sendInitialValue(session, subId, destination);
      return;
    }

    // 普通主题订阅
    session.topicSubs.set(subId, destination);

    // 处理 SubscribeMapping（订阅时立即返回初始值）
    if (destination === '/topic/player/state') {
      this.sendInitialValue(session, subId, destination, this.musicPlayerService.getCurrentPlayerState());
    } else if (destination === '/topic/users/online') {
      this.sendInitialValue(session, subId, destination, this.userService.getOnlineUserSummaries());
    } else if (destination === '/app/user/me') {
      const user = this.userService.getUser(session.id);
      const summary: UserSummary = user
        ? { token: user.token, sessionId: user.sessionId ?? '', name: user.name, isGuest: user.isGuest }
        : { token: session.id, sessionId: session.id, name: 'Unknown', isGuest: true };
      this.sendInitialValue(session, subId, destination, summary);
    } else if (destination === '/app/chat/history') {
      this.sendInitialValue(session, subId, destination, this.chatService.getHistory(0, 50));
    }
  }

  private sendInitialValue(session: SessionRecord, subId: string, destination: string, payload?: unknown): void {
    if (payload === undefined) return;
    session.adapter.sendToSubscription(subId, destination, JSON.stringify(payload));
  }

  // ---------- SEND 路由（对应 MusicSocketController 的 @MessageMapping） ----------

  private handleSend(session: SessionRecord, frame: StompFrame): void {
    const destination = frame.headers['destination'];
    if (destination == null || !destination.startsWith('/app/')) return;

    const sessionId = session.id;
    let payload: any = null;
    if (frame.body.trim() !== '') {
      try {
        payload = JSON.parse(frame.body);
      } catch (e) {
        return; // 非法 JSON，忽略
      }
    }

    const isGuest = this.userService.getUser(sessionId)?.isGuest ?? true;
    const player = this.musicPlayerService;

    switch (destination) {
      case '/app/player/resync':
        player.broadcastFullPlayerState();
        break;

      case '/app/enqueue':
        if (!isGuest && payload != null) player.enqueue(payload, sessionId);
        break;

      case '/app/enqueue/playlist':
        if (!isGuest && payload != null) player.enqueuePlaylist(payload, sessionId);
        break;

      case '/app/control/next':
        if (!isGuest) player.skipToNext(sessionId);
        break;

      case '/app/control/toggle-shuffle':
        if (!isGuest) player.cyclePlayMode(sessionId);
        break;

      case '/app/control/toggle-pause':
        if (!isGuest) player.togglePause(sessionId);
        break;

      case '/app/control/like':
        if (!isGuest) player.likeSong(sessionId);
        break;

      case '/app/queue/top':
        if (!isGuest && payload != null) player.topSong(payload.queueId, sessionId);
        break;

      case '/app/queue/remove':
        if (!isGuest && payload != null) player.removeSongFromQueue(payload.queueId, sessionId);
        break;

      case '/app/user/rename':
        if (payload == null || typeof payload.newName !== 'string') break;
        this.handleRename(session, payload.newName);
        break;

      case '/app/user/bind':
        if (payload != null) this.userService.bindAccount(sessionId, payload.platform, payload.accountId);
        break;

      case '/app/chat':
        this.handleChat(session, frame);
        break;

      case '/app/chat/history/fetch':
        if (payload != null) {
          const history = this.chatService.getHistory(Number(payload.offset) || 0, Number(payload.limit) || 50);
          this.wsHub.sendToUser(sessionId, '/queue/chat/history', history);
        }
        break;

      default:
        break;
    }
  }

  private handleRename(session: SessionRecord, newName: string): void {
    if (this.userService.renameUser(session.id, newName)) {
      this.musicPlayerService.broadcastOnlineUsers();
      // PUSH updated user info to the user
      const user = this.userService.getUser(session.id);
      if (user != null) {
        const summary: UserSummary = {
          token: user.token,
          sessionId: user.sessionId ?? '',
          name: user.name,
          isGuest: user.isGuest,
        };
        this.wsHub.sendToUser(session.id, '/queue/me', summary);
      }
    } else {
      // RENAME_FAILED
      const user = this.userService.getUser(session.id);
      if (user != null) {
        const errorEvent = {
          type: 'ERROR',
          action: 'RENAME_FAILED',
          userId: user.token,
          message: '该名称已被占用或包含非法字符，请更换。',
          payload: null,
        };
        this.wsHub.sendToUser(session.id, '/queue/events', errorEvent);
      }
    }
  }

  private handleChat(session: SessionRecord, frame: StompFrame): void {
    let request: { content?: string } | null = null;
    try {
      request = JSON.parse(frame.body);
    } catch (e) {
      return;
    }
    const sessionId = session.id;

    // 1. Strict guest check
    if (this.userService.getUser(sessionId)?.isGuest ?? true) return;

    // 2. Check content validity
    if (request?.content == null || request.content.trim() === '') return;
    if (!this.chatService.isMessageLengthValid(request.content)) return;

    // 3. Try process as command
    if (this.chatService.processIncomingMessage(sessionId, request.content.trim())) {
      return;
    }

    const user = this.userService.getUser(sessionId);
    if (user == null) return;

    // 4. Rate Limit Check
    if (!this.chatService.canUserSendMessage(user.token)) return;

    const message = {
      id: randomUUID(),
      userId: user.token,
      userName: user.name,
      content: request.content.trim(),
      timestamp: Date.now(),
      type: MessageType.CHAT,
    };

    // 保存到历史
    this.chatService.addMessage(message);

    this.wsHub.publish('/topic/chat', message);
  }

  // ---------- 帧发送 ----------

  private sendMessageFrame(socket: WebSocket, subId: string, destination: string, payload: string): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    socket.send(
      encodeFrame('MESSAGE', {
        'message-id': randomUUID(),
        subscription: subId,
        destination,
        'content-type': 'application/json',
      }, payload),
    );
    return true;
  }

  private sendFrame(socket: WebSocket, command: string, headers: Record<string, string>, body = ''): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(encodeFrame(command, headers, body));
  }

  private sendErrorFrame(socket: WebSocket, message: string, body: string): void {
    this.sendFrame(socket, 'ERROR', { message }, body);
  }
}

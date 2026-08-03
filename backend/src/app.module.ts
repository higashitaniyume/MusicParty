import { Module } from '@nestjs/common';
import { EventBus } from './events/event-bus';
import { AuthService } from './services/auth.service';
import { UserService } from './services/user.service';
import { MusicQueueManager } from './services/music-queue-manager.service';
import { LocalCacheService } from './services/local-cache.service';
import { ChatService } from './services/chat.service';
import { MusicPlayerService } from './services/music-player.service';
import { QueuePersistenceService } from './services/queue-persistence.service';
import { StreamTokenService } from './services/stream/stream-token.service';
import { LiveStreamService } from './services/stream/live-stream.service';
import { BilibiliWbiService } from './services/api/bilibili-wbi.service';
import { BilibiliCookieService } from './services/api/bilibili-cookie.service';
import { BilibiliMusicApiService } from './services/api/bilibili-music-api.service';
import { NeteaseMusicApiService } from './services/api/netease-music-api.service';
import { AdminCommand } from './services/command/admin.command';
import { ClearCommand } from './services/command/clear.command';
import { StreamCommand } from './services/command/stream.command';
import { WsHub } from './websocket/ws-hub';
import { WsGateway } from './websocket/ws.gateway';
import { WsBroadcaster } from './websocket/ws.broadcaster';
import { AuthController } from './controllers/auth.controller';
import { ApiController } from './controllers/api.controller';
import { AdminController } from './controllers/admin.controller';
import { StreamController } from './controllers/stream.controller';

@Module({
  controllers: [AuthController, ApiController, AdminController, StreamController],
  providers: [
    EventBus,

    // 核心服务
    AuthService,
    UserService,
    MusicQueueManager,
    LocalCacheService,
    ChatService,
    MusicPlayerService,
    QueuePersistenceService,
    StreamTokenService,
    LiveStreamService,

    // 音乐平台 API
    BilibiliCookieService,
    BilibiliWbiService,
    BilibiliMusicApiService,
    NeteaseMusicApiService,

    // 聊天命令
    AdminCommand,
    ClearCommand,
    StreamCommand,

    // WebSocket
    WsHub,
    WsGateway,
    WsBroadcaster,

    // 多实例注入
    {
      provide: 'MUSIC_API_SERVICES',
      useFactory: (netease: NeteaseMusicApiService, bilibili: BilibiliMusicApiService) => [netease, bilibili],
      inject: [NeteaseMusicApiService, BilibiliMusicApiService],
    },
    {
      provide: 'CHAT_COMMANDS',
      useFactory: (admin: AdminCommand, clear: ClearCommand, stream: StreamCommand) => [admin, clear, stream],
      inject: [AdminCommand, ClearCommand, StreamCommand],
    },
  ],
})
export class AppModule {}

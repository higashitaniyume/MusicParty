import { Body, Controller, Headers, HttpCode, HttpException, HttpStatus, Post } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import { ChatService } from '../services/chat.service';
import { MusicPlayerService } from '../services/music-player.service';
import { AuthService } from '../services/auth.service';
import { BilibiliMusicApiService } from '../services/api/bilibili-music-api.service';
import { NeteaseMusicApiService } from '../services/api/netease-music-api.service';
import { LiveStreamService } from '../services/stream/live-stream.service';

/**
 * 管理员控制台 API，对应原 AdminController。
 * 所有操作通过 X-Admin-Password 请求头鉴权（失败返回 HTTP 403）。
 */
@Controller('api/admin')
export class AdminController {
  constructor(
    private readonly musicPlayerService: MusicPlayerService,
    private readonly chatService: ChatService,
    private readonly authService: AuthService,
    private readonly neteaseMusicApiService: NeteaseMusicApiService,
    private readonly bilibiliMusicApiService: BilibiliMusicApiService,
    private readonly liveStreamService: LiveStreamService,
  ) {}

  private isValid(password: string | undefined): boolean {
    return appConfig.adminPassword != null && appConfig.adminPassword === password;
  }

  private checkAdmin(password: string | undefined): void {
    if (!this.isValid(password)) {
      throw new HttpException({ message: 'ACCESS DENIED' }, HttpStatus.FORBIDDEN);
    }
  }

  private badRequest(): never {
    throw new HttpException({ message: 'Bad Request' }, HttpStatus.BAD_REQUEST);
  }

  @HttpCode(200)
  @Post('verify')
  verify(@Body() body: { password?: string }) {
    this.checkAdmin(body.password);
    return { message: 'VERIFIED' };
  }

  @HttpCode(200)
  @Post('lock')
  setLock(@Headers('x-admin-password') password: string | undefined, @Body() body: { type: string; locked: boolean }) {
    this.checkAdmin(password);

    const type = body.type.toUpperCase();
    if (type === 'ALL') {
      this.musicPlayerService.setAllLocks(body.locked);
      return { message: body.locked ? '已开启全频道操作锁定' : '已解除全频道操作锁定' };
    } else {
      this.musicPlayerService.setLock(type, body.locked);
      let desc = type;
      switch (type) {
        case 'PAUSE':
          desc = '暂停控制';
          break;
        case 'SKIP':
          desc = '切歌控制';
          break;
        case 'SHUFFLE':
          desc = '播放模式';
          break;
      }
      return { message: desc + (body.locked ? '已锁定' : '已解锁') };
    }
  }

  @HttpCode(200)
  @Post('player/action')
  playerAction(@Headers('x-admin-password') password: string | undefined, @Body() body: { action: string }) {
    this.checkAdmin(password);

    const action = body.action.toUpperCase();
    let msg: string | null = null;
    switch (action) {
      case 'PAUSE':
        this.musicPlayerService.togglePause('SYSTEM');
        msg = '播放状态已切换';
        break;
      case 'SKIP':
        this.musicPlayerService.skipToNext('SYSTEM');
        msg = '已强制跳过当前歌曲';
        break;
      case 'SHUFFLE':
        this.musicPlayerService.cyclePlayMode('SYSTEM');
        msg = '播放模式已切换';
        break;
      case 'TOGGLE_FAIR_SHUFFLE':
        this.musicPlayerService.toggleFairShuffle('SYSTEM');
        msg = '随机算法已切换';
        break;
      case 'TOGGLE_ALLOW_OFFLINE':
        this.musicPlayerService.toggleAllowOfflineShuffle('SYSTEM');
        msg = '离线成员过滤规则已更新';
        break;
    }

    if (msg == null) this.badRequest();
    return { message: msg };
  }

  @HttpCode(200)
  @Post('room/password')
  setRoomPassword(
    @Headers('x-admin-password') password: string | undefined,
    @Body() body: { password?: string | null },
  ) {
    this.checkAdmin(password);

    const newPwd = body.password == null ? '' : body.password;
    this.authService.forceSetPassword(newPwd);
    this.musicPlayerService.broadcastPasswordChanged();
    return { message: newPwd === '' ? '房间已设为公开访问' : '房间访问密码已更新' };
  }

  @HttpCode(200)
  @Post('room/clear')
  clearData(@Headers('x-admin-password') password: string | undefined, @Body() body: { target: string }) {
    this.checkAdmin(password);

    const target = body.target.toUpperCase();
    if (target === 'CHAT') {
      this.chatService.clearHistoryAndNotify();
      return { message: '聊天历史记录已清空' };
    } else if (target === 'OFFLINE') {
      const count = this.musicPlayerService.clearOfflineSongs();
      return { message: `已清理 ${count} 首离线成员的点播歌曲` };
    } else {
      this.musicPlayerService.clearQueue();
      return { message: '播放队列已全部重置' };
    }
  }

  @HttpCode(200)
  @Post('system/reset')
  resetSystem(@Headers('x-admin-password') password: string | undefined) {
    this.checkAdmin(password);

    this.musicPlayerService.resetSystem();
    return { message: '系统核心已完成全量重置并重启' };
  }

  @HttpCode(200)
  @Post('config/cookie')
  setCookie(
    @Headers('x-admin-password') password: string | undefined,
    @Body() body: { platform: string; value: string },
  ) {
    this.checkAdmin(password);

    if (body.platform.toLowerCase() === 'netease') {
      this.neteaseMusicApiService.updateCookie(body.value);
      return { message: '网易云音乐凭据已更新' };
    } else if (body.platform.toLowerCase() === 'bilibili') {
      this.bilibiliMusicApiService.updateSessdata(body.value);
      return { message: 'Bilibili SessData 已更新' };
    } else {
      this.badRequest();
    }
  }

  @HttpCode(200)
  @Post('room/stream')
  setStream(@Headers('x-admin-password') password: string | undefined, @Body() body: { enabled: boolean }) {
    this.checkAdmin(password);

    this.liveStreamService.setEnabled(body.enabled);
    this.musicPlayerService.broadcastFullPlayerState();
    return { message: body.enabled ? '直播流同步服务已启动' : '直播流同步服务已停止' };
  }

  @HttpCode(200)
  @Post('config/update')
  updateConfig(@Headers('x-admin-password') password: string | undefined, @Body() body: any) {
    this.checkAdmin(password);

    this.musicPlayerService.updateConfig(body);
    return { message: '系统配置已刷新' };
  }

  /** 兼容旧接口（已废弃，返回 410） */
  @HttpCode(200)
  @Post('command')
  handleAdminCommand(@Body() body: { password?: string }) {
    this.checkAdmin(body.password);
    throw new HttpException(
      { message: 'This endpoint is deprecated. Use structured endpoints.' },
      HttpStatus.GONE,
    );
  }
}

import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import { Music, Playlist, UserSearchResult } from '../dto/dto';
import { ApiRequestException } from '../exceptions/api-request.exception';
import { IMusicApiService } from '../services/api/imusic-api.service';

/**
 * 音乐搜索/歌单等公开 API，对应原 ApiController。
 */
@Controller('api')
export class ApiController {
  private readonly apiServiceMap = new Map<string, IMusicApiService>();

  constructor(@Inject('MUSIC_API_SERVICES') apiServices: IMusicApiService[]) {
    for (const service of apiServices) {
      this.apiServiceMap.set(service.getPlatformName(), service);
    }
  }

  @Get('config')
  getConfig(): { authorName: string; backWords: string } {
    return {
      authorName: appConfig.authorName,
      backWords: appConfig.backWords,
    };
  }

  private getService(platform: string): IMusicApiService {
    if (platform.toLowerCase() === 'netease' && !appConfig.netease.enabled) {
      throw new ApiRequestException('网易云音乐源已被禁用');
    }
    if (platform.toLowerCase() === 'bilibili' && !appConfig.bilibili.enabled) {
      throw new ApiRequestException('Bilibili 源已被禁用');
    }

    const service = this.apiServiceMap.get(platform.toLowerCase());
    if (service == null) {
      throw new ApiRequestException(`Platform not supported: ${platform}`);
    }
    return service;
  }

  @Get('search/:platform/:keyword')
  searchMusic(@Param('platform') platform: string, @Param('keyword') keyword: string): Promise<Music[]> {
    return this.getService(platform).searchMusic(keyword);
  }

  @Get('user/playlists/:platform/:userId')
  getUserPlaylists(@Param('platform') platform: string, @Param('userId') userId: string): Promise<Playlist[]> {
    return this.getService(platform).getUserPlaylists(userId);
  }

  @Get('playlist/songs/:platform/:playlistId')
  getPlaylistSongs(
    @Param('platform') platform: string,
    @Param('playlistId') playlistId: string,
    @Query('offset') offset = '0',
    @Query('limit') limit = '20',
  ): Promise<Music[]> {
    return this.getService(platform).getPlaylistMusics(playlistId, Number(offset) || 0, Number(limit) || 20);
  }

  @Get('user/search/:platform/:keyword')
  searchUsers(@Param('platform') platform: string, @Param('keyword') keyword: string): Promise<UserSearchResult[]> {
    return this.getService(platform).searchUsers(keyword);
  }

  @Get('music/lyric/:platform/:musicId')
  getLyric(@Param('platform') platform: string, @Param('musicId') musicId: string): Promise<string> {
    return this.getService(platform).getLyric(musicId);
  }

  // 按音质取播放直链。iOS 无法播放 FLAC 时，前端用 level=higher/standard 拿 mp3 替代
  @Get('music/url/:platform/:musicId')
  async getMusicUrl(
    @Param('platform') platform: string,
    @Param('musicId') musicId: string,
    @Query('level') level?: string,
  ): Promise<{ url: string }> {
    const allowedLevels = ['standard', 'higher', 'exhigh', 'lossless', 'hires'];
    if (level != null && !allowedLevels.includes(level)) {
      throw new ApiRequestException(`Invalid level: ${level}`);
    }
    const playable = await this.getService(platform).getPlayableMusic(musicId, level);
    return { url: playable.url };
  }
}

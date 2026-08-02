import { Injectable, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../../config/app.config';
import { Music, PlayableMusic, Playlist, UserSearchResult } from '../../dto/dto';
import { ApiRequestException } from '../../exceptions/api-request.exception';
import { httpGet } from '../../utils/http';
import { IMusicApiService } from './imusic-api.service';

/**
 * 网易云音乐 API 服务（代理到 NeteaseCloudMusicApi），对应原 NeteaseMusicApiService。
 */
@Injectable()
export class NeteaseMusicApiService implements IMusicApiService, OnModuleInit {
  static readonly PLATFORM = 'netease';

  private readonly baseUrl = appConfig.netease.baseUrl;
  private readonly initialCookieFromConfig = appConfig.netease.cookie;
  private readonly quality = appConfig.netease.quality;
  private currentCookie: string;

  constructor() {
    this.currentCookie = this.initialCookieFromConfig;
  }

  onModuleInit(): void {
    if (!this.hasText(this.currentCookie) || this.currentCookie === 'YOUR_NETEASE_COOKIE_STRING_HERE') {
      // Cookie 为空，被动模式（等待管理员配置）
    }
  }

  private hasText(value: string | null | undefined): boolean {
    return value != null && value !== '';
  }

  private ensureConfigured(): void {
    if (!this.hasText(this.currentCookie) || this.currentCookie === 'YOUR_NETEASE_COOKIE_STRING_HERE') {
      throw new ApiRequestException('尚未配置网易云 Cookie，请联系管理员设置');
    }
  }

  updateCookie(newCookie: string): void {
    this.currentCookie = newCookie;
    // 异步校验
    void this.checkCookie(newCookie).then((isValid) => {
      if (isValid) {
        // cookie 更新并验证成功
      } else {
        // 新 cookie 可能无效
      }
    });
  }

  private async checkCookie(cookie: string): Promise<boolean> {
    try {
      const json = await httpGet(`${this.baseUrl}/user/account?cookie=${encodeURIComponent(cookie)}`, {
        throwOnError: false,
      });
      return json.profile != null;
    } catch (e) {
      return false;
    }
  }

  getPlatformName(): string {
    return NeteaseMusicApiService.PLATFORM;
  }

  private upgradeToHttps(url: string): string {
    if (url != null && url.startsWith('http://')) {
      return url.replace('http://', 'https://');
    }
    return url;
  }

  /**
   * 兼容两种 NeteaseCloudMusicApi 响应格式：
   * - 原版：dt / al.picUrl / ar
   * - api-enhanced：duration / album.picUrl / artists
   */
  private toMusic(song: any): Music {
    const artistNode = song.artists ?? song.ar ?? [];
    const artists = Array.isArray(artistNode)
      ? artistNode.map((a: any) => a.name ?? '')
      : [];
    const album = song.al ?? song.album ?? {};
    return {
      id: String(song.id ?? ''),
      name: song.name ?? '',
      artists,
      duration: Number(song.dt ?? song.duration ?? 0),
      platform: NeteaseMusicApiService.PLATFORM,
      coverUrl: this.upgradeToHttps(album.picUrl ?? album.cover ?? album.coverImgUrl ?? ''),
    };
  }

  private buildUrl(path: string, params: Record<string, string | number>): string {
    const query = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    return `${this.baseUrl}${path}?${query}`;
  }

  private async getJson(path: string, params: Record<string, string | number>, apiName: string): Promise<any> {
    return httpGet(this.buildUrl(path, params), { apiName });
  }

  async searchMusic(keyword: string): Promise<Music[]> {
    this.ensureConfigured();
    const json = await this.getJson('/search', { keywords: keyword, cookie: this.getCookie() }, 'search');
    const musicList: Music[] = [];
    const songs = json.result?.songs;
    if (Array.isArray(songs)) {
      for (const song of songs) {
        musicList.push(this.toMusic(song));
      }
    }
    return musicList;
  }

  async getPlayableMusic(musicId: string, level?: string): Promise<PlayableMusic> {
    this.ensureConfigured();
    const musicDetails = await this.getMusicDetails(musicId);
    const urlJson = await this.getJson(
      '/song/url/v1',
      { id: musicId, level: level ?? this.quality, cookie: this.getCookie() },
      'get song URL',
    );
    const url = urlJson.data?.[0]?.url ?? '';

    return {
      ...musicDetails,
      url: this.upgradeToHttps(url),
      needsProxy: false,
    };
  }

  private async getMusicDetails(musicId: string): Promise<Music> {
    this.ensureConfigured();
    const json = await this.getJson('/song/detail', { ids: musicId, cookie: this.getCookie() }, 'get song detail');
    const song = json.songs?.[0] ?? {};
    return this.toMusic(song);
  }

  async getUserPlaylists(userId: string): Promise<Playlist[]> {
    this.ensureConfigured();
    const json = await this.getJson('/user/playlist', { uid: userId, cookie: this.getCookie() }, 'get user playlists');
    const playlists: Playlist[] = [];
    for (const pl of json.playlist ?? []) {
      playlists.push({
        id: String(pl.id ?? ''),
        name: pl.name ?? '',
        coverImgUrl: this.upgradeToHttps(pl.coverImgUrl ?? ''),
        trackCount: Number(pl.trackCount ?? 0),
        platform: NeteaseMusicApiService.PLATFORM,
      });
    }
    return playlists;
  }

  async getPlaylistMusics(playlistId: string, offset: number, limit: number): Promise<Music[]> {
    this.ensureConfigured();
    const json = await this.getJson(
      '/playlist/track/all',
      { id: playlistId, limit, offset, cookie: this.getCookie() },
      'get playlist tracks',
    );
    const musicList: Music[] = [];
    for (const song of json.songs ?? []) {
      musicList.push(this.toMusic(song));
    }
    return musicList;
  }

  async searchUsers(keyword: string): Promise<UserSearchResult[]> {
    this.ensureConfigured();
    // type=1002 表示搜索用户
    const json = await this.getJson('/search', { keywords: keyword, type: 1002, cookie: this.getCookie() }, 'search users');
    const users: UserSearchResult[] = [];
    const profiles = json.result?.userprofiles;
    if (Array.isArray(profiles)) {
      for (const u of profiles) {
        users.push({
          id: String(u.userId ?? ''),
          name: u.nickname ?? '',
          avatarUrl: this.upgradeToHttps(u.avatarUrl ?? ''),
          platform: NeteaseMusicApiService.PLATFORM,
        });
      }
    }
    return users;
  }

  async getLyric(musicId: string): Promise<string> {
    this.ensureConfigured();
    try {
      const json = await this.getJson('/lyric', { id: musicId }, 'lyric');
      if (json.lrc?.lyric != null) {
        return json.lrc.lyric;
      }
      return '';
    } catch (e) {
      return '';
    }
  }

  private getCookie(): string {
    return this.currentCookie != null ? this.currentCookie : '';
  }
}

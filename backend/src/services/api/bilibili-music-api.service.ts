import { Injectable } from '@nestjs/common';
import { appConfig } from '../../config/app.config';
import { Music, PlayableMusic, Playlist, UserSearchResult } from '../../dto/dto';
import { ApiRequestException } from '../../exceptions/api-request.exception';
import { CacheStatus } from '../../enums/enums';
import { LocalCacheService } from '../local-cache.service';
import { BilibiliWbiService } from './bilibili-wbi.service';
import * as BilibiliApiUtils from './bilibili-api.utils';
import { httpGet } from '../../utils/http';
import { IMusicApiService } from './imusic-api.service';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * B 站音乐 API 服务，对应原 BilibiliMusicApiService。
 * 支持 WBI 签名、DASH 音频解析、本地缓存预下载。
 */
@Injectable()
export class BilibiliMusicApiService implements IMusicApiService {
  static readonly PLATFORM = 'bilibili';

  private readonly baseUrl = appConfig.bilibili.baseUrl;
  private sessdata = appConfig.bilibili.sessdata;

  constructor(
    private readonly localCacheService: LocalCacheService,
    private readonly wbiService: BilibiliWbiService,
  ) {}

  private ensureConfigured(): void {
    if (this.sessdata == null || this.sessdata === '') {
      throw new ApiRequestException('尚未配置 Bilibili SESSDATA，请联系管理员设置');
    }
  }

  updateSessdata(newSessdata: string): void {
    this.sessdata = newSessdata;
    this.wbiService.updateSessdata(newSessdata);
  }

  getPlatformName(): string {
    return BilibiliMusicApiService.PLATFORM;
  }

  private buildRequestHeaders(referer?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Cookie: `SESSDATA=${this.sessdata}`,
      'User-Agent': UA,
      Referer: referer ?? 'https://www.bilibili.com/',
      // B 站风控要求完整浏览器请求头，否则 playurl 等接口返回 412
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Origin: 'https://www.bilibili.com',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-site',
    };
    return headers;
  }

  /**
   * 将签名参数构建为完整 URL 查询串。
   * 注意：query string 必须与 w_rid 计算时使用的编码完全一致（单次编码，不做二次编码）。
   */
  private buildSignedUrl(path: string, signedParams: Map<string, string>): string {
    const query = [...signedParams.entries()]
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    return `${this.baseUrl}${path}?${query}`;
  }

  /** 检测 WBI 潜在错误码（-403 签名失效 / -400 参数错误） */
  private isWbiError(code: number): boolean {
    return code === -403 || code === -400;
  }

  /** 带 WBI 重试的 GET：签名异常时刷新密钥重试一次 */
  private async getWithWbiRetry(
    path: string,
    params: Record<string, string>,
    referer: string,
  ): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const signedParams = await this.wbiService.signParams(params);
      const url = this.buildSignedUrl(path, signedParams);
      const json = await httpGet(url, {
        headers: this.buildRequestHeaders(referer),
        throwOnError: false,
      });
      if (this.isWbiError(json.code)) {
        console.warn(`[BILIBILI] WBI error on ${path}: code=${json.code} (attempt ${attempt + 1})`);
        if (attempt === 0) {
          this.wbiService.invalidateCache(); // 清除缓存，刷新密钥后重试
          continue;
        }
        throw new ApiRequestException(`WBI signature invalid, code: ${json.code}`);
      }
      if (json.code !== 0) {
        console.warn(`[BILIBILI] ${path} returned code=${json.code} message=${json.message ?? ''}`);
      }
      return json;
    }
    throw new ApiRequestException('WBI retry exhausted');
  }

  async searchMusic(keyword: string): Promise<Music[]> {
    this.ensureConfigured();
    try {
      const json = await this.getWithWbiRetry(
        '/x/web-interface/wbi/search/type',
        { search_type: 'video', keyword, page: '1', page_size: '20' },
        'https://www.bilibili.com/',
      );

      // 其他常规错误，不重试，直接返回空列表
      if (json.code !== 0) {
        return [];
      }

      const musicList: Music[] = [];
      const results = json.data?.result;
      if (Array.isArray(results)) {
        for (const video of results) {
          // 清洗标题中的 <em class="keyword">xxx</em> 标签
          const rawTitle = video.title ?? '';
          const cleanTitle = rawTitle.replace(/<[^>]*>/g, '');

          const durationMs = BilibiliApiUtils.durationToMillis(video.duration);

          // 获取图片，确保有 https
          let picUrl = video.pic ?? '';
          if (!picUrl.startsWith('http')) {
            picUrl = 'https:' + picUrl;
          }

          musicList.push({
            id: video.bvid ?? '',
            name: cleanTitle,
            artists: [video.author ?? ''],
            duration: durationMs,
            platform: BilibiliMusicApiService.PLATFORM,
            coverUrl: picUrl,
          });
        }
      }
      return musicList;
    } catch (e) {
      if (e instanceof ApiRequestException) {
        // 重试后仍然签名失败，降级为空列表
        return [];
      }
      throw e;
    }
  }

  prefetchMusic(bvid: string): void {
    this.ensureConfigured();
    // 检查缓存状态，如果已经下载或正在下载，直接返回
    const status = this.localCacheService.getStatus(bvid);
    if (status === CacheStatus.COMPLETED || status === CacheStatus.DOWNLOADING) {
      return;
    }

    // 复用解析逻辑，获取 DASH 音频流地址
    const urlProvider = async (): Promise<string> => this.resolveDashAudioUrl(bvid);

    // 准备请求头（防盗链）
    const headers = {
      Referer: `https://www.bilibili.com/video/${bvid}`,
      'User-Agent': UA,
    };

    // 提交异步下载任务（.m4a 是 B 站 dash 音频的常用格式）
    this.localCacheService.submitDownload(bvid, urlProvider, headers, '.m4a');
  }

  async getPlayableMusic(bvid: string): Promise<PlayableMusic> {
    this.ensureConfigured();
    // 1. 检查本地缓存
    const localUrl = this.localCacheService.getLocalUrl(bvid);

    // 2. 获取视频详情（用于元数据）
    const music = await BilibiliApiUtils.getVideoDetails(bvid, this.baseUrl, this.sessdata);

    if (localUrl != null) {
      // 本地存在：直接返回静态资源路径，needsProxy = false
      return { ...music, url: localUrl, needsProxy: false };
    } else {
      // 本地没有（下载失败或还没下载完就被强制切歌）：触发一次预加载
      this.prefetchMusic(bvid);

      // 即使在下载中，也返回元数据，但 URL 设为特殊值
      return { ...music, url: 'PENDING_DOWNLOAD', needsProxy: false };
    }
  }

  private async resolveDashAudioUrl(bvid: string): Promise<string> {
    const cid = await BilibiliApiUtils.getVideoCid(bvid, this.baseUrl, this.sessdata);

    const json = await this.getWithWbiRetry(
      '/x/player/wbi/playurl',
      { bvid, cid, fnval: '16' }, // fnval=16 表示 DASH
      `https://www.bilibili.com/video/${bvid}`,
    );

    if (json.code !== 0) {
      throw new ApiRequestException(`Bilibili API Error, code: ${json.code}`);
    }
    const audioStreams = json.data?.dash?.audio;
    if (audioStreams == null) {
      throw new ApiRequestException('No DASH audio found');
    }

    // 选择音质最高的流（id 最大）
    let best: any = null;
    for (const a of audioStreams) {
      if (best == null || Number(a.id ?? 0) > Number(best.id ?? 0)) {
        best = a;
      }
    }
    if (best == null || !best.baseUrl) {
      throw new ApiRequestException('No audio url found in json');
    }
    return best.baseUrl;
  }

  async getUserPlaylists(userId: string): Promise<Playlist[]> {
    this.ensureConfigured();
    // API: /x/v3/fav/folder/created/list-all，参数 up_mid（获取所有类型的收藏夹）
    const uri = `${this.baseUrl}/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(userId)}`;

    const json = await httpGet(uri, {
      headers: this.buildRequestHeaders(),
      throwOnError: false,
    });

    if (json.code !== 0) {
      // 隐私设置或用户不存在时返回空列表而非报错
      return [];
    }

    const playlists: Playlist[] = [];
    const list = json.data?.list;
    if (Array.isArray(list)) {
      for (const fav of list) {
        // 过滤掉媒体数为 0 的空收藏夹
        const count = Number(fav.media_count ?? 0);
        if (count > 0) {
          playlists.push({
            id: String(fav.id ?? ''),
            name: fav.title ?? '',
            coverImgUrl: fav.cover ?? '',
            trackCount: count,
            platform: BilibiliMusicApiService.PLATFORM,
          });
        }
      }
    }
    return playlists;
  }

  async getPlaylistMusics(playlistId: string, offset: number, limit: number): Promise<Music[]> {
    this.ensureConfigured();
    const safeLimit = Math.min(limit, 20);
    const pageNumber = Math.floor(offset / safeLimit) + 1;

    // API: /x/v3/fav/resource/list，参数 media_id / ps / pn
    const uri =
      `${this.baseUrl}/x/v3/fav/resource/list` +
      `?media_id=${encodeURIComponent(playlistId)}&ps=${safeLimit}&pn=${pageNumber}`;

    const json = await httpGet(uri, {
      headers: this.buildRequestHeaders(),
      throwOnError: false,
    });

    const musicList: Music[] = [];
    const code = json.code ?? 0;
    if (code !== 0) {
      // -404 通常表示空页或没有权限，视为正常结束
      return musicList;
    }

    const medias = json.data?.medias;
    // 注意：如果是空文件夹，medias 可能是 null
    if (Array.isArray(medias)) {
      for (const media of medias) {
        const title = media.title ?? '';
        // 过滤失效视频
        if (title === '已失效视频') {
          musicList.push({
            id: 'INVALID_SKIP', // 特殊 ID
            name: '已失效视频',
            artists: ['Unknown'],
            duration: 0,
            platform: BilibiliMusicApiService.PLATFORM,
            coverUrl: '',
          });
          continue;
        }

        musicList.push({
          id: media.bvid ?? '',
          name: title,
          artists: [media.upper?.name ?? ''],
          duration: Number(media.duration ?? 0) * 1000,
          platform: BilibiliMusicApiService.PLATFORM,
          coverUrl: media.cover ?? '',
        });
      }
    }
    return musicList;
  }

  async searchUsers(keyword: string): Promise<UserSearchResult[]> {
    this.ensureConfigured();
    const json = await this.getWithWbiRetry(
      '/x/web-interface/wbi/search/type',
      { search_type: 'bili_user', keyword },
      'https://www.bilibili.com/',
    );

    const users: UserSearchResult[] = [];
    if (json.code !== 0) {
      return users;
    }

    const results = json.data?.result;
    if (Array.isArray(results)) {
      for (const u of results) {
        let pic = u.upic ?? '';
        if (!pic.startsWith('http')) {
          pic = 'https:' + pic;
        }
        users.push({
          id: String(u.mid ?? ''),
          name: u.uname ?? '',
          avatarUrl: pic,
          platform: BilibiliMusicApiService.PLATFORM,
        });
      }
    }
    return users;
  }

  async getLyric(musicId: string): Promise<string> {
    return ''; // B 站暂时不支持歌词
  }
}

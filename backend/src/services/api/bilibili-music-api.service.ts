import { Injectable } from '@nestjs/common';
import { appConfig } from '../../config/app.config';
import { Music, PlayableMusic, Playlist, UserSearchResult } from '../../dto/dto';
import { ApiRequestException } from '../../exceptions/api-request.exception';
import { CacheStatus } from '../../enums/enums';
import { LocalCacheService, DownloadSource } from '../local-cache.service';
import { BilibiliWbiService } from './bilibili-wbi.service';
import { BilibiliCookieService } from './bilibili-cookie.service';
import * as BilibiliApiUtils from './bilibili-api.utils';
import { httpGet } from '../../utils/http';
import { IMusicApiService } from './imusic-api.service';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** WBI 签名异常：触发密钥刷新重试；区别于风控等业务错误（ApiRequestException） */
class WbiSignatureException extends Error {}

/**
 * B 站音乐 API 服务，对应原 BilibiliMusicApiService。
 * 支持 WBI 签名、DASH 音频解析、html5 MP4 兜底、本地缓存预下载。
 */
@Injectable()
export class BilibiliMusicApiService implements IMusicApiService {
  static readonly PLATFORM = 'bilibili';

  private readonly baseUrl = appConfig.bilibili.baseUrl;

  /**
   * 音质优先档位（B站音频 id）：30251=Hi-Res无损 / 30250=杜比全景声 / 30280=192K / 30232=132K / 30216=64K。
   * 采用"最佳可用"：响应里只包含账号可访问的流——大会员账号会出现 30250/30251（自动取最高），
   * 普通账号只有 30280/30232/30216（取 192K），不会选到无权访问的流。
   */
  private static readonly PREFERRED_AUDIO_IDS = [30251, 30250, 30280, 30232, 30216];

  constructor(
    private readonly localCacheService: LocalCacheService,
    private readonly wbiService: BilibiliWbiService,
    private readonly cookieService: BilibiliCookieService,
  ) {}

  private ensureConfigured(): void {
    if (!this.cookieService.hasCookie()) {
      // 与网易云一致：Cookie 为可选，缺失仅导致 B站源不可用，不影响其他音乐源
      throw new ApiRequestException('尚未配置 Bilibili Cookie，B站源不可用（不影响其他音乐源）');
    }
  }

  updateCookie(newCookie: string): void {
    this.cookieService.updateCookie(newCookie);
    this.wbiService.invalidateCache(); // Cookie 变化后 WBI key 可能也需要刷新
    console.log('[BILIBILI] API Service cookie updated.');
  }

  getPlatformName(): string {
    return BilibiliMusicApiService.PLATFORM;
  }

  /** 构建带完整 Cookie（含设备指纹 buvid3/buvid4、bili_ticket）的请求头 */
  private async buildRequestHeaders(referer?: string): Promise<Record<string, string>> {
    const cookie = await this.cookieService.getCookieHeader();
    return {
      Cookie: cookie,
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

  /** 带 WBI 重试的 GET：签名异常时刷新密钥重试一次；-412 风控直接抛错 */
  private async getWithWbiRetry(
    path: string,
    params: Record<string, string>,
    referer: string,
  ): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const signedParams = await this.wbiService.signParams(params);
      const url = this.buildSignedUrl(path, signedParams);
      const json = await httpGet(url, {
        headers: await this.buildRequestHeaders(referer),
        throwOnError: false,
      });
      // -412 请求被拦截（IP 被风控或 Cookie 凭据不足）
      if (json.code === -412) {
        throw new ApiRequestException('请求被B站风控拦截(IP受限或凭据不足)，请稍后重试');
      }
      // -403: 访问权限不足 (可能是签名挂了)；-400: 请求错误 (可能是参数/签名校验不过)
      if (json.code === -403 || json.code === -400) {
        console.warn(`[BILIBILI] WBI error on ${path}: code=${json.code} (attempt ${attempt + 1})`);
        if (attempt === 0) {
          this.wbiService.invalidateCache(); // 清除缓存，刷新密钥后重试
          continue;
        }
        throw new WbiSignatureException(`WBI signature invalid, code: ${json.code}`);
      }
      if (json.code !== 0) {
        console.warn(`[BILIBILI] ${path} returned code=${json.code} message=${json.message ?? ''}`);
      }
      return json;
    }
    throw new WbiSignatureException('WBI retry exhausted');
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
      if (e instanceof WbiSignatureException) {
        // 重试后仍然签名失败，降级为空列表
        console.error(`[BILIBILI] search failed after retry: ${e.message}`);
        return [];
      }
      throw e; // 风控（-412）等业务错误继续传播
    }
  }

  prefetchMusic(bvid: string): void {
    this.ensureConfigured();
    // 检查缓存状态，如果已经下载或正在下载，直接返回
    const status = this.localCacheService.getStatus(bvid);
    if (status === CacheStatus.COMPLETED || status === CacheStatus.DOWNLOADING) {
      return;
    }

    // 下载目标：DASH 音频优先；若 playurl 被 B站挑战拦截，退化为 html5 MP4
    const sourceProvider = async (): Promise<DownloadSource> => this.resolveDownloadTarget(bvid);

    // 准备请求头 (防盗链)：CDN 下载只需 Referer + UA，无需 Cookie。
    const headers = {
      Referer: `https://www.bilibili.com/video/${bvid}`,
      'User-Agent': UA,
    };

    this.localCacheService.submitDownload(bvid, sourceProvider, headers);
  }

  async getPlayableMusic(bvid: string): Promise<PlayableMusic> {
    this.ensureConfigured();
    // 1. 检查本地缓存
    const localUrl = this.localCacheService.getLocalUrl(bvid);

    if (localUrl != null) {
      // 2. 本地存在：直接返回静态资源路径，needsProxy = false
      const cookie = await this.cookieService.getCookieHeader();
      const music = await BilibiliApiUtils.getVideoDetails(bvid, this.baseUrl, cookie);
      return { ...music, url: localUrl, needsProxy: false };
    }

    // 3. 本地没有缓存（可能是下载失败，或者还没下载完就被强制切歌）
    const status = this.localCacheService.getStatus(bvid);

    // 🟢 兜底：下载已失败时，改走 html5 直连 MP4（无 referer 鉴权，前端 <audio> 可直接播放）。
    //    同时后台重试一次下载，以便修复本地缓存。
    if (status === CacheStatus.FAILED) {
      console.warn(`[BILIBILI] download failed for ${bvid}, falling back to html5 direct MP4.`);
      this.prefetchMusic(bvid); // 后台重试修复缓存，不阻塞播放
      try {
        // 一次 /view 同时取 cid + 元数据，再解析 html5 直链
        const cookie = await this.cookieService.getCookieHeader();
        const info = await BilibiliApiUtils.getVideoInfo(bvid, this.baseUrl, cookie);
        const url = await this.resolveHtml5Mp4Url(bvid, info.cid);
        return { ...info.music, url, needsProxy: false };
      } catch (e) {
        // 兜底失败抛错让播放器跳过该曲
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[BILIBILI] html5 fallback failed for ${bvid}: ${msg}`);
        throw new ApiRequestException(`B站资源获取失败，无法播放：${bvid}`);
      }
    }

    // 4. 未下载/下载中：触发一次预加载（如果任务不存在的话）
    this.prefetchMusic(bvid);

    // 即使在下载中，也返回元数据，但 URL 设为特殊值
    // 这样 MusicPlayerService.enqueue 就能拿到名字、封面等信息成功入队
    const cookie = await this.cookieService.getCookieHeader();
    const music = await BilibiliApiUtils.getVideoDetails(bvid, this.baseUrl, cookie);
    return { ...music, url: 'PENDING_DOWNLOAD', needsProxy: false };
  }

  /**
   * 兜底方案：通过旧 playurl 接口获取 html5 直连 MP4 地址。
   *
   * 与 DASH 方案的区别：platform=html5 返回的 MP4 流无 referer 鉴权，
   * 前端 <audio> 元素可直接播放，无需服务器中转下载；且旧端点无需 WBI 签名。
   * try_look=1 可免登录取到 480P/720P 档位。
   */
  private async resolveHtml5Mp4Url(bvid: string, cid: string): Promise<string> {
    const uri =
      `${this.baseUrl}/x/player/playurl` +
      `?bvid=${bvid}&cid=${cid}` +
      `&fnval=1&platform=html5&high_quality=1&qn=32&try_look=1`; // MP4 / 移动端HTML5 / 1080P / 480P（体积音质折中）/ 免登录高画质

    const json = await httpGet(uri, {
      headers: await this.buildRequestHeaders(`https://www.bilibili.com/video/${bvid}`),
      throwOnError: false,
    });

    if (json.code !== 0) {
      throw new ApiRequestException(`Bilibili html5 playurl failed, code: ${json.code}`);
    }
    const durl = json.data?.durl;
    if (!Array.isArray(durl) || durl.length === 0) {
      throw new ApiRequestException('No MP4 stream in html5 playurl response');
    }
    const url = durl[0].url ?? '';
    if (url === '') {
      throw new ApiRequestException('Empty MP4 url');
    }
    return url;
  }

  /**
   * 解析 DASH 音频直链。
   * 使用旧端点 /x/player/playurl（非 WBI）而非 /x/player/wbi/playurl：
   * 后者对自动化/爬虫 IP 有 HTTP 412 反爬挑战（返回 HTML），纯 HTTP 客户端无法通过；
   * 旧端点不受该挑战，且 fnval=16 即可返回完整 DASH 音频流（普通账号含 30280 192K，大会员账号含 30250/30251）。
   */
  private async resolveDashAudioUrl(bvid: string, cid: string): Promise<string> {
    const uri = `${this.baseUrl}/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=16`; // fnval=16 表示 DASH

    const json = await httpGet(uri, {
      headers: await this.buildRequestHeaders(`https://www.bilibili.com/video/${bvid}`),
      throwOnError: false,
    });

    if (json.code !== 0) {
      throw new ApiRequestException(`Bilibili playurl failed, code: ${json.code}`);
    }
    const audioStreams = json.data?.dash?.audio;
    if (audioStreams == null || audioStreams.length === 0) {
      throw new ApiRequestException('No DASH audio found');
    }

    const url = BilibiliMusicApiService.pickBestAudioUrl(audioStreams);
    if (url == null) {
      throw new ApiRequestException('No audio url found in json');
    }
    return url;
  }

  /**
   * 下载目标解析：优先 DASH 音频（体积小、音质高）。
   * 当 playurl 被 B站风控拦截时，退化为 html5 MP4（免 WBI、无 referer 鉴权，稳定可取），
   * 保证本地缓存仍能填满。
   */
  private async resolveDownloadTarget(bvid: string): Promise<DownloadSource> {
    const cookie = await this.cookieService.getCookieHeader();
    const info = await BilibiliApiUtils.getVideoInfo(bvid, this.baseUrl, cookie);
    try {
      const url = await this.resolveDashAudioUrl(bvid, info.cid);
      return { url, extension: '.m4a' };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[BILIBILI] DASH audio resolution failed for ${bvid}, falling back to html5 MP4 download: ${msg}`);
      const url = await this.resolveHtml5Mp4Url(bvid, info.cid);
      return { url, extension: '.mp4' };
    }
  }

  /**
   * 选择最稳的音频流：优先固定档位 192K/132K/64K，兜底取 id 最大。
   */
  private static pickBestAudioUrl(audioStreams: any[]): string | null {
    for (const prefId of BilibiliMusicApiService.PREFERRED_AUDIO_IDS) {
      for (const a of audioStreams) {
        if (Number(a.id ?? 0) === prefId) {
          return a.baseUrl ?? null;
        }
      }
    }
    let best: any = null;
    let bestId = -1;
    for (const a of audioStreams) {
      const id = Number(a.id ?? 0);
      if (id > bestId) {
        bestId = id;
        best = a;
      }
    }
    return best?.baseUrl ?? null;
  }

  async getUserPlaylists(userId: string): Promise<Playlist[]> {
    this.ensureConfigured();
    // API: /x/v3/fav/folder/created/list-all，参数 up_mid（获取所有类型的收藏夹）
    const uri = `${this.baseUrl}/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(userId)}`;

    const json = await httpGet(uri, {
      headers: await this.buildRequestHeaders(),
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
      headers: await this.buildRequestHeaders(),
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
    // 与 searchMusic 一致：-412 风控拦截已在 getWithWbiRetry 抛错，此处仅处理常规错误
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

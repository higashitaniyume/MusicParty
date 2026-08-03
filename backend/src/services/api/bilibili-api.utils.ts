import { Music } from '../../dto/dto';
import { ApiRequestException } from '../../exceptions/api-request.exception';
import { httpGet } from '../../utils/http';

/**
 * B 站 API 通用工具，对应原 BilibiliApiUtils。
 */
export interface BilibiliVideoInfo {
  cid: string;
  music: Music;
}

export function durationToMillis(durationStr: string | null | undefined): number {
  if (durationStr == null || durationStr === '') return 0;
  const parts = durationStr.split(':');
  let millis = 0;
  try {
    if (parts.length === 2) millis = (Number(parts[0]) * 60 + Number(parts[1])) * 1000;
    else if (parts.length === 3) millis = (Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])) * 1000;
  } catch (e) {
    return 0;
  }
  return millis;
}

/**
 * @param cookie 完整 Cookie 头（含 SESSDATA、buvid3、bili_ticket 等）
 */
function buildRequest(uri: string, cookie: string): { headers: Record<string, string> } {
  return {
    headers: {
      Cookie: cookie,
      Referer: 'https://www.bilibili.com/',
      // B 站风控要求完整浏览器请求头，否则接口返回 412
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Origin: 'https://www.bilibili.com',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-site',
    },
  };
}

export async function getVideoCid(
  bvid: string,
  baseUrl: string,
  cookie: string,
): Promise<string> {
  const info = await getVideoInfo(bvid, baseUrl, cookie);
  return info.cid;
}

export async function getVideoDetails(
  bvid: string,
  baseUrl: string,
  cookie: string,
): Promise<Music> {
  const info = await getVideoInfo(bvid, baseUrl, cookie);
  return info.music;
}

/** 核心方法：一次请求获取 CID 和视频详情 */
export async function getVideoInfo(
  bvid: string,
  baseUrl: string,
  cookie: string,
): Promise<BilibiliVideoInfo> {
  const json = await httpGet(`${baseUrl}/x/web-interface/view?bvid=${bvid}`, buildRequest(bvid, cookie));

  if (json.code !== 0) {
    throw new ApiRequestException(`Could not get Bilibili video info: ${json.message ?? ''}`);
  }
  const data = json.data ?? {};
  const cid = String(data.cid ?? '');
  const durationMs = Number(data.duration ?? 0) * 1000;

  const music: Music = {
    id: bvid,
    name: data.title ?? '',
    artists: [data.owner?.name ?? ''],
    duration: durationMs,
    platform: 'bilibili',
    coverUrl: data.pic ?? '',
  };

  return { cid, music };
}

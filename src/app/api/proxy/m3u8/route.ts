/* eslint-disable no-console,@typescript-eslint/no-explicit-any */

import { NextResponse } from "next/server";

import { getConfig } from "@/lib/config";
import { getBaseUrl, resolveUrl } from "@/lib/live";

export const runtime = 'nodejs';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');
  const allowCORS = searchParams.get('allowCORS') === 'true';
  const source = searchParams.get('moontv-source');
  if (!url) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400 });
  }

  const config = await getConfig();
  const liveSource = source
    ? config.LiveConfig?.find((s: any) => s.key === source)
    : undefined;
  // 直播源会带 moontv-source；点播（影视）不带，用通用 UA 即可
  const ua = liveSource?.ua || 'AptvPlayer/1.4.10';

  let response: Response | null = null;
  let responseUsed = false;

  try {
    const decodedUrl = url;
    response = await fetch(decodedUrl, {
      cache: 'no-cache',
      redirect: 'follow',
      credentials: 'same-origin',
      headers: {
        'User-Agent': ua,
      },
    });

    if (!response.ok) {
      return NextResponse.json({ error: 'Failed to fetch m3u8' }, { status: 500 });
    }

    const contentType = response.headers.get('Content-Type') || '';
    // rewrite m3u8
    if (contentType.toLowerCase().includes('mpegurl') || contentType.toLowerCase().includes('octet-stream')) {
      // 获取最终的响应URL（处理重定向后的URL）
      const finalUrl = response.url;
      const m3u8Content = await response.text();
      responseUsed = true; // 标记 response 已被使用

      // 使用最终的响应URL作为baseUrl，而不是原始的请求URL
      const baseUrl = getBaseUrl(finalUrl);

      // 剥掉片头广告段（广告与正片之间用 #EXT-X-DISCONTINUITY 分隔，
      // 播放器切到正片时密钥方式变化容易断，表现为广告播完就从头重播、正片出不来）
      const strippedContent = stripInsertedAds(m3u8Content);

      // 重写 M3U8 内容
      const modifiedContent = rewriteM3U8Content(strippedContent, baseUrl, allowCORS);

      const headers = new Headers();
      headers.set('Content-Type', contentType);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Content-Type, Range, Origin, Accept');
      // 点播 m3u8 内容稳定，交给 Vercel CDN 边缘缓存（免去每次唤醒函数 + 绕海外节点）；
      // 直播源的播放列表是滚动的，必须不缓存
      if (liveSource) {
        headers.set('Cache-Control', 'no-cache');
      } else {
        headers.set('Cache-Control', 'public, max-age=300, s-maxage=300');
        headers.set('CDN-Cache-Control', 'public, s-maxage=300');
        headers.set('Vercel-CDN-Cache-Control', 'public, s-maxage=300');
      }
      headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range');
      return new Response(modifiedContent, { headers });
    }
    // just proxy
    const headers = new Headers();
    headers.set('Content-Type', response.headers.get('Content-Type') || 'application/vnd.apple.mpegurl');
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Range, Origin, Accept');
    headers.set('Cache-Control',
      liveSource ? 'no-cache' : 'public, max-age=300, s-maxage=300');
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range');

    // 直接返回视频流
    return new Response(response.body, {
      status: 200,
      headers,
    });
  } catch (error) {
    return NextResponse.json({ error: 'Failed to fetch m3u8' }, { status: 500 });
  } finally {
    // 确保 response 被正确关闭以释放资源
    if (response && !responseUsed) {
      try {
        response.body?.cancel();
      } catch (error) {
        // 忽略关闭时的错误
        console.warn('Failed to close response body:', error);
      }
    }
  }
}

/**
 * 去掉 HLS 里的插播广告段。
 *
 * 部分采集源把「广告段（不加密，另一路片源）+ #EXT-X-DISCONTINUITY + 正片（AES-128 加密）」
 * 拼在同一个 media playlist 里。实测一个成人片结构是：
 *   0-26s 广告(明文) | 26-2123s 正片(密) | 2123-2149s 中插广告(明文,另一个片源) | 2149-3660s 正片(密)
 * 播放器每次跨越 DISCONTINUITY 换密钥都容易失败，失败后时间轴错乱 ——
 * 表现为「播到广告位置往回倒、要手动拖过去」，或片头广告播完从头重播。
 *
 * 所以不能只剥片头：凡是「短(<=90s)且与相邻正片不是同一路片源、或明文夹在加密中间」的整段都剥掉。
 * 阈值 90s 是安全线：真正的正片段不会有这么短又被 DISCONTINUITY 隔开的情况。
 */
type HlsChunk = {
  disc: boolean;
  key: string | null;
  segs: string[][]; // [EXTINF 行, URI 行]
  dur: number;
  dir: string; // 首段 URI 的目录，用来判断是不是另一路片源
  method: string; // NONE / AES-128 / ''
};

const AD_MAX_SECONDS = 90;

function parseDir(uri: string): string {
  const u = uri.split('?')[0];
  const i = u.lastIndexOf('/');
  return i > 0 ? u.slice(0, i) : u;
}

function splitHlsChunks(lines: string[]): HlsChunk[] {
  const chunks: HlsChunk[] = [];
  let cur: HlsChunk = {
    disc: false,
    key: null,
    segs: [],
    dur: 0,
    dir: '',
    method: '',
  };
  let pendingExtinf: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      chunks.push(cur);
      cur = { disc: true, key: null, segs: [], dur: 0, dir: '', method: cur.method };
      pendingExtinf = null;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      cur.key = raw;
      const m = line.match(/METHOD=([A-Z0-9-]+)/);
      cur.method = m ? m[1] : '';
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      pendingExtinf = raw;
      continue;
    }
    if (line && !line.startsWith('#')) {
      const durMatch = pendingExtinf?.match(/#EXTINF:([\d.]+)/);
      const dur = durMatch ? parseFloat(durMatch[1]) : 0;
      cur.dur += dur;
      if (!cur.dir) cur.dir = parseDir(line);
      cur.segs.push([pendingExtinf ?? `#EXTINF:${dur},`, raw]);
      pendingExtinf = null;
    }
  }
  chunks.push(cur);
  return chunks.filter((c) => c.segs.length > 0);
}

function stripInsertedAds(content: string): string {
  if (content.indexOf('#EXT-X-DISCONTINUITY') < 0) {
    return content;
  }
  const lines = content.split('\n');
  const chunks = splitHlsChunks(lines);
  if (chunks.length < 2) {
    return content;
  }

  // 标出广告块。三条硬条件，任一不满足就不碰（宁可放过广告，也不能误删正片）：
  //   A. 短：<=90s
  //   B. 换了片源：目录与前后都不同（正片不会这样）
  //   C. 加密方式与相邻块不一致：明文夹在 AES 之间，或反过来
  const isAd = chunks.map((c, i) => {
    if (c.dur <= 0 || c.dur > AD_MAX_SECONDS) return false;
    const prev = chunks[i - 1];
    const next = chunks[i + 1];
    // 必须至少有一侧邻块可对照
    if (!prev && !next) return false;
    const aes = c.method.startsWith('AES');
    const prevAes = prev ? prev.method.startsWith('AES') : false;
    const nextAes = next ? next.method.startsWith('AES') : false;
    // 片头/片尾广告：只缺一侧邻块，规则是「短 + 换了片源 + 加密方式与邻块不同」
    if (!prev || !next) {
      const nb = (prev || next)!;
      const sameCrypt = nb.method.startsWith('AES') === aes;
      return nb.dir !== c.dir && !sameCrypt;
    }
    const switchedSource = prev.dir !== c.dir && next.dir !== c.dir;
    const cryptoMismatch = prevAes !== aes || nextAes !== aes;
    return switchedSource || cryptoMismatch;
  });

  // 不能把整片剥空
  if (isAd.every((x) => x)) {
    return content;
  }
  const kept = chunks.filter((c, i) => !isAd[i]);
  if (kept.length === chunks.length) {
    return content;
  }

  // 重建：保留原始文件头（EXTM3U / VERSION / TARGETDURATION / PLAYLIST-TYPE / MEDIA-SEQUENCE）
  const head: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('#EXT-X-DISCONTINUITY') || t.startsWith('#EXTINF:')) break;
    if (t && !t.startsWith('#EXT-X-KEY:')) head.push(t);
  }
  const out: string[] = head.length ? head : ['#EXTM3U'];

  // 关键：剥掉广告后必须「无缝」。
  // 1) 相邻块之间的 DISCONTINUITY 只在密钥方式或片源目录真的变了时才写；
  //    纯广告造成的分隔一律抹掉，否则播放器重置时间轴 → 进度条跳变、定位不准。
  // 2) 块之间补齐密钥行：块可能靠继承，自己没有 EXT-X-KEY。
  let lastKeyLine: string | null = null;
  for (let i = 0; i < kept.length; i++) {
    const c = kept[i];
    const prev = i > 0 ? kept[i - 1] : null;
    if (prev !== null) {
      const aes = c.method.startsWith('AES');
      const prevAes = prev.method.startsWith('AES');
      const keyChanged = prev.method !== c.method && !(aes && prevAes);
      const dirChanged = prev.dir !== c.dir;
      if (keyChanged || dirChanged) out.push('#EXT-X-DISCONTINUITY');
    }
    const keyLine: string | null = c.key ?? (c.method.startsWith('AES') ? lastKeyLine : null);
    if (keyLine) {
      out.push(keyLine);
      lastKeyLine = keyLine;
    }
    for (const s of c.segs) {
      out.push(s[0]);
      out.push(s[1]);
    }
  }
  // 结尾补换行，缺了会让部分播放器解析最后一段失败
  return out.join('\n') + '\n';
}

function rewriteM3U8Content(content: string, baseUrl: string, allowCORS: boolean) {
  // 使用站内相对路径，播放列表中的地址会相对于播放列表自身的 URL 解析。
  // 这样既不依赖可伪造的 Host 头，也不会在 HTTPS 站点下拼出 http:// 造成混合内容被拦截。
  const proxyBase = '/api/proxy';

  const lines = content.split('\n');
  const rewrittenLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();

    // 处理 TS 片段 URL 和其他媒体文件
    if (line && !line.startsWith('#')) {
      const resolvedUrl = resolveUrl(baseUrl, line);
      const proxyUrl = allowCORS ? resolvedUrl : `${proxyBase}/segment?url=${encodeURIComponent(resolvedUrl)}`;
      rewrittenLines.push(proxyUrl);
      continue;
    }

    // 处理 EXT-X-MAP 标签中的 URI
    if (line.startsWith('#EXT-X-MAP:')) {
      line = rewriteMapUri(line, baseUrl, proxyBase);
    }

    // 处理 EXT-X-KEY 标签中的 URI
    if (line.startsWith('#EXT-X-KEY:')) {
      line = rewriteKeyUri(line, baseUrl, proxyBase);
    }

    // 处理嵌套的 M3U8 文件 (EXT-X-STREAM-INF)
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      rewrittenLines.push(line);
      // 下一行通常是 M3U8 URL
      if (i + 1 < lines.length) {
        i++;
        const nextLine = lines[i].trim();
        if (nextLine && !nextLine.startsWith('#')) {
          const resolvedUrl = resolveUrl(baseUrl, nextLine);
          const proxyUrl = `${proxyBase}/m3u8?url=${encodeURIComponent(resolvedUrl)}${
            allowCORS ? '&allowCORS=true' : ''
          }`;
          rewrittenLines.push(proxyUrl);
        } else {
          rewrittenLines.push(nextLine);
        }
      }
      continue;
    }

    rewrittenLines.push(line);
  }

  return rewrittenLines.join('\n');
}

function rewriteMapUri(line: string, baseUrl: string, proxyBase: string) {
  const uriMatch = line.match(/URI="([^"]+)"/);
  if (uriMatch) {
    const originalUri = uriMatch[1];
    const resolvedUrl = resolveUrl(baseUrl, originalUri);
    const proxyUrl = `${proxyBase}/segment?url=${encodeURIComponent(resolvedUrl)}`;
    return line.replace(uriMatch[0], `URI="${proxyUrl}"`);
  }
  return line;
}

function rewriteKeyUri(line: string, baseUrl: string, proxyBase: string) {
  const uriMatch = line.match(/URI="([^"]+)"/);
  if (uriMatch) {
    const originalUri = uriMatch[1];
    const resolvedUrl = resolveUrl(baseUrl, originalUri);
    const proxyUrl = `${proxyBase}/key?url=${encodeURIComponent(resolvedUrl)}`;
    return line.replace(uriMatch[0], `URI="${proxyUrl}"`);
  }
  return line;
}
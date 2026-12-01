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
    // 用正则匹配所有 mpegurl 变体（application/vnd.apple.mpegURL、application/x-mpegURL、
    // audio/mpegurl 等），只写死 includes('mpegurl') 会因为大小写/前缀不同漏掉。
    if (/mpegurl|octet-stream/i.test(contentType)) {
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
  /**
   * 本块内不属于 EXTINF/KEY/DISCONTINUITY 的标签行，按出现顺序保留。
   * 必须原样带出去，否则会丢数据：
   * - #EXT-X-MAP 是 fMP4 的初始化段，丢了整片无法解码
   * - #EXT-X-BYTERANGE 是分片字节范围，丢了分片就错位
   * - #EXT-X-PROGRAM-DATE-TIME 影响时间轴对齐
   */
  prefix: string[];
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
    prefix: [],
  };
  let pendingExtinf: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      chunks.push(cur);
      cur = { disc: true, key: null, segs: [], dur: 0, dir: '', method: cur.method, prefix: [] };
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
    // 其他 # 开头的标签（EXT-X-MAP / EXT-X-BYTERANGE / EXT-X-PROGRAM-DATE-TIME 等）
    // 原样记下来，重建时按顺序吐回去。
    // 例外：#EXT-X-ENDLIST 是「整个列表结束」的标记，绝不能混进块里，
    // 否则重建后它会出现在列表中间，播放器读到就以为播完了（表现为只播几秒）。
    if (line.startsWith('#')) {
      if (!line.startsWith('#EXT-X-ENDLIST')) cur.prefix.push(raw);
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
  const chunks = splitHlsChunks(content.split('\n'));
  // 主播放列表（多码率）没有 EXTINF，切成 1 块，这里直接原样返回，不能碰
  if (chunks.length < 2) {
    return content;
  }
  // 真实插播广告的片断块只有几个到十几个。块数过多（实测有 434 块的
  // 多镜像/多密钥轮换列表），此时任何「目录不同」的判据都会误伤，一律不碰。
  if (chunks.length > 50) {
    return content;
  }

  /**
   * 广告的本质是「同一段素材反复插播」：同一个广告在一集里出现多次，
   * 每次的时长和分片数完全一致。正片各块几乎不会完全相同。
   *
   * 所以判据是「块指纹重复出现」，而不是「块很短」——
   * 早期用「短段 + 换了片源」判断，会把正片的短尾段误删
   * （实测 lbapi9 一集 117s 被删到只剩 38s，表现为片长只有几秒）。
   */
  const fp = (c: HlsChunk) => `${Math.round(c.dur * 10)}|${c.segs.length}`;
  const stat = new Map<string, { count: number; dur: number; idx: number[] }>();
  chunks.forEach((c, i) => {
    const k = fp(c);
    let s = stat.get(k);
    if (!s) {
      s = { count: 0, dur: 0, idx: [] };
      stat.set(k, s);
    }
    s.count++;
    s.dur += c.dur;
    s.idx.push(i);
  });

  const totalDur = chunks.reduce((a, c) => a + c.dur, 0);
  if (totalDur <= 0) {
    return content;
  }

  // 主内容目录 = 总时长占比最大的目录（正片通常远多于广告）。
  // 但小样本/极端情况下广告总量可能反超，所以要交叉校验：
  // 若「最长单块」所在的目录总时长也不小（>=40%），以最长块的目录为准。
  const dirDur = new Map<string, number>();
  for (const c of chunks) {
    dirDur.set(c.dir, (dirDur.get(c.dir) ?? 0) + c.dur);
  }
  let mainDir = '';
  let mainDur = -1;
  for (const [d, v] of dirDur) {
    if (v > mainDur) {
      mainDur = v;
      mainDir = d;
    }
  }
  // 最长单块所属目录：正片段几乎总是整条里最长的一块
  let longest = chunks[0];
  for (const c of chunks) if (c.dur > longest.dur) longest = c;
  const longestDirDur = dirDur.get(longest.dir) ?? 0;
  const totalDurAll = chunks.reduce((a, c) => a + c.dur, 0);
  if (longest.dir && longest.dir !== mainDir && longestDirDur >= totalDurAll * 0.4) {
    mainDir = longest.dir;
    mainDur = longestDirDur;
  }

  const isAd = new Array<boolean>(chunks.length).fill(false);
  let adDur = 0;
  let adCount = 0;
  for (const s of stat.values()) {
    if (s.count < 2) continue; // 只出现一次 → 不是插播
    const d = chunks[s.idx[0]].dur;
    if (d <= 0 || d > AD_MAX_SECONDS) continue; // 广告都是短块
    // 广告块必须比「主内容里最长的块」短。
    // 阈值取 0.6 而不是更小：实测 slapibf 正片块 71.7s、广告块 25.8s（36%），
    // 阈值若取 25% 就会漏掉广告。真正区分广告与正片的是「重复指纹」，
    // 这一条只用来挡「主内容整段被 SHORT 误判」的极端情况，从宽即可。
    if (longest.dur > 0 && d > longest.dur * 0.6) continue;
    // 必须来自与主内容不同的片源目录；同目录的重复短块是正片特征，不能动
    if (!s.idx.some((i) => chunks[i].dir !== mainDir)) continue;
    for (const i of s.idx) {
      isAd[i] = true;
      adDur += chunks[i].dur;
      adCount++;
    }
  }

  if (adCount === 0 || adCount === chunks.length) {
    return content;
  }
  // 安全阀：判得太狠说明这条片子本身同构，宁可不处理也不能删错
  if (adCount > chunks.length * 0.7) {
    return content;
  }
  if (adDur > totalDur * 0.85) {
    return content;
  }

  // 重建：保留原始文件头。
  // 注意 EXT-X-MAP 可能出现在头部（fMP4 初始化段），也可能在块内，两种都要保留；
  // EXT-X-ENDLIST 是 VOD 结束标记，统一放到末尾补，不能当普通头丢掉。
  const lines = content.split('\n');
  const head: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.startsWith('#EXT-X-DISCONTINUITY') || t.startsWith('#EXTINF:')) break;
    if (t.startsWith('#EXT-X-ENDLIST')) break;
    if (t.startsWith('#EXT-X-KEY:')) continue; // 密钥由块自己按需补
    head.push(t);
  }
  const out: string[] = head.length ? head : ['#EXTM3U'];

  // 相邻块之间只有在「密钥方式」或「片源目录」真的变了时才写 DISCONTINUITY。
  // 纯广告造成的分隔一律抹掉，否则播放器会重置时间轴 → 进度条跳变、定位不准。
  const kept = chunks.filter((_, i) => !isAd[i]);
  let lastKeyLine: string | null = null;
  for (let i = 0; i < kept.length; i++) {
    const c = kept[i];
    const prev = i > 0 ? kept[i - 1] : null;
    if (prev) {
      const aes = c.method.startsWith('AES');
      const prevAes = prev.method.startsWith('AES');
      const keyChanged = !(aes && prevAes) && prev.method !== c.method;
      if (keyChanged || prev.dir !== c.dir) out.push('#EXT-X-DISCONTINUITY');
    }
    // 块内的其它标签（MAP / BYTERANGE / PROGRAM-DATE-TIME 等）按原顺序先吐出来
    for (const p of c.prefix) out.push(p);
    // 块可能靠继承拿密钥，自己没有 EXT-X-KEY，要补齐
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
  // 关键：VOD 列表必须以 #EXT-X-ENDLIST 结尾。
  // 少了它播放器会把列表当成直播流——只缓冲开头几秒就停住（用户反馈「只有 3、4 秒」）。
  // 原源列表末尾本来就有这个标签，重建时被漏掉过。
  // 只有原列表本身就是 VOD（带 ENDLIST 或 PLAYLIST-TYPE:VOD）才补，
  // 真·直播流的列表是滚动的，加了 ENDLIST 会让它卡死。
  const wasVod =
    content.indexOf('#EXT-X-ENDLIST') >= 0 ||
    content.indexOf('PLAYLIST-TYPE:VOD') >= 0;
  if (wasVod && !out.includes('#EXT-X-ENDLIST')) {
    out.push('#EXT-X-ENDLIST');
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
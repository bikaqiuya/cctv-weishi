// edge-functions/iptv.js
export default async function onRequest(context) {
  // ==================== 0. 安全 Auth Key 校验 ====================
  var AUTH_KEY = context.env.IPTV_KEY || '';
  
  if (AUTH_KEY) {
    var requestUrl = new URL(context.request.url);
    var clientKey = requestUrl.searchParams.get('key');
    
    if (clientKey !== AUTH_KEY) {
      return new Response('403 Forbidden: Invalid or missing authentication Key.', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
  }

  // ==================== 配置项 ====================
  var CACHE_TTL = 12 * 60 * 60 * 1000;
  var CACHE_KEY = 'iptv_cache';

  var SOURCES_ENV = context.env.IPTV_SOURCES || 'https://iptv.msu7.cc.cd';
  var SOURCES = SOURCES_ENV.split(',')
    .map(function (url) { return url.trim(); })
    .filter(Boolean);

  var EPG_ENV = context.env.IPTV_EPG_URL || '';
  var EPG_URLS = EPG_ENV.split(',')
    .map(function (url) { return url.trim(); })
    .filter(Boolean);

  var EPG_URL = EPG_URLS.length > 0 ? EPG_URLS[0] : 'https://epg.112114.xyz/pp.xml';

  // ==================== 1. CCTV 规范字典映射 ====================
  var cctvMap = {
    '1': 'CCTV-1 综合',
    '2': 'CCTV-2 财经',
    '3': 'CCTV-3 综艺',
    '4': 'CCTV-4 中文国际',
    '5': 'CCTV-5 体育',
    '5+': 'CCTV-5+ 体育赛事',
    '6': 'CCTV-6 电影',
    '7': 'CCTV-7 国防军事',
    '8': 'CCTV-8 电视剧',
    '9': 'CCTV-9 纪录',
    '10': 'CCTV-10 科教',
    '11': 'CCTV-11 戏曲',
    '12': 'CCTV-12 社会与法',
    '13': 'CCTV-13 新闻',
    '14': 'CCTV-14 少儿',
    '15': 'CCTV-15 音乐',
    '16': 'CCTV-16 奥林匹克',
    '17': 'CCTV-17 农业农村'
  };

  function isHD(rawName) {
    return /(HD|4K|2K|8K|高清|超清|超高清)/i.test(rawName);
  }

  // 检测字符串是否为合法播放地址
  function isPlayableUrl(url) {
    return /^(http|https|rtmp|rtsp|p2p|mitv):\/\//i.test(url);
  }

  // ==================== 2. 频道名称标准化 ====================
  function normalizeChannelName(rawName) {
    var name = rawName.trim();

    if (/CCTV|中央/i.test(name)) {
      if (/CCTV-?5\+/i.test(name) || /中央-?5\+/i.test(name)) {
        return cctvMap['5+'];
      }
      
      var numMatch = name.match(/(?:CCTV|中央)[-\s]*(\d{1,2})/i);
      if (numMatch && cctvMap[numMatch[1]]) {
        return cctvMap[numMatch[1]];
      }

      if (/4K/i.test(name)) return 'CCTV-4K 超高清';
      if (/8K/i.test(name)) return 'CCTV-8K 超高清';

      if (/CGTN/i.test(name)) return 'CGTN';
      if (/CETV-?1/i.test(name)) return 'CETV-1 早期教育';
      if (/CETV-?2/i.test(name)) return 'CETV-2 职教教学';
      if (/CETV-?3/i.test(name)) return 'CETV-3 人文文化';
      if (/CETV-?4/i.test(name)) return 'CETV-4 职业教育';
      if (/CETV/i.test(name)) return 'CETV-1';
    }

    if (/卫视/.test(name) || /湖南台|浙江台|东方台|江苏台|北京台/i.test(name)) {
      var provinceMatch = name.match(/(北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|广西|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|西藏|宁夏|新疆|兵团|深圳|东南|南方)/);
      if (provinceMatch) {
        return provinceMatch[1] + '卫视';
      }
    }

    var cleanName = name
      .replace(/(HD|4K|8K|2K|高清|超清|标清|SD|PLUS|\+|频道|电视台)/gi, '')
      .replace(/[-_ ]/g, '')
      .trim();

    return cleanName || name;
  }

  // ==================== 3. 频道精准分组 ====================
  function getChannelGroup(rawName, cleanName) {
    var hasHDTag = isHD(rawName);

    if (/^CCTV|^CGTN|^CETV/i.test(cleanName) || /央视/i.test(rawName)) {
      return hasHDTag ? '央视高清' : '央视';
    }

    if (/卫视/.test(cleanName)) {
      return hasHDTag ? '卫视高清' : '卫视';
    }

    if (/(少儿|动画|动漫|卡通|儿童|炫动|金鹰卡通|卡酷|卡酷少儿)/i.test(rawName)) {
      return '少儿';
    }

    if (/(音乐|歌曲|演唱会|MV|音悦)/i.test(rawName)) {
      return '音乐';
    }

    if (/(戏曲|梨园|黄梅戏|京剧|越剧|豫剧|评剧|剧场)/i.test(rawName)) {
      return '戏曲';
    }

    return null;
  }

  // ==================== KV 缓存操作 ====================
  async function readCache() {
    try {
      return await IPTV_KV.get(CACHE_KEY, { type: 'json' });
    } catch (e) {
      return null;
    }
  }

  async function writeCache(m3u) {
    try {
      await IPTV_KV.put(CACHE_KEY, JSON.stringify({
        ts: Date.now(),
        m3u: m3u
      }));
    } catch (e) {}
  }

  // ==================== 获取并兼容解析 M3U / TXT 源 ====================
  async function fetchSource(url) {
    try {
      var res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var text = await res.text();
      var lines = text.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
      
      var parsedChannels = [];
      var lastTitle = '';

      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];

        // 处理 M3U 格式中的 #EXTINF 行
        if (line.startsWith('#EXTINF:')) {
          var titleMatch = line.match(/,(.+)$/);
          if (titleMatch) {
            lastTitle = titleMatch[1].trim();
          }
          continue;
        }

        // 忽略所有其他 # 开头的注释/标签行
        if (line.startsWith('#')) continue;

        // 如果是有效 URL 并且上面有抓到 M3U 标题
        if (isPlayableUrl(line) && lastTitle) {
          parsedChannels.push({ name: lastTitle, url: line });
          lastTitle = '';
          continue;
        }

        // 处理普通 TXT 格式 (频道名,播放地址)
        if (line.indexOf(',') !== -1) {
          var parts = line.split(',');
          var name = parts[0].trim();
          var playUrl = parts.slice(1).join(',').trim();
          if (isPlayableUrl(playUrl)) {
            parsedChannels.push({ name: name, url: playUrl });
          }
        }
      }

      return parsedChannels;
    } catch (e) {
      return [];
    }
  }

  // ==================== 构建 M3U 文件 ====================
  async function buildM3U() {
    var rawChannels = [];
    for (var i = 0; i < SOURCES.length; i++) {
      rawChannels = rawChannels.concat(await fetchSource(SOURCES[i]));
    }

    var channels = {};

    for (var i = 0; i < rawChannels.length; i++) {
      var rawName = rawChannels[i].name;
      var url = rawChannels[i].url;

      var cleanName = normalizeChannelName(rawName);
      var group = getChannelGroup(rawName, cleanName);
      if (!group) continue;

      if (!channels[cleanName]) {
        channels[cleanName] = {
          name: cleanName,
          group: group,
          urls: []
        };
      }
      if (channels[cleanName].urls.indexOf(url) === -1) {
        channels[cleanName].urls.push(url);
      }
    }

    var groupOrder = ['央视高清', '央视', '卫视高清', '卫视', '少儿', '音乐', '戏曲'];

    var list = Object.keys(channels).map(function (k) {
      return channels[k];
    });

    list.sort(function (a, b) {
      var ia = groupOrder.indexOf(a.group);
      var ib = groupOrder.indexOf(b.group);
      if (ia !== ib) {
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      }
      return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
    });

    var m3u = '#EXTM3U' + (EPG_URL ? ' x-tvg-url="' + EPG_URL + '"' : '') + '\n';

    for (var i = 0; i < list.length; i++) {
      var ch = list[i];
      for (var j = 0; j < ch.urls.length; j++) {
        m3u += '#EXTINF:-1 group-title="' + ch.group + '",' + ch.name + '\n';
        m3u += ch.urls[j] + '\n';
      }
    }

    return m3u;
  }

  // ==================== 主入口逻辑 ====================
  try {
    var cache = await readCache();
    if (cache && Date.now() - cache.ts < CACHE_TTL) {
      return new Response(cache.m3u, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Cache': 'HIT' }
      });
    }

    var m3u = await buildM3U();
    await writeCache(m3u);

    return new Response(m3u, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Cache': 'MISS' }
    });
  } catch (e) {
    var fallback = await readCache();
    return new Response(fallback ? fallback.m3u : '#EXTM3U\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Cache': 'ERROR' }
    });
  }
}

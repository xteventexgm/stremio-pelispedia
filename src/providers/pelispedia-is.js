const cache = require('../utils/cache');

const BASE_URL = 'https://pelispedia.is';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
  'Referer': BASE_URL + '/'
};

/**
 * Realiza peticiones HTTP usando el Worker de Cloudflare si está configurado
 * (necesario para Fastream, cuyos tokens quedan ligados a la IP del Worker).
 */
async function fetchHttp(url, options = {}) {
  const workerUrl = process.env.CLOUDFLARE_WORKER_URL;
  const targetUrl = workerUrl
    ? `${workerUrl.replace(/\/$/, '')}/?url=${encodeURIComponent(url)}`
    : url;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(targetUrl, {
        method: options.method || 'GET',
        headers: {
          ...HEADERS,
          ...(options.headers || {})
        },
        body: options.body,
        signal: AbortSignal.timeout(options.timeout || 9000)
      });
      const text = await res.text();
      return {
        status: res.status,
        ok: res.ok,
        body: text
      };
    } catch (err) {
      console.warn(`[PelisPedia TV Fetch Error - Intento ${attempt}]:`, err.message);
      if (attempt === 2) {
        return { status: 500, ok: false, body: '' };
      }
      await new Promise(r => setTimeout(r, 400));
    }
  }
}

/**
 * Decodifica entidades HTML básicas y normaliza títulos para comparar coincidencias
 */
function decodeEntities(str = '') {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&#038;/g, '&')
    .replace(/&#8217;/g, "'")
    .replace(/&#8211;/g, '-')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'");
}

function normalizeTitle(str = '') {
  return decodeEntities(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Desempaqueta JavaScript ofuscado con Dean Edwards Packer
 */
function unpackDeanEdwards(packed) {
  const match = packed.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/);
  if (!match) return null;

  let [, p, a, c, k] = match;
  a = parseInt(a, 10);
  c = parseInt(c, 10);
  const words = k.split('|');

  const baseUnpack = (val, radix) => {
    let res = '';
    while (val > 0) {
      res = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'[val % radix] + res;
      val = Math.floor(val / radix);
    }
    return res || '0';
  };

  const map = {};
  for (let i = 0; i < c; i++) {
    const key = i < a ? baseUnpack(i, a) : i.toString(a);
    map[key] = words[i] || key;
  }

  return p.replace(/\b\w+\b/g, (w) => (map[w] !== undefined ? map[w] : w));
}

/**
 * Extrae el enlace HLS v3 MPEG-TS (.m3u8) desde Fastream
 */
async function extractFastreamM3U8(embedUrl) {
  try {
    const res = await fetchHttp(embedUrl, {
      headers: { 'Referer': BASE_URL + '/' }
    });
    if (!res.ok) return null;

    const packedMatch = res.body.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\.split\('\|'\)\)\)/);
    if (!packedMatch) return null;

    const unpacked = unpackDeanEdwards(packedMatch[0]);
    if (!unpacked) return null;

    const m3u8Match = unpacked.match(/https?:\/\/[^\s"']+\.m3u8[^\s"']*/i);
    return m3u8Match ? m3u8Match[0] : null;
  } catch (err) {
    console.warn('[PelisPedia TV Fastream Error]:', err.message);
    return null;
  }
}

/**
 * Puntúa una coincidencia de artículo según similitud con los títulos buscados
 */
function scoreArticle(candidateTitle, targets) {
  const normCandidate = normalizeTitle(candidateTitle);
  if (!normCandidate) return 0;

  let best = 0;
  for (const t of targets) {
    if (!t) continue;
    if (normCandidate === t) return 100;
    if (normCandidate.startsWith(t + ' ') || t.startsWith(normCandidate + ' ')) {
      best = Math.max(best, 80 - Math.abs(normCandidate.length - t.length) * 0.2);
    } else if (normCandidate.includes(t) || t.includes(normCandidate)) {
      best = Math.max(best, 60 - Math.abs(normCandidate.length - t.length) * 0.3);
    } else {
      const cWords = new Set(normCandidate.split(' ').filter(Boolean));
      const tWords = t.split(' ').filter(Boolean);
      if (tWords.length > 0) {
        const matches = tWords.filter(w => cWords.has(w)).length;
        const ratio = matches / tWords.length;
        if (ratio >= 0.5) {
          best = Math.max(best, ratio * 50 - Math.abs(cWords.size - tWords.length) * 2);
        }
      }
    }
  }
  return best;
}

/**
 * Proveedor compatible con Smart TV / LG webOS (2016): pelispedia.is -> Fastream HLS v3 MPEG-TS (.ts)
 */
async function getStreams({ type, imdbId, title, year, season, episode, spanishTitle }, hostUrl = '') {
  const cacheKey = `streams:pelispedia_is:${type}:${imdbId}:${season || 0}:${episode || 0}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    console.log(`[PelisPedia TV] Obtenido de caché: ${title} (${year})`);
    return cached;
  }

  console.log(`[PelisPedia TV] Buscando versión Smart TV (.ts): "${title}" (${year}) - Tipo: ${type}`);

  try {
    const rawQueries = [title, spanishTitle].filter(Boolean);
    const searchQueries = [];
    const seen = new Set();

    const pushQuery = (q) => {
      const clean = decodeEntities(q).replace(/[^\w\s\u00C0-\u024F]/gi, ' ').replace(/\s+/g, ' ').trim();
      const key = normalizeTitle(clean);
      if (clean && key && !seen.has(key)) {
        seen.add(key);
        searchQueries.push(clean);
      }
    };

    for (const q of rawQueries) pushQuery(q);
    const targetNorms = [...seen];

    const colonQueries = rawQueries
      .filter(q => q.includes(':'))
      .map(q => q.split(':')[0]);

    const targetTypePath = type === 'series' ? '/serie/' : '/pelicula/';
    let bestMatch = null;

    const searchList = async (queries) => {
      for (const q of queries) {
        const searchUrl = `${BASE_URL}/?s=${encodeURIComponent(q)}`;
        const searchRes = await fetchHttp(searchUrl);
        if (!searchRes.ok) continue;

        const articles = [...searchRes.body.matchAll(/<article[^>]*class="[^"]*movies[^"]*"[^>]*>([\s\S]*?)<\/article>/gi)];
        const candidates = [];

        for (const art of articles) {
          const linkMatch = art[1].match(/href="([^"]+)"/i);
          if (!linkMatch || !linkMatch[1].includes(targetTypePath)) continue;

          const titleMatch = art[1].match(/<h2 class="entry-title">([^<]+)<\/h2>/i) || art[1].match(/alt="([^"]+)"/i);
          const yearMatch = art[1].match(/<span class="year">(\d{4})<\/span>/i);
          const postMatch = art[0].match(/id="post-(\d+)"/i) || art[1].match(/post-(\d+)/i);
          const candTitle = titleMatch ? decodeEntities(titleMatch[1]).trim() : '';
          const candYear = yearMatch ? parseInt(yearMatch[1], 10) : null;

          // Validar año para evitar remakes/secuelas o películas homónimas de otro año
          if (year && candYear && Math.abs(candYear - year) > 1) {
            continue;
          }

          let score = scoreArticle(candTitle, targetNorms);
          if (score < 45) {
            continue;
          }

          if (year && candYear && candYear === year) {
            score += 15;
          }

          candidates.push({
            link: linkMatch[1],
            title: candTitle,
            year: candYear,
            postId: postMatch ? postMatch[1] : null,
            score
          });
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => b.score - a.score);
          const top = candidates[0];
          if (!bestMatch || top.score > bestMatch.score) {
            bestMatch = top;
          }
          if (bestMatch.score >= 80) break;
        }
      }
    };

    await searchList(searchQueries);

    if (!bestMatch && colonQueries.length > 0) {
      const extraQueries = [];
      for (const cq of colonQueries) {
        const clean = decodeEntities(cq).replace(/[^\w\s\u00C0-\u024F]/gi, ' ').replace(/\s+/g, ' ').trim();
        const key = normalizeTitle(clean);
        if (clean && key && !seen.has(key)) {
          seen.add(key);
          extraQueries.push(clean);
        }
      }
      if (extraQueries.length > 0) {
        await searchList(extraQueries);
      }
    }

    if (!bestMatch) {
      console.warn(`[PelisPedia TV] No se encontró "${title}" en pelispedia.is`);
      return [];
    }

    console.log(`[PelisPedia TV] Coincidencia: "${bestMatch.title}" (${bestMatch.year || '?'}) (score=${Math.round(bestMatch.score)}) -> ${bestMatch.link}`);

    // 2. Resolver episodio si es serie
    let targetPageUrl = bestMatch.link;
    if (type === 'series') {
      const serieRes = await fetchHttp(bestMatch.link);
      if (!serieRes.ok) return [];

      const serieHtml = serieRes.body;
      const epRegex = new RegExp(`temporada-${season}-capitulo-${episode}/?$`, 'i');
      const epLinks = [...serieHtml.matchAll(/href="([^"]*capitulo[^"]*)"/gi)].map(m => m[1]);
      let epUrl = epLinks.find(l => epRegex.test(l));

      if (!epUrl) {
        const postId = bestMatch.postId || (serieHtml.match(/data-post="(\d+)"/) || [])[1];
        if (postId) {
          const ajaxParams = new URLSearchParams();
          ajaxParams.append('action', 'action_select_season');
          ajaxParams.append('season', String(season));
          ajaxParams.append('post', postId);

          const ajaxRes = await fetchHttp(`${BASE_URL}/wp-admin/admin-ajax.php`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'Referer': bestMatch.link
            },
            body: ajaxParams.toString()
          });

          if (ajaxRes.ok) {
            const ajaxEpLinks = [...ajaxRes.body.matchAll(/href="([^"]*capitulo[^"]*)"/gi)].map(m => m[1]);
            epUrl = ajaxEpLinks.find(l => epRegex.test(l));
          }
        }
      }

      if (!epUrl) {
        const slugMatch = bestMatch.link.match(/\/serie\/([^/]+)\/?/);
        if (slugMatch) {
          epUrl = `${BASE_URL}/capitulo/${slugMatch[1]}-temporada-${season}-capitulo-${episode}/`;
        }
      }

      if (!epUrl) {
        console.warn(`[PelisPedia TV] No se encontró el episodio S${season}E${episode}`);
        return [];
      }

      targetPageUrl = epUrl;
    }

    // 3. Consultar página del reproductor
    const pageRes = await fetchHttp(targetPageUrl);
    if (!pageRes.ok) return [];
    const pageHtml = pageRes.body;

    // 4. Mapear idiomas de las pestañas de opciones
    const langMap = {};
    const optMatches = [...pageHtml.matchAll(/href="#options-(\d+)"[^>]*>([\s\S]*?)<\/a>/gi)];
    for (const opt of optMatches) {
      const optIdx = opt[1];
      const optText = opt[2];
      let lang = 'Español';
      if (/latino/i.test(optText)) lang = 'Español Latino';
      else if (/castellano/i.test(optText)) lang = 'Castellano';
      else if (/vose|sub/i.test(optText)) lang = 'Subtitulado';
      else if (/ingl[eé]s/i.test(optText)) lang = 'Inglés';
      langMap[optIdx] = lang;
    }

    // 5. Extraer iframes trembed y resolver Fastream en paralelo
    const iframes = [...pageHtml.matchAll(/<iframe[^>]*src="([^"]*trembed[^"]*)"/gi)]
      .map(m => m[1].replace(/&#038;/g, '&'));

    if (iframes.length === 0) return [];

    const streamPromises = iframes.map(async (ifrUrl) => {
      const trembedMatch = ifrUrl.match(/\?trembed=(\d+)/);
      const optIdx = trembedMatch ? trembedMatch[1] : '0';
      const lang = langMap[optIdx] || `Opción ${parseInt(optIdx, 10) + 1}`;

      const trembedRes = await fetchHttp(ifrUrl, { headers: { 'Referer': targetPageUrl } });
      if (!trembedRes.ok) return null;

      const innerIframeMatch = trembedRes.body.match(/<iframe[^>]*src="([^"]+)"/i);
      if (!innerIframeMatch) return null;

      const embedUrl = innerIframeMatch[1];
      if (!embedUrl.includes('fastream')) return null;

      const rawM3u8 = await extractFastreamM3U8(embedUrl);
      if (!rawM3u8) return null;

      const streamUrl = hostUrl
        ? `${hostUrl}/hls/master.m3u8?url=${encodeURIComponent(rawM3u8)}&mode=ts`
        : rawM3u8;

      return {
        name: 'PelisPedia TV',
        title: `[Smart TV / webOS] ${lang}\nFastream • 📺 HLS v3 Compatible (.ts)`,
        url: streamUrl,
        behaviorHints: { notWebReady: false }
      };
    });

    const results = await Promise.allSettled(streamPromises);
    const streams = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        streams.push(r.value);
      }
    }

    if (streams.length > 0) {
      cache.set(cacheKey, streams, 15 * 60 * 1000);
    }

    console.log(`[PelisPedia TV] Streams Smart TV extraídos: ${streams.length}`);
    return streams;
  } catch (err) {
    console.error(`[PelisPedia TV] Error general:`, err.message);
    return [];
  }
}

module.exports = {
  name: 'PelisPedia TV',
  getStreams
};

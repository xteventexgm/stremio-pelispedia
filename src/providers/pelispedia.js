const crypto = require('crypto');
const https = require('https');
const dns = require('dns').promises;
const cache = require('../utils/cache');

// Servidores DNS públicos fiables
dns.setServers(['1.1.1.1', '8.8.8.8']);

const BASE_URL = 'https://pelispedia.mov';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
  'Referer': BASE_URL + '/'
};

const LANG_MAP = {
  'LAT': 'Español Latino',
  'ESP': 'Castellano',
  'SUB': 'Subtitulado',
  'VOSE': 'Subtitulado',
  'ENG': 'Inglés'
};

const VIDHIDE_MIRRORS = [
  'callistanise.com',
  'vidhideplus.com',
  'vidhidepre.com'
];

const VIDHIGH_MIRRORS = [
  'vidhigh-player.com',
  'vidhigh-embed.com',
  'vidhigh-stream.com'
];

/**
 * Cifrado AES-128-CBC utilizado por vidhigh-player.com (/api/stream/tracking)
 */
class VidhighCrypto {
  constructor() {
    this.keyChars = ['𝕊', '𝔼', '𝕮', '𝚁', '𝔼', '𝚃', '𝓚', '𝓔', '𝓨', '𝟙', '𝟚', '𝟛'];
    this.saltChars = ['🔐', '🗝️', '🔑', '🚪', '🛡️', '⚡'];
  }

  generateKey() {
    let e = '';
    this.keyChars.forEach(ch => {
      e += ch.codePointAt(0).toString(16);
    });
    const dayBucket = Math.floor(Date.now() / 864e5);
    e += dayBucket.toString(16);
    return Buffer.from(e.slice(0, 32).padEnd(32, '0'), 'hex');
  }

  generateIV(hostname = '') {
    let n = '';
    this.saltChars.forEach(ch => {
      n += ch.codePointAt(0).toString(16);
    });
    if (hostname) {
      n += Buffer.from(hostname, 'utf8').toString('hex');
    }
    return Buffer.from(n.slice(0, 32).padEnd(32, '0'), 'hex');
  }

  encrypt(text, hostname = '') {
    const cipher = crypto.createCipheriv('aes-128-cbc', this.generateKey(), this.generateIV(hostname));
    return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('hex');
  }

  decrypt(hex, hostname = '') {
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.generateKey(), this.generateIV(hostname));
    return Buffer.concat([decipher.update(Buffer.from(hex, 'hex')), decipher.final()]).toString('utf8');
  }
}

const vidhighCrypto = new VidhighCrypto();

/**
 * Petición HTTPS con DNS forzado a Cloudflare/Google (bypassea filtros de ISP)
 */
function fetchCustomDns(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      lookup: async (hostname, opts, callback) => {
        const cb = typeof opts === 'function' ? opts : callback;
        const o = typeof opts === 'object' ? opts : {};
        try {
          const ips = await dns.resolve4(hostname);
          if (o.all) {
            cb(null, [{ address: ips[0], family: 4 }]);
          } else {
            cb(null, ips[0], 4);
          }
        } catch (err) {
          // En entornos cloud como Render donde UDP:53 puede estar restringido, usar DNS nativo
          require('dns').lookup(hostname, opts, callback);
        }
      },
      headers: { ...HEADERS, ...(options.headers || {}) },
      timeout: options.timeout || 8000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: data,
        ok: res.statusCode >= 200 && res.statusCode < 300
      }));
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout de conexión'));
    });
  });
}

/**
 * Petición a PelisPedia: si está configurado CLOUDFLARE_WORKER_URL (en Render),
 * pasa a través del Worker puente para evitar el 403 de Cloudflare.
 */
async function fetchPelispedia(url, options = {}) {
  const workerUrl = process.env.CLOUDFLARE_WORKER_URL;
  if (workerUrl) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const proxyUrl = `${workerUrl.replace(/\/$/, '')}/?url=${encodeURIComponent(url)}`;
        const res = await fetch(proxyUrl, {
          headers: {
            'User-Agent': HEADERS['User-Agent'],
            'Referer': BASE_URL + '/',
            ...(options.headers || {})
          },
          signal: AbortSignal.timeout(options.timeout || 12000)
        });
        const text = await res.text();
        return {
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body: text,
          ok: res.ok
        };
      } catch (err) {
        console.warn(`[PelisPedia Worker Proxy Error - Intento ${attempt}]:`, err.message);
        if (attempt === 2) break;
        await new Promise(r => setTimeout(r, 600));
      }
    }
  }
  return fetchCustomDns(url, options);
}

/**
 * Resuelve el Proof of Work (PoW) exigido por versiones anteriores de Embed69 (~15ms)
 */
function solvePoW(challenge, difficulty, salt) {
  const prefix = '0'.repeat(difficulty);
  let nonce = 0;
  while (true) {
    const hash = crypto.createHash('sha256').update(challenge + nonce).digest('hex');
    if (hash.startsWith(prefix)) {
      const keyHash = crypto.createHash('sha256').update(challenge + nonce + salt).digest();
      return { nonce, aesKey: keyHash };
    }
    nonce++;
  }
}

/**
 * Obtiene la clave AES del HTML (soporta el nuevo formato LINK_CHALLENGE + LINK_SALT y el anterior POW_CHALLENGE)
 */
function extractAesKey(html) {
  const linkChallengeMatch = html.match(/const LINK_CHALLENGE = '([^']+)';/);
  const linkSaltMatch = html.match(/const LINK_SALT = '([^']+)';/);
  if (linkChallengeMatch && linkSaltMatch) {
    return crypto.createHash('sha256').update(linkChallengeMatch[1] + linkSaltMatch[1]).digest();
  }

  const challengeMatch = html.match(/const POW_CHALLENGE = '([^']+)';/);
  const diffMatch = html.match(/const POW_DIFFICULTY = (\d+);/);
  const saltMatch = html.match(/const POW_SALT = '([^']+)';/);
  if (challengeMatch && diffMatch && saltMatch) {
    return solvePoW(challengeMatch[1], parseInt(diffMatch[1], 10), saltMatch[1]).aesKey;
  }

  return null;
}

/**
 * Descifra enlaces cifrados con AES-256-CBC
 */
function decryptAES(encryptedBase64, aesKey) {
  try {
    const raw = Buffer.from(encryptedBase64, 'base64');
    const iv = raw.subarray(0, 16);
    const ciphertext = raw.subarray(16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey.subarray(0, 32), iv);
    let decrypted = decipher.update(ciphertext);
    decrypted = Buffer.concat([decrypted, decipher.final()]);
    return decrypted.toString('utf8').replace(/`/g, '').trim();
  } catch {
    return null;
  }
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
    const key = i < a ? baseUnpack(i, a) : (i).toString(a);
    map[key] = words[i] || key;
  }

  return p.replace(/\b\w+\b/g, (w) => map[w] !== undefined ? map[w] : w);
}

/**
 * Extrae los enlaces HLS desde Vidhigh (vidhigh-player.com):
 *  - hls: fMP4 HLS v6 (1080p HD para PC/Móvil)
 *  - tiktok: HLS v3 MPEG-TS (compatible con Smart TV / LG webOS antiguos, tras limpiar cabecera BMP de 58 bytes)
 */
async function extractVidhighStreams(embedUrl, hostUrl = '') {
  let hostname = '';
  let slug = '';
  try {
    const parsed = new URL(embedUrl);
    hostname = parsed.hostname;
    const parts = parsed.pathname.split('/').filter(Boolean);
    slug = parts[parts.length - 1] || '';
  } catch {
    return null;
  }

  if (!slug) return null;

  const mirrors = [hostname, ...VIDHIGH_MIRRORS.filter(h => h !== hostname)].filter(Boolean);
  const workerUrl = process.env.CLOUDFLARE_WORKER_URL;

  for (const mirrorHost of mirrors) {
    try {
      const encrypted = vidhighCrypto.encrypt(slug, mirrorHost);
      const targetUrl = `https://${mirrorHost}/api/stream/tracking?c=${encrypted}&transport=body`;

      let res = null;
      try {
        res = await fetch(targetUrl, {
          headers: {
            'User-Agent': HEADERS['User-Agent'],
            'Referer': `https://${mirrorHost}/${slug}`,
            'Accept': 'application/json, text/plain, */*'
          },
          signal: AbortSignal.timeout(5000)
        });
      } catch (err) {
        if (!workerUrl) continue;
        res = null;
      }

      if ((!res || res.status >= 400) && workerUrl) {
        try {
          const proxyUrl = `${workerUrl.replace(/\/$/, '')}/?url=${encodeURIComponent(targetUrl)}`;
          res = await fetch(proxyUrl, {
            headers: {
              'User-Agent': HEADERS['User-Agent'],
              'Referer': `https://${mirrorHost}/${slug}`,
              'Accept': 'application/json, text/plain, */*'
            },
            signal: AbortSignal.timeout(6000)
          });
        } catch {
          continue;
        }
      }

      if (!res) continue;

      let tracking = res.headers.get('x-tracking');
      if (!tracking && res.status === 200) {
        try {
          const json = await res.json();
          tracking = json && json.tracking ? json.tracking : null;
        } catch {}
      }

      if (tracking) {
        try {
          const decrypted = vidhighCrypto.decrypt(tracking, mirrorHost);
          const data = JSON.parse(decrypted);
          const rawHls = (data && data.stream && (data.stream.hls || data.stream.hls_alt)) || null;
          const rawTiktok = (data && data.stream && (data.stream.tiktok || data.stream.tiktok_alt)) || null;
          if (rawHls || rawTiktok) {
            console.log(`[PelisPedia Vidhigh] Streams obtenidos desde ${mirrorHost} (hls=${!!rawHls}, tiktok=${!!rawTiktok})`);
            return {
              hls: rawHls ? (hostUrl ? `${hostUrl}/hls/master.m3u8?url=${encodeURIComponent(rawHls)}` : rawHls) : null,
              tiktok: rawTiktok ? (hostUrl ? `${hostUrl}/hls/master.m3u8?url=${encodeURIComponent(rawTiktok)}` : rawTiktok) : null,
              isLegacyVidhide: false
            };
          }
        } catch (err) {
          console.warn(`[PelisPedia Vidhigh] Error descifrando respuesta de ${mirrorHost}:`, err.message);
        }
      }

      // Si el video no existe / no tiene tracking en Vidhigh (204 sin header o 404), no reintentar otros mirrors
      if ((res.status === 204 && !tracking) || res.status === 404) {
        break;
      }
    } catch {
      continue;
    }
  }

  // Fallback legado: slugs de 12 caracteres alfanuméricos pueden existir aún en mirrors de Vidhide (ej. Victorious)
  if (/^[a-zA-Z0-9]{12}$/.test(slug)) {
    console.log(`[PelisPedia Vidhigh] Sin resultado en Vidhigh para "${slug}", intentando fallback legado Vidhide...`);
    const legacyUrl = await extractVidhideM3U8(`https://callistanise.com/embed/${slug}`, hostUrl);
    if (legacyUrl) {
      return { hls: legacyUrl, tiktok: null, isLegacyVidhide: true };
    }
  }

  return null;
}

/**
 * Extrae el enlace HLS (.m3u8) directo desde Vidhide probando mirrors ultra-rápidos
 */
async function extractVidhideM3U8(embedUrl, hostUrl = '') {
  const codeMatch = embedUrl.match(/\/(?:embed|v|d)\/([a-zA-Z0-9]+)/);
  if (!codeMatch) return null;
  const code = codeMatch[1];

  for (const mirror of VIDHIDE_MIRRORS) {
    try {
      const mirrorUrl = `https://${mirror}/embed/${code}`;
      const res = await fetch(mirrorUrl, {
        headers: {
          'User-Agent': HEADERS['User-Agent'],
          'Referer': BASE_URL + '/'
        },
        signal: AbortSignal.timeout(4000)
      });
      if (!res.ok) continue;

      const html = await res.text();
      const packedMatch = html.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\.split\('\|'\)\)\)/);
      if (!packedMatch) continue;

      const unpacked = unpackDeanEdwards(packedMatch[0]);
      if (!unpacked) continue;

      const linksMatch = unpacked.match(/var links\s*=\s*(\{[\s\S]*?\});/);
      if (linksMatch) {
        try {
          const links = JSON.parse(linksMatch[1]);

          // 1. Preferir HLS4 a través de nuestro proxy limpiador (CDN TikTok de alta velocidad, sin buffering)
          if (links.hls4 && hostUrl) {
            const rawHls4 = links.hls4.startsWith('http') ? links.hls4 : `https://${mirror}${links.hls4}`;
            console.log(`[PelisPedia Vidhide] Usando HLS4 (CDN ultra-rápido) a través del proxy limpiador`);
            return `${hostUrl}/hls/master.m3u8?url=${encodeURIComponent(rawHls4)}`;
          }

          // 2. Si hls4 no está disponible, usar hls2 directo
          if (links.hls2) {
            console.log(`[PelisPedia Vidhide] Usando HLS2 directo`);
            return links.hls2;
          }

          if (links.hls4) {
            return links.hls4.startsWith('http') ? links.hls4 : `https://${mirror}${links.hls4}`;
          }
          if (links.hls) return links.hls;
        } catch {}
      }

      const m3u8Match = unpacked.match(/https?:\/\/[^\s"'`]+\.m3u8[^\s"'`]*/);
      if (m3u8Match) return m3u8Match[0];
    } catch (err) {
      // Probar siguiente mirror
      continue;
    }
  }

  return null;
}

/**
 * Busca una serie por título y obtiene la URL real del reproductor vidurl si el IMDb ID no coincide
 */
async function resolveSeriesVidUrlFallback(title, season, episode) {
  try {
    const cleanTitle = title.replace(/[^\w\s]/gi, '').trim();
    const searchUrl = `${BASE_URL}/search?s=${encodeURIComponent(cleanTitle)}`;
    const searchRes = await fetchPelispedia(searchUrl);
    if (!searchRes.ok) return null;

    const matchSerie = searchRes.body.match(/href="(https:\/\/pelispedia\.mov\/serie\/[^"]+)"/);
    if (!matchSerie) return null;

    const serieUrl = matchSerie[1];
    const epUrl = `${serieUrl}/temporada/${season}/capitulo/${episode}`;
    const epRes = await fetchPelispedia(epUrl);
    if (!epRes.ok) return null;

    const vidMatch = epRes.body.match(/src="(\/vidurl\/[^"]+|https?:\/\/[^"]*(?:embed69\.org|vidurl)[^"]*)"/);
    if (vidMatch) {
      let rawUrl = vidMatch[1];
      if (rawUrl.startsWith('/')) rawUrl = `${BASE_URL}${rawUrl}`;
      return rawUrl;
    }
    return null;
  } catch (err) {
    console.warn(`[PelisPedia] Error en fallback de serie:`, err.message);
    return null;
  }
}

/**
 * Extrae enlace directo de reproductores embed69 sin cifrado AES (ej. Victorious)
 */
async function extractDirectEmbed69Streams(html, hostUrl) {
  if (!html.includes('playServerVast') && !html.includes('data-url=')) return null;
  console.log(`[PelisPedia] Reproductor embed69 directo detectado sin cifrado`);
  const serverMatches = [
    ...[...html.matchAll(/data-url=["']([^"']+)["']/g)].map(m => m[1]),
    ...[...html.matchAll(/playServer[^(]*\(['"]([^'"]+)['"]\)/g)].map(m => m[1])
  ];

  const vidhighUrl = serverMatches.find(u => u.includes('vidhigh'));
  if (vidhighUrl) {
    console.log(`[PelisPedia] Enlace Vidhigh extraído de embed69: ${vidhighUrl}`);
    const extracted = await extractVidhighStreams(vidhighUrl, hostUrl);
    if (extracted) {
      const out = [];
      if (extracted.hls) {
        out.push({
          name: 'PelisPedia',
          title: extracted.isLegacyVidhide
            ? `[PelisPedia] Español Latino\nVidhide • ⚡ HLS CDN Directo`
            : `[PelisPedia] Español Latino\nVidhigh • ⚡ 1080p HD (PC/Móvil)`,
          url: extracted.hls,
          behaviorHints: { notWebReady: false }
        });
      }
      if (extracted.tiktok) {
        out.push({
          name: 'PelisPedia TV',
          title: `[PelisPedia .mov TV] Español Latino\nVidhigh • 📺 HLS v3 (.ts) para webOS`,
          url: extracted.tiktok,
          behaviorHints: { notWebReady: false }
        });
      }
      if (out.length > 0) return out;
    }
  }

  const vidhideUrl = serverMatches.find(u => u.includes('vidhide') || u.includes('streamhide') || u.includes('morencius') || u.includes('callistanise'));
  if (vidhideUrl) {
    console.log(`[PelisPedia] Enlace Vidhide extraído de embed69: ${vidhideUrl}`);
    const m3u8 = await extractVidhideM3U8(vidhideUrl, hostUrl);
    if (m3u8) {
      return [{
        name: 'PelisPedia',
        title: `[PelisPedia] Español Latino\nVidhide • ⚡ HLS CDN Directo`,
        url: m3u8,
        behaviorHints: { notWebReady: false }
      }];
    }
  }
  return null;
}

/**
 * Proveedor principal de PelisPedia (pelispedia.mov)
 */
async function getStreams({ type, imdbId, title, year, season, episode }, hostUrl = '') {
  const cacheKey = `streams:pelispedia:${type}:${imdbId}:${season || 0}:${episode || 0}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    console.log(`[PelisPedia] Obtenido de caché: ${title} (${year})`);
    return cached;
  }

  console.log(`[PelisPedia] Buscando: "${title}" (${year}) - Tipo: ${type}`);

  try {
    let vidUrl = `${BASE_URL}/vidurl/${imdbId}/`;
    if (type === 'series') {
      const epStr = String(episode).padStart(2, '0');
      vidUrl = `${BASE_URL}/vidurl/${imdbId}-${season}x${epStr}/`;
    }

    console.log(`[PelisPedia] Consultando: ${vidUrl}`);
    const res = await fetchPelispedia(vidUrl);
    let html = res.ok ? res.body : '';

    let aesKey = html ? extractAesKey(html) : null;

    if (!aesKey && html) {
      const directStreams = await extractDirectEmbed69Streams(html, hostUrl);
      if (directStreams) {
        cache.set(cacheKey, directStreams, 15 * 60 * 1000);
        return directStreams;
      }
    }

    // Si no se encuentra el reproductor y es serie, intentar resolución por búsqueda y capítulo
    if (!aesKey && type === 'series') {
      console.log(`[PelisPedia] ID directo sin resultados, intentando búsqueda de "${title}" S${season}E${episode}...`);
      const fallbackUrl = await resolveSeriesVidUrlFallback(title, season, episode);
      if (fallbackUrl) {
        console.log(`[PelisPedia] Fallback encontrado: ${fallbackUrl}`);
        const fallbackRes = await fetchPelispedia(fallbackUrl);
        if (fallbackRes.ok) {
          html = fallbackRes.body;
          aesKey = extractAesKey(html);

          if (!aesKey) {
            const directStreams = await extractDirectEmbed69Streams(html, hostUrl);
            if (directStreams) {
              cache.set(cacheKey, directStreams, 15 * 60 * 1000);
              return directStreams;
            }
          }
        }
      }
    }

    if (!aesKey) {
      console.warn(`[PelisPedia] No se encontraron parámetros de cifrado (LINK_CHALLENGE / POW_CHALLENGE)`);
      return [];
    }

    const dataLinkMatch = html.match(/dataLink\s*=\s*(\[[\s\S]*?\]);/);
    if (!dataLinkMatch) {
      console.warn(`[PelisPedia] No se encontró el objeto dataLink`);
      return [];
    }

    const dataLink = JSON.parse(dataLinkMatch[1]);
    const streamPromises = [];

    for (const group of dataLink) {
      const langText = LANG_MAP[group.video_language] || group.video_language || 'Español';
      const embeds = group.sortedEmbeds || [];

      const vidhighEmbed = embeds.find(e => e.servername === 'vidhigh');
      const vidhideEmbed = embeds.find(e => e.servername === 'vidhide');

      if (vidhighEmbed || vidhideEmbed) {
        const vidhighUrl = vidhighEmbed ? decryptAES(vidhighEmbed.link, aesKey) : null;
        const vidhideUrl = vidhideEmbed ? decryptAES(vidhideEmbed.link, aesKey) : null;

        if (vidhighUrl || vidhideUrl) {
          streamPromises.push(
            (async () => {
              const groupStreams = [];
              if (vidhighUrl) {
                const extracted = await extractVidhighStreams(vidhighUrl, hostUrl).catch(() => null);
                if (extracted) {
                  if (extracted.hls) {
                    groupStreams.push({
                      name: 'PelisPedia',
                      title: extracted.isLegacyVidhide
                        ? `[PelisPedia] ${langText}\nVidhide • ⚡ HLS CDN Directo`
                        : `[PelisPedia] ${langText}\nVidhigh • ⚡ 1080p HD (PC/Móvil)`,
                      url: extracted.hls,
                      behaviorHints: { notWebReady: false }
                    });
                  }
                  if (extracted.tiktok) {
                    groupStreams.push({
                      name: 'PelisPedia TV',
                      title: `[PelisPedia .mov TV] ${langText}\nVidhigh • 📺 HLS v3 (.ts) para webOS`,
                      url: extracted.tiktok,
                      behaviorHints: { notWebReady: false }
                    });
                  }
                }
              }

              if (groupStreams.length > 0) return groupStreams;

              if (vidhideUrl) {
                const m3u8 = await extractVidhideM3U8(vidhideUrl, hostUrl).catch(() => null);
                if (m3u8) {
                  return [{
                    name: 'PelisPedia',
                    title: `[PelisPedia] ${langText}\nVidhide • ⚡ HLS CDN Directo`,
                    url: m3u8,
                    behaviorHints: { notWebReady: false }
                  }];
                }
              }

              return [];
            })()
          );
        }
      }
    }

    const results = await Promise.allSettled(streamPromises);
    const streams = [];

    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        if (Array.isArray(r.value)) {
          streams.push(...r.value);
        } else {
          streams.push(r.value);
        }
      }
    }

    if (streams.length > 0) {
      cache.set(cacheKey, streams, 15 * 60 * 1000);
    }

    console.log(`[PelisPedia] Streams extraídos exitosamente: ${streams.length}`);
    return streams;
  } catch (err) {
    console.error(`[PelisPedia] Error general:`, err.message);
    return [];
  }
}

module.exports = {
  name: 'PelisPedia',
  getStreams,
  _fetchCustomDns: fetchCustomDns
};

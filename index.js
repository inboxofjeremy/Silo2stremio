const express = require('express');
const cors = require('cors');
const axios = require('axios');

const app = express();
const PORT = Number(process.env.PORT) || 7000;

app.use(cors());
app.use(express.json());

const SILO_V2_ROUTES = {
  loginPath: '/api/v2/auth/login',
  verifyPinPath: '/api/v2/profiles/{profileId}/verify-pin',
  searchItemsPath: '/api/v2/catalog',
  seriesEpisodesPath: null,
  streamPath: null,
};

const PROFILE_CANDIDATES = [
  '/api/v2/profiles',
  '/api/v2/auth/profiles',
  '/api/v2/account/profiles',
  '/api/v2/me',
];

const EPISODE_SUBPATH_CANDIDATES = [
  '/api/v2/catalog/{seriesId}/episodes',
  '/api/v2/series/{seriesId}/episodes',
  '/api/v2/catalog/items/{seriesId}/episodes',
  '/api/v2/catalog/series/{seriesId}/episodes',
];

const ITEM_DETAIL_CANDIDATES = [
  '/api/v2/catalog/{itemId}',
  '/api/v2/items/{itemId}',
  '/api/v2/catalog/items/{itemId}',
];

const STREAM_CANDIDATES = [
  '/api/v2/playback/stream',
  '/api/v2/stream',
  '/api/v2/streams',
  '/api/v2/media/stream',
  '/api/v2/items/{itemId}/stream',
  '/api/v2/catalog/items/{itemId}/stream',
];

const sessionCache = new Map();
const metaCache = new Map();
const epMetaCache = new Map();
const idMapCache = new Map();
const streamCache = new Map();
const inflightLookups = new Map();

const STREAM_CACHE_TTL_MS = 60 * 1000;

const CONFIGURE_HTML = [
  '<!DOCTYPE html>',
  '<html lang="en">',
  '<head>',
  '  <meta charset="UTF-8" />',
  '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
  '  <title>Silo Native (/api/v2) - Stremio Bridge</title>',
  '  <style>',
  '    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1117; color: #e5e7eb; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }',
  '    .card { background: #181b23; border: 1px solid #2a2f3d; border-radius: 12px; padding: 28px; width: 100%; max-width: 460px; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }',
  '    h1 { font-size: 1.35rem; margin: 0 0 6px; color: #fff; }',
  '    p.sub { font-size: 0.9rem; color: #9ca3af; margin: 0 0 20px; }',
  '    label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 6px; color: #d1d5db; }',
  '    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #0f1117; color: #fff; font-size: 0.95rem; margin-bottom: 14px; }',
  '    input:focus { outline: none; border-color: #6366f1; }',
  '    .hint { font-size: 0.78rem; color: #9ca3af; margin: -10px 0 14px; }',
  '    button { width: 100%; padding: 11px; border: none; border-radius: 8px; font-size: 0.95rem; font-weight: 600; cursor: pointer; background: #6366f1; color: #fff; transition: background 0.15s; }',
  '    button:hover { background: #4f46e5; }',
  '    button:disabled { opacity: 0.6; cursor: not-allowed; }',
  '    .result { margin-top: 18px; padding: 14px; border-radius: 8px; background: #0f1117; border: 1px solid #2a2f3d; display: none; }',
  '    .result.error { border-color: #ef4444; color: #fca5a5; }',
  '    .manifest-box { word-break: break-all; font-family: monospace; font-size: 0.82rem; color: #a5b4fc; background: #141720; padding: 10px; border-radius: 6px; margin: 10px 0; }',
  '    .btn-row { display: flex; gap: 8px; margin-top: 10px; }',
  '    .btn-secondary { background: #262b38; }',
  '    .btn-secondary:hover { background: #323848; }',
  '  </style>',
  '</head>',
  '<body>',
  '  <div class="card">',
  '    <h1>Silo /api/v2 Bridge</h1>',
  '    <p class="sub">Connect your Silo Server via native /api/v2 username &amp; password.</p>',
  '    <label for="serverUrl">Silo Server Base URL</label>',
  '    <input id="serverUrl" type="url" placeholder="https://silo.nimrod.to" required />',
  '    <div class="hint">Base URL hosting /api/v2 (no trailing slash).</div>',
  '    <label for="username">Username</label>',
  '    <input id="username" type="text" placeholder="Username" required />',
  '    <label for="password">Password</label>',
  '    <input id="password" type="password" placeholder="Password" />',
  '    <label for="profileId">Profile ID (optional — auto-picked if blank)</label>',
  '    <input id="profileId" type="text" placeholder="Optional profile ID" />',
  '    <label for="pin">Profile PIN (optional)</label>',
  '    <input id="pin" type="password" placeholder="Optional PIN" />',
  '    <button id="connectBtn" onclick="connectSilo()">Generate Manifest URL</button>',
  '    <div id="errorBox" class="result error"></div>',
  '    <div id="successBox" class="result">',
  '      <div style="font-size:0.85rem;font-weight:600;color:#34d399;">Connected! Copy this Manifest URL into Stremio or AIOStreams:</div>',
  '      <div id="manifestUrl" class="manifest-box"></div>',
  '      <div class="btn-row">',
  '        <button type="button" class="btn-secondary" onclick="copyManifest()">Copy Manifest URL</button>',
  '        <button type="button" onclick="installStremio()">Install in Stremio</button>',
  '      </div>',
  '    </div>',
  '  </div>',
  '  <script>',
  '    let generatedUrl = "";',
  '    async function connectSilo() {',
  '      const btn = document.getElementById("connectBtn");',
  '      const errorBox = document.getElementById("errorBox");',
  '      const successBox = document.getElementById("successBox");',
  '      errorBox.style.display = "none";',
  '      successBox.style.display = "none";',
  '      const serverUrl = document.getElementById("serverUrl").value.trim();',
  '      const username = document.getElementById("username").value.trim();',
  '      const password = document.getElementById("password").value;',
  '      const profileId = document.getElementById("profileId").value.trim();',
  '      const pin = document.getElementById("pin").value.trim();',
  '      if (!serverUrl || !username) {',
  '        errorBox.textContent = "Please enter both Server URL and Username.";',
  '        errorBox.style.display = "block";',
  '        return;',
  '      }',
  '      btn.disabled = true;',
  '      btn.textContent = "Authenticating with /api/v2...";',
  '      try {',
  '        const res = await fetch("/api/auth", {',
  '          method: "POST",',
  '          headers: { "Content-Type": "application/json" },',
  '          body: JSON.stringify({ serverUrl, username, password, profileId, pin })',
  '        });',
  '        const data = await res.json();',
  '        if (!res.ok) throw new Error(data.error || "Login failed");',
  '        generatedUrl = window.location.origin + "/" + data.configToken + "/manifest.json";',
  '        document.getElementById("manifestUrl").textContent = generatedUrl;',
  '        successBox.style.display = "block";',
  '      } catch (err) {',
  '        errorBox.textContent = err.message;',
  '        errorBox.style.display = "block";',
  '      } finally {',
  '        btn.disabled = false;',
  '        btn.textContent = "Generate Manifest URL";',
  '      }',
  '    }',
  '    function copyManifest() {',
  '      if (!generatedUrl) return;',
  '      navigator.clipboard.writeText(generatedUrl);',
  '      alert("Manifest URL copied!");',
  '    }',
  '    function installStremio() {',
  '      if (!generatedUrl) return;',
  '      window.location.href = generatedUrl.replace("https://", "stremio://").replace("http://", "stremio://");',
  '    }',
  '  </script>',
  '</body>',
  '</html>',
].join('\n');

function formatAxiosError(err) {
  const method = (err.config?.method || 'GET').toUpperCase();
  const fullUrl = err.config?.url || '';
  const params = err.config?.params
    ? '?' + new URLSearchParams(err.config.params).toString()
    : '';
  const status = err.response?.status ?? 'NO_RESPONSE';
  const body =
    typeof err.response?.data === 'string'
      ? err.response.data.slice(0, 300)
      : JSON.stringify(err.response?.data || '').slice(0, 300);
  return `${method} ${fullUrl}${params} -> ${status} (${err.message}) ${body}`;
}

function encodeConfig(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeConfig(encoded) {
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTitle(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractToken(payload) {
  return (
    payload?.access_token ||
    payload?.accessToken ||
    payload?.token ||
    payload?.session_token ||
    payload?.data?.access_token ||
    payload?.data?.accessToken ||
    payload?.data?.token ||
    null
  );
}

async function resolveDefaultProfileId(baseUrl, authToken, loginData) {
  const fromLogin =
    loginData?.profile_id ||
    loginData?.profileId ||
    loginData?.active_profile_id ||
    loginData?.default_profile_id ||
    loginData?.user?.profile_id ||
    loginData?.data?.profile_id ||
    null;
  if (fromLogin) return String(fromLogin);

  for (const path of PROFILE_CANDIDATES) {
    try {
      const res = await axios.get(`${baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${authToken}` },
        timeout: 10000,
      });
      const list = Array.isArray(res.data)
        ? res.data
        : res.data?.profiles || res.data?.items || res.data?.data?.profiles || [];
      if (Array.isArray(list) && list.length > 0) {
        const primary = list.find((p) => p?.is_primary) || list[0];
        if (primary?.id) {
          console.log(`[SiloBridge v2] Auto-selected profile ${primary.id} from ${path}`);
          return String(primary.id);
        }
      }
      const singleId =
        res.data?.profile_id ||
        res.data?.active_profile_id ||
        res.data?.profile?.id ||
        res.data?.data?.profile_id ||
        null;
      if (singleId) {
        console.log(`[SiloBridge v2] Auto-selected profile ${singleId} from ${path}`);
        return String(singleId);
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function authenticateSiloV2(cfg) {
  const baseUrl = String(cfg.serverUrl || '').replace(/\/+$/, '');
  let loginRes;
  try {
    loginRes = await axios.post(
      `${baseUrl}${SILO_V2_ROUTES.loginPath}`,
      {
        username: cfg.username,
        password: cfg.password || '',
      },
      { timeout: 15000 }
    );
  } catch (err) {
    console.error('[SiloBridge v2] Auth failed:', formatAxiosError(err));
    throw err;
  }

  const authToken = extractToken(loginRes.data);
  if (!authToken) {
    throw new Error('Login succeeded but no token was found in response.');
  }

  let profileId = cfg.profileId ? String(cfg.profileId).trim() : null;
  if (!profileId) {
    profileId = await resolveDefaultProfileId(baseUrl, authToken, loginRes.data);
  }

  let profileToken = null;
  if (profileId && cfg.pin) {
    const pinPath = SILO_V2_ROUTES.verifyPinPath.replace('{profileId}', encodeURIComponent(profileId));
    try {
      const pinRes = await axios.post(
        `${baseUrl}${pinPath}`,
        { pin: String(cfg.pin).trim() },
        {
          headers: { Authorization: `Bearer ${authToken}` },
          timeout: 15000,
        }
      );
      profileToken =
        pinRes.data?.profile_token ||
        pinRes.data?.profileToken ||
        pinRes.data?.token ||
        pinRes.data?.data?.profile_token ||
        pinRes.data?.data?.token ||
        null;
    } catch (err) {
      console.error('[SiloBridge v2] PIN verify failed:', formatAxiosError(err));
      throw err;
    }
  }

  const session = {
    serverUrl: baseUrl,
    authToken,
    profileId,
    profileToken,
  };

  const cacheKey = `${baseUrl}::${cfg.username}::${profileId || ''}`;
  sessionCache.set(cacheKey, session);
  return session;
}

async function getValidSession(cfg, forceRefresh = false) {
  const baseUrl = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const cacheKey = `${baseUrl}::${cfg.username}::${cfg.profileId || ''}`;

  if (forceRefresh) {
    sessionCache.delete(cacheKey);
    return authenticateSiloV2(cfg);
  }

  if (sessionCache.has(cacheKey)) {
    return sessionCache.get(cacheKey);
  }

  return authenticateSiloV2(cfg);
}

function buildV2Headers(session) {
  const headers = {
    Authorization: `Bearer ${session.authToken}`,
  };
  if (session.profileId) {
    headers['X-Profile-Id'] = session.profileId;
  }
  if (session.profileToken) {
    headers['X-Profile-Token'] = session.profileToken;
  }
  return headers;
}

async function siloV2Get(cfg, path, params = {}, attempt = 0, silentError = false) {
  const session = await getValidSession(cfg, attempt > 0);
  try {
    const res = await axios.get(`${session.serverUrl}${path}`, {
      params,
      headers: buildV2Headers(session),
      timeout: 15000,
    });
    return { data: res.data, session };
  } catch (err) {
    const status = err.response?.status;
    if (!silentError) {
      console.error('[SiloBridge v2] GET failed:', formatAxiosError(err));
    }
    if ((status === 401 || status === 403) && attempt < 1) {
      await getValidSession(cfg, true);
      return siloV2Get(cfg, path, params, attempt + 1, silentError);
    }
    if (status === 429 && attempt < 2) {
      await sleep(750 * (attempt + 1));
      return siloV2Get(cfg, path, params, attempt + 1, silentError);
    }
    throw err;
  }
}

function resolveStreamRoute(baseUrl, contentId) {
  const chosenPath = SILO_V2_ROUTES.streamPath || STREAM_CANDIDATES[0];
  return `${baseUrl}${chosenPath.replace('{itemId}', encodeURIComponent(contentId))}`;
}

function parseStremioId(rawId) {
  const parts = String(rawId).split(':');
  if (parts[0].startsWith('tt')) {
    return {
      provider: 'imdb',
      id: parts[0],
      season: parts[1] !== undefined ? Number(parts[1]) : null,
      episode: parts[2] !== undefined ? Number(parts[2]) : null,
    };
  }
  const provider = ['tmdb', 'tvdb'].includes(parts[0].toLowerCase()) ? parts[0].toLowerCase() : null;
  if (provider && parts[1]) {
    return {
      provider,
      id: parts[1],
      season: parts[2] !== undefined ? Number(parts[2]) : null,
      episode: parts[3] !== undefined ? Number(parts[3]) : null,
    };
  }
  return null;
}

function matchCatalogItemId(item, provider, targetId) {
  if (!item) return false;
  const p = provider.toLowerCase();
  if (p === 'imdb' && item.imdb_id && String(item.imdb_id) === String(targetId)) return true;
  if (p === 'tmdb' && item.tmdb_id && String(item.tmdb_id) === String(targetId)) return true;
  if (p === 'tvdb' && item.tvdb_id && String(item.tvdb_id) === String(targetId)) return true;
  if (p === 'tvdb' && String(item.content_id || '').includes(`tvdb-${targetId}`)) return true;
  return false;
}

function matchAnyCandidateId(item, candidates) {
  return candidates.find((c) => matchCatalogItemId(item, c.provider, c.id)) || null;
}

async function resolveCinemetaInfo(type, baseId, season = null, episode = null) {
  const key = `${type}:${baseId}:${season || ''}:${episode || ''}`;
  if (metaCache.has(key)) return metaCache.get(key);

  try {
    const res = await axios.get(
      `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(baseId)}.json`,
      { timeout: 6000 }
    );
    const meta = res.data?.meta;
    if (meta?.name) {
      let epTitle = null;
      let epReleased = null;
      if (type === 'series' && Array.isArray(meta.videos) && season !== null && episode !== null) {
        const video = meta.videos.find(
          (v) => Number(v.season) === Number(season) && Number(v.episode) === Number(episode)
        );
        if (video) {
          epTitle = video.name || video.title || null;
          epReleased = video.released ? String(video.released).slice(0, 10) : null;
        }
      }
      const info = {
        name: meta.name,
        year: meta.releaseInfo ? parseInt(String(meta.releaseInfo).slice(0, 4), 10) : null,
        imdb_id: meta.imdb_id || (baseId.startsWith('tt') ? baseId : null),
        epTitle,
        epReleased,
      };
      metaCache.set(key, info);
      return info;
    }
  } catch {
    // Ignore Cinemeta miss
  }
  return null;
}

async function resolveEpisodeMetadata(candidates, targetSeason, targetEpisode) {
  const imdbCand = candidates.find((c) => c.provider === 'imdb');
  const tvdbCand = candidates.find((c) => c.provider === 'tvdb');
  const cacheKey = `${imdbCand?.id || ''}|${tvdbCand?.id || ''}|${targetSeason}|${targetEpisode}`;
  if (epMetaCache.has(cacheKey)) return epMetaCache.get(cacheKey);

  let epTitle = null;
  let epReleased = null;

  if (imdbCand?.id) {
    const cine = await resolveCinemetaInfo('series', imdbCand.id, targetSeason, targetEpisode);
    epTitle = cine?.epTitle || null;
    epReleased = cine?.epReleased || null;
  }

  if (!epTitle && !epReleased && (imdbCand?.id || tvdbCand?.id)) {
    try {
      const lookupUrl = imdbCand?.id
        ? `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbCand.id)}`
        : `https://api.tvmaze.com/lookup/shows?thetvdb=${encodeURIComponent(tvdbCand.id)}`;
      const showRes = await axios.get(lookupUrl, { timeout: 6000 });
      if (showRes.data?.id) {
        const epRes = await axios.get(
          `https://api.tvmaze.com/shows/${showRes.data.id}/episodebynumber?season=${Number(targetSeason)}&number=${Number(targetEpisode)}`,
          { timeout: 6000 }
        );
        epTitle = epRes.data?.name || null;
        epReleased = epRes.data?.airdate ? String(epRes.data.airdate).slice(0, 10) : null;
      }
    } catch {
      // Ignore TVMaze miss
    }
  }

  const result = { epTitle, epReleased };
  epMetaCache.set(cacheKey, result);
  return result;
}

async function resolveEquivalentIds(parsed, itemType = 'series', cfg = {}) {
  const incoming = { provider: parsed.provider, id: String(parsed.id) };
  const cacheKey = `${itemType}:${parsed.provider}:${parsed.id}`;
  if (idMapCache.has(cacheKey)) return idMapCache.get(cacheKey);

  const found = new Map([[`${incoming.provider}:${incoming.id}`, incoming]]);
  const stremioType = itemType === 'movie' ? 'movie' : 'series';
  const tmdbKey = (cfg?.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();

  if (parsed.provider === 'tmdb' && tmdbKey) {
    try {
      const tmdbPath = itemType === 'movie' ? 'movie' : 'tv';
      const res = await axios.get(
        `https://api.themoviedb.org/3/${tmdbPath}/${encodeURIComponent(parsed.id)}/external_ids`,
        { params: { api_key: tmdbKey }, timeout: 5000 }
      );
      const ext = res.data || {};
      if (ext.imdb_id && String(ext.imdb_id).startsWith('tt')) {
        found.set(`imdb:${ext.imdb_id}`, { provider: 'imdb', id: String(ext.imdb_id) });
      }
      if (ext.tvdb_id) {
        found.set(`tvdb:${ext.tvdb_id}`, { provider: 'tvdb', id: String(ext.tvdb_id) });
      }
    } catch {
      // Ignore TMDB error
    }
  }

  if (parsed.provider === 'imdb' || parsed.provider === 'tmdb') {
    const metaId = parsed.provider === 'imdb' ? parsed.id : `tmdb:${parsed.id}`;
    try {
      const res = await axios.get(
        `https://v3-cinemeta.strem.io/meta/${stremioType}/${encodeURIComponent(metaId)}.json`,
        { timeout: 5000 }
      );
      const imdbId = res.data?.meta?.imdb_id;
      if (imdbId && String(imdbId).startsWith('tt')) {
        found.set(`imdb:${imdbId}`, { provider: 'imdb', id: String(imdbId) });
      }
    } catch {
      // Ignore Cinemeta error
    }
  }

  if (itemType === 'series') {
    const imdbEntry = Array.from(found.values()).find((c) => c.provider === 'imdb');
    const tvdbEntry = Array.from(found.values()).find((c) => c.provider === 'tvdb');
    if (imdbEntry?.id || tvdbEntry?.id) {
      try {
        const lookupUrl = imdbEntry?.id
          ? `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbEntry.id)}`
          : `https://api.tvmaze.com/lookup/shows?thetvdb=${encodeURIComponent(tvdbEntry.id)}`;
        const showRes = await axios.get(lookupUrl, { timeout: 5000 });
        const tvdbId = showRes.data?.externals?.thetvdb;
        if (tvdbId) {
          found.set(`tvdb:${tvdbId}`, { provider: 'tvdb', id: String(tvdbId) });
        }
      } catch {
        // Ignore TVMaze lookup miss
      }
    }
  }

  const list = Array.from(found.values());
  idMapCache.set(cacheKey, list);
  return list;
}

async function searchSiloV2(cfg, itemType, parsed) {
  const candidates = await resolveEquivalentIds(parsed, itemType, cfg);
  const imdbCand = candidates.find((c) => c.provider === 'imdb');
  const tvdbCand = candidates.find((c) => c.provider === 'tvdb');
  const baseId = parsed.provider === 'imdb' ? parsed.id : imdbCand?.id || `${parsed.provider}:${parsed.id}`;
  const info = await resolveCinemetaInfo(
    itemType === 'movie' ? 'movie' : 'series',
    baseId,
    parsed.season,
    parsed.episode
  );
  const title = info?.name;
  const session = await getValidSession(cfg, false);

  if (!title && !tvdbCand?.id) {
    return { matches: [], candidates, session, method: 'None' };
  }

  const queryTitle = title || '';
  const { data, session: activeSession } = await siloV2Get(cfg, SILO_V2_ROUTES.searchItemsPath, {
    q: queryTitle,
    type: itemType,
    limit: 25,
  });

  const items = Array.isArray(data) ? data : data?.items || [];
  const idMatches = items.filter((item) => Boolean(matchAnyCandidateId(item, candidates)));
  const normTarget = normalizeTitle(queryTitle);
  const exactTitle = idMatches.filter((item) => normalizeTitle(item.title) === normTarget);
  const chosen = exactTitle.length > 0 ? exactTitle : idMatches;

  if (chosen.length > 0) {
    const matched = matchAnyCandidateId(chosen[0], candidates);
    return {
      matches: [chosen[0]],
      candidates,
      session: activeSession,
      method: matched ? `ExternalId(${matched.provider}:${matched.id})` : `Title(${queryTitle})`,
    };
  }

  if (itemType === 'series' && tvdbCand?.id) {
    return {
      matches: [{ content_id: `series-tvdb-${tvdbCand.id}`, title: queryTitle || `TVDB ${tvdbCand.id}` }],
      candidates,
      session: activeSession,
      method: `SyntheticTVDB(${tvdbCand.id})`,
    };
  }

  return { matches: [], candidates, session: activeSession, method: 'None' };
}

function extractInlineEpisodes(seriesItem) {
  if (!seriesItem || typeof seriesItem !== 'object') return [];
  const list = [];
  if (Array.isArray(seriesItem.episodes)) {
    list.push(...seriesItem.episodes);
  }
  if (Array.isArray(seriesItem.seasons)) {
    for (const s of seriesItem.seasons) {
      if (Array.isArray(s?.episodes)) {
        list.push(...s.episodes);
      }
    }
  }
  return list;
}

function extractTvdbSeriesId(seriesItem, candidates = []) {
  const fromContentId = String(seriesItem?.content_id || '').match(/tvdb-(\d+)/i)?.[1];
  if (fromContentId) return fromContentId;
  if (seriesItem?.tvdb_id) return String(seriesItem.tvdb_id);
  const cand = candidates.find((c) => c.provider === 'tvdb');
  return cand?.id ? String(cand.id) : null;
}

async function fetchItemByDirectId(cfg, itemId) {
  let latestSession = await getValidSession(cfg, false);
  for (const tpl of ITEM_DETAIL_CANDIDATES) {
    const path = tpl.replace('{itemId}', encodeURIComponent(itemId));
    try {
      const res = await siloV2Get(cfg, path, {}, 0, true);
      latestSession = res.session;
      const item = res.data?.item || res.data;
      if (item && (item.content_id || item.id || item.title)) {
        return { item: { ...item, content_id: item.content_id || item.id || itemId }, session: latestSession };
      }
    } catch {
      // Try next candidate
    }
  }
  return { item: null, session: latestSession };
}

async function getEpisodesV2(cfg, seriesItem, targetSeason, targetEpisode, meta = null, candidates = []) {
  const seriesContentId = seriesItem.content_id;
  const seriesTitle = seriesItem.title || '';
  const targetEpNorm = normalizeTitle(meta?.epTitle);
  const targetDate = meta?.epReleased ? String(meta.epReleased).slice(0, 10) : null;

  const rankMetaMatches = (items) => {
    if (!targetEpNorm) return items;
    const exact = items.filter((ep) => normalizeTitle(ep.title) === targetEpNorm);
    return exact.length > 0 ? exact : items;
  };

  const matchesEpisodeMeta = (ep) => {
    const epNorm = normalizeTitle(ep.title);
    const epDate = String(ep.air_date || '').slice(0, 10);
    if (
      targetEpNorm &&
      epNorm &&
      (epNorm === targetEpNorm || epNorm.includes(targetEpNorm) || targetEpNorm.includes(epNorm))
    ) {
      return true;
    }
    if (targetDate && epDate && epDate === targetDate) {
      return true;
    }
    return false;
  };

  const pickEpisode = (items) => {
    const exactNum = items.filter(
      (ep) =>
        Number(ep.season_number) === Number(targetSeason) &&
        Number(ep.episode_number) === Number(targetEpisode)
    );
    if (exactNum.length > 0) return exactNum;

    const suffixMatches = items.filter((ep) =>
      String(ep.content_id || '').endsWith(`-${Number(targetSeason)}-${Number(targetEpisode)}`)
    );
    if (suffixMatches.length > 0) return suffixMatches;

    return rankMetaMatches(items.filter(matchesEpisodeMeta));
  };

  let latestSession = await getValidSession(cfg, false);

  // 1. Check inline episodes if included on the series catalog item
  const inlineEps = extractInlineEpisodes(seriesItem);
  if (inlineEps.length > 0) {
    const found = pickEpisode(inlineEps);
    if (found.length > 0) {
      return { episodes: found, session: latestSession };
    }
  }

  // 2. Try direct episode content_id lookup when TVDB series ID is known (e.g. episode-tvdb-485972-1-1)
  const tvdbSeriesId = extractTvdbSeriesId(seriesItem, candidates);
  if (tvdbSeriesId) {
    const directEpId = `episode-tvdb-${tvdbSeriesId}-${Number(targetSeason)}-${Number(targetEpisode)}`;
    try {
      const catById = await siloV2Get(cfg, SILO_V2_ROUTES.searchItemsPath, { id: directEpId }, 0, true);
      latestSession = catById.session;
      const items = Array.isArray(catById.data) ? catById.data : catById.data?.items || [];
      const found = pickEpisode(items);
      if (found.length > 0) {
        return { episodes: found, session: latestSession };
      }
    } catch {
      // Fall through
    }

    const directRes = await fetchItemByDirectId(cfg, directEpId);
    latestSession = directRes.session;
    if (directRes.item) {
      return { episodes: [directRes.item], session: latestSession };
    }
  }

  // 3. Query /api/v2/catalog using series title (with and without type=episode)
  if (seriesTitle) {
    for (const params of [
      { q: seriesTitle, type: 'episode', limit: 200 },
      { q: seriesTitle, limit: 200 },
    ]) {
      try {
        const catRes = await siloV2Get(cfg, SILO_V2_ROUTES.searchItemsPath, params, 0, true);
        latestSession = catRes.session;
        const catItems = Array.isArray(catRes.data) ? catRes.data : catRes.data?.items || [];
        const found = pickEpisode(catItems);
        if (found.length > 0) {
          return { episodes: found, session: latestSession };
        }
      } catch {
        // Try next query variant
      }
    }
  }

  // 4. Try known or candidate sub-routes for series episodes
  const subPathList = SILO_V2_ROUTES.seriesEpisodesPath
    ? [SILO_V2_ROUTES.seriesEpisodesPath]
    : EPISODE_SUBPATH_CANDIDATES;

  for (const subTemplate of subPathList) {
    const epPath = subTemplate.replace('{seriesId}', encodeURIComponent(seriesContentId));
    try {
      const subRes = await siloV2Get(cfg, epPath, { season_number: targetSeason }, 0, true);
      latestSession = subRes.session;
      if (!SILO_V2_ROUTES.seriesEpisodesPath) {
        SILO_V2_ROUTES.seriesEpisodesPath = subTemplate;
        console.log(`[SiloBridge v2] Discovered episodes path: ${subTemplate}`);
      }
      const subItems = Array.isArray(subRes.data) ? subRes.data : subRes.data?.items || [];
      const found = pickEpisode(subItems);
      if (found.length > 0) {
        return { episodes: found, session: latestSession };
      }
    } catch {
      // Try next candidate
    }
  }

  return { episodes: [], session: latestSession };
}

function buildStreamCardsV2(item, session, seriesTitle = '') {
  const contentId = item.content_id;
  const versions = Array.isArray(item.versions) && item.versions.length > 0 ? item.versions : [null];
  const baseStreamUrl = resolveStreamRoute(session.serverUrl, contentId);

  return versions.map((ver) => {
    const specParts = [
      ver?.resolution,
      ver?.codec_video,
      ver?.codec_audio,
      ver?.container,
      ver?.edition,
    ].filter(Boolean);

    const query = new URLSearchParams({ content_id: contentId });
    if (ver?.file_id) query.set('file_id', ver.file_id);
    query.set('token', session.authToken);

    return {
      name: ver?.resolution ? `Silo ${ver.resolution}` : 'Silo',
      title: `${seriesTitle || item.title || 'Silo Stream'}\n${specParts.join(' · ') || 'Direct Play'}`,
      url: `${baseStreamUrl}?${query.toString()}`,
      behaviorHints: {
        notWebReady: false,
        bingeGroup: 'silo-v2',
      },
    };
  });
}

function getManifest(configured = false) {
  return {
    id: 'org.silo.stremio.bridge.v2',
    version: '2.0.0-alpha',
    name: 'Silo Server (v2)',
    description: 'Native /api/v2 stream resolver for Silo Server',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:', 'tvdb:'],
    catalogs: [],
    behaviorHints: {
      configurable: true,
      configurationRequired: !configured,
    },
  };
}

app.get('/', (_req, res) => res.redirect('/configure'));
app.get('/manifest.json', (_req, res) => res.json(getManifest(false)));
app.get('/:config/manifest.json', (req, res) => {
  const cfg = decodeConfig(req.params.config);
  res.json(getManifest(Boolean(cfg?.serverUrl && cfg?.username)));
});

app.post('/api/auth', async (req, res) => {
  const { serverUrl, username, password, profileId, pin } = req.body || {};
  if (!serverUrl || !username) {
    return res.status(400).json({ error: 'Server URL and Username are required.' });
  }
  try {
    await authenticateSiloV2({ serverUrl, username, password, profileId, pin });
    const tokenConfig = encodeConfig({
      serverUrl: serverUrl.replace(/\/+$/, ''),
      username,
      password: password || '',
      profileId: profileId || '',
      pin: pin || '',
    });
    return res.json({ configToken: tokenConfig });
  } catch (err) {
    return res.status(err.response?.status || 500).json({
      error: err.response?.data?.message || err.response?.data?.error || err.message,
    });
  }
});

async function computeStreams(cfg, type, id) {
  const parsed = parseStremioId(id);
  if (!parsed) return [];

  const itemType = type === 'movie' ? 'movie' : 'series';
  const { matches: foundItems, candidates, session, method } = await searchSiloV2(cfg, itemType, parsed);

  let matches = [];
  let activeSession = session;

  if (type === 'movie') {
    matches = foundItems;
  } else if (type === 'series' && parsed.season !== null && parsed.episode !== null) {
    const epMeta = await resolveEpisodeMetadata(candidates, parsed.season, parsed.episode);
    for (const series of foundItems) {
      const epRes = await getEpisodesV2(cfg, series, parsed.season, parsed.episode, epMeta, candidates);
      activeSession = epRes.session;
      matches.push(...epRes.episodes);
    }
  }

  console.log(`[SiloBridge v2] ${type} ${id} via [${method}] -> ${matches.length} item(s)`);
  return matches.flatMap((item) => buildStreamCardsV2(item, activeSession, foundItems[0]?.title));
}

app.get('/:config/stream/:type/:id.json', async (req, res) => {
  const { config, type, id } = req.params;
  const cfg = decodeConfig(config);
  if (!cfg?.serverUrl || !cfg?.username) {
    return res.json({ streams: [] });
  }

  const cacheKey = `${config}::${type}::${id}`;
  const now = Date.now();
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return res.json({ streams: cached.streams });
  }

  if (inflightLookups.has(cacheKey)) {
    try {
      return res.json({ streams: await inflightLookups.get(cacheKey) });
    } catch {
      return res.json({ streams: [] });
    }
  }

  const promise = (async () => {
    try {
      const streams = await computeStreams(cfg, type, id);
      streamCache.set(cacheKey, { expiresAt: Date.now() + STREAM_CACHE_TTL_MS, streams });
      return streams;
    } catch (err) {
      console.error('[SiloBridge v2] Stream lookup failed:', formatAxiosError(err));
      return [];
    } finally {
      inflightLookups.delete(cacheKey);
    }
  })();

  inflightLookups.set(cacheKey, promise);
  return res.json({ streams: await promise });
});

app.get(['/configure', '/:config/configure'], (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(CONFIGURE_HTML);
});

app.listen(PORT, () => {
  console.log(`Silo /api/v2 Stremio Bridge running on port ${PORT}`);
});

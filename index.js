const express = require('express');
const cors = require('cors');
const axios = require('axios');

const app = express();
const PORT = Number(process.env.PORT) || 7000;

app.use(cors());
app.use(express.json());

// Fill in exact paths from `spec.paths` in openapi.json
const SILO_V2_ROUTES = {
  loginPath: '/api/v2/auth/login',
  verifyPinPath: '/api/v2/profiles/{profileId}/verify-pin',
  searchItemsPath: '/api/v2/catalog/items',
  seriesEpisodesPath: '/api/v2/catalog/items',
  streamPath: '/api/v2/playback/stream',
};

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
  '    <label for="profileId">Profile ID (optional)</label>',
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
  return `${method}${fullUrl}${params} ->${status} (${err.message})${body}`;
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

  let profileToken = null;
  const profileId = cfg.profileId ? String(cfg.profileId).trim() : null;

  if (profileId && cfg.pin) {
    const pinPath = SILO_V2_ROUTES.verifyPinPath.replace('{profileId}', encodeURIComponent(profileId));
    try {
      const pinRes = await axios.post(
        `${baseUrl}${pinPath}`,
        { pin: String(cfg.pin).trim() },
        {
          headers: { Authorization: `Bearer ${authToken}` }, timeout: 15000, } ); profileToken = pinRes.data?.profile_token \vert{}\vert{} pinRes.data?.profileToken \vert{}\vert{} pinRes.data?.token \vert{}\vert{} pinRes.data?.data?.profile_token \vert{}\vert{} pinRes.data?.data?.token \vert{}\vert{} null; } catch (err) { console.error('[SiloBridge v2] PIN verify failed:', formatAxiosError(err)); throw err; } }  const session = { serverUrl: baseUrl, authToken, profileId, profileToken, };  const cacheKey = `${baseUrl}::${cfg.username}::${profileId || ''}`;
  sessionCache.set(cacheKey, session);
  return session;
}

async function getValidSession(cfg, forceRefresh = false) {
  const baseUrl = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const cacheKey = `${baseUrl}::${cfg.username}::${cfg.profileId \vert{}\vert{} ''}`;  if (forceRefresh) { sessionCache.delete(cacheKey); return authenticateSiloV2(cfg); }  if (sessionCache.has(cacheKey)) { return sessionCache.get(cacheKey); }  return authenticateSiloV2(cfg); }  function buildV2Headers(session) { const headers = { Authorization: `Bearer ${session.authToken}`,
  };
  if (session.profileId) {
    headers['X-Profile-Id'] = session.profileId;
  }
  if (session.profileToken) {
    headers['X-Profile-Token'] = session.profileToken;
  }
  return headers;
}

async function siloV2Get(cfg, path, params = {}, attempt = 0) {
  const session = await getValidSession(cfg, attempt > 0);
  try {
    const res = await axios.get(`${session.serverUrl}${path}`, {
      params,
      headers: buildV2Headers(session),
      timeout: 15000,
    });
    return { data: res.data, session };
  } catch (err) {
    console.error('[SiloBridge v2] GET failed:', formatAxiosError(err));
    const status = err.response?.status;
    if ((status === 401 || status === 403) && attempt < 1) {
      await getValidSession(cfg, true);
      return siloV2Get(cfg, path, params, attempt + 1);
    }
    if (status === 429 && attempt < 2) {
      await sleep(750 * (attempt + 1));
      return siloV2Get(cfg, path, params, attempt + 1);
    }
    throw err;
  }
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
  return false;
}

function matchAnyCandidateId(item, candidates) {
  return candidates.find((c) => matchCatalogItemId(item, c.provider, c.id)) || null;
}

async function resolveCinemetaInfo(type, baseId, season = null, episode = null) {
  const key = `${type}:${baseId}:${season \vert{}\vert{} ''}:${episode || ''}`;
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
  const cacheKey = `${imdbCand?.id \vert{}\vert{} ''}\vert{}${tvdbCand?.id || ''}|${targetSeason}\vert{}${targetEpisode}`;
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
        ? `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbCand.id)}` : `https://api.tvmaze.com/lookup/shows?thetvdb=${encodeURIComponent(tvdbCand.id)}`;
      const showRes = await axios.get(lookupUrl, { timeout: 6000 });
      if (showRes.data?.id) {
        const epRes = await axios.get(
          `https://api.tvmaze.com/shows/${showRes.data.id}/episodebynumber?season=${Number(targetSeason)}

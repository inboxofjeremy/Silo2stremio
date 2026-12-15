
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT) || 7000;

app.use(cors());
app.use(express.json());

// Silo API v2 routes verified against the supplied OpenAPI document.
const SILO_V2_ROUTES = {
  loginPath: '/api/v2/auth/login',
  verifyPinPath: '/api/v2/profiles/{profileId}/verify-pin',
  refreshPath: '/api/v2/auth/refresh',
  searchItemsPath: '/api/v2/catalog',
  seriesSeasonsPath: '/api/v2/catalog/series/{seriesId}/seasons',
  seriesEpisodesPath: '/api/v2/catalog/series/{seriesId}/seasons/{seasonNumber}/episodes',
  playbackStartPath: '/api/v2/playback/start',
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
  '    input:focus, select:focus { outline: none; border-color: #6366f1; }',
  '    select { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #374151; background:#0f1117; color:#fff; font-size:.95rem; margin-bottom:14px; }',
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
  '    <button type="button" id="loadProfilesBtn" class="btn-secondary" onclick="loadProfiles()">Find my Silo profiles</button>',
  '    <label for="profileId" style="margin-top:14px">Choose Profile</label>',
  '    <select id="profileId" disabled><option value="">Find profiles first</option></select>',
  '    <label for="pin">Profile PIN (optional)</label>',
  '    <input id="pin" type="password" placeholder="Optional PIN" />',
  '    <label for="addonName">Name to display in Stremio</label>',
  '    <input id="addonName" type="text" placeholder="e.g. Main Silo" maxlength="50" />',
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
  '    async function loadProfiles() {',
  '      const btn = document.getElementById("loadProfilesBtn");',
  '      const errorBox = document.getElementById("errorBox");',
  '      const serverUrl = document.getElementById("serverUrl").value.trim();',
  '      const username = document.getElementById("username").value.trim();',
  '      const password = document.getElementById("password").value;',
  '      errorBox.style.display = "none";',
  '      if (!serverUrl || !username || !password) { errorBox.textContent = "Enter your Silo server URL, username, and password first."; errorBox.style.display = "block"; return; }',
  '      btn.disabled = true; btn.textContent = "Finding profiles...";',
  '      try {',
  '        const res = await fetch("/api/profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serverUrl, username, password }) });',
  '        const data = await res.json(); if (!res.ok) throw new Error(data.error || "Could not load profiles");',
  '        const select = document.getElementById("profileId"); select.innerHTML = "";',
  '        for (const profile of data.profiles || []) { const option = document.createElement("option"); option.value = profile.id; option.textContent = profile.name + (profile.is_primary ? " (Primary)" : "") + (profile.has_pin ? " — PIN required" : ""); select.appendChild(option); }',
  '        if (!select.options.length) throw new Error("Silo returned no profiles for this account.");',
  '        select.disabled = false; const primary = (data.profiles || []).find(p => p.is_primary); if (primary) select.value = primary.id;',
  '      } catch (err) { errorBox.textContent = err.message; errorBox.style.display = "block"; }',
  '      finally { btn.disabled = false; btn.textContent = "Find my Silo profiles"; }',
  '    }',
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
  '      const addonName = document.getElementById("addonName").value.trim();',
  '      if (!serverUrl || !username || !profileId) {',
  '        errorBox.textContent = "Enter your server URL and username, then click Find my Silo profiles and choose one.";',
  '        errorBox.style.display = "block";',
  '        return;',
  '      }',
  '      btn.disabled = true;',
  '      btn.textContent = "Authenticating with /api/v2...";',
  '      try {',
  '        const res = await fetch("/api/auth", {',
  '          method: "POST",',
  '          headers: { "Content-Type": "application/json" },',
  '          body: JSON.stringify({ serverUrl, username, password, profileId, pin, addonName })',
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

function configKey() {
  const secret = process.env.CONFIG_SECRET;
  if (!secret || secret.length < 32) throw new Error('CONFIG_SECRET is missing or too short. Set a stable secret in Render environment variables.');
  return crypto.createHash('sha256').update(secret).digest();
}

function encodeConfig(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', configKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

function decodeConfig(encoded) {
  try {
    const raw = Buffer.from(encoded, 'base64url');
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', configKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const clear = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    return JSON.parse(clear.toString('utf8'));
  } catch { return null; }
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

async function authenticateSiloV2(cfg) {
  const baseUrl = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const loginRes = await axios.post(`${baseUrl}${SILO_V2_ROUTES.loginPath}`, {
    username: cfg.username, password: cfg.password,
  }, { timeout: 20000 });
  const tokens = loginRes.data || {};
  if (!tokens.access_token || !tokens.refresh_token) throw new Error('Silo login did not return the expected access_token and refresh_token.');
  const profileId = String(cfg.profileId || '').trim();
  if (!profileId) throw new Error('Profile ID is required by Silo catalog and playback endpoints.');
  let profileToken = null;
  if (cfg.pin) {
    const pinPath = SILO_V2_ROUTES.verifyPinPath.replace('{profileId}', encodeURIComponent(profileId));
    const pinRes = await axios.post(`${baseUrl}${pinPath}`, { pin: String(cfg.pin) }, {
      headers: { Authorization: `Bearer ${tokens.access_token}` }, timeout: 15000,
    });
    if (!pinRes.data?.valid || !pinRes.data?.profile_token) throw new Error('Silo rejected the profile PIN. No automatic PIN retry was attempted.');
    profileToken = pinRes.data.profile_token;
  }
  const session = {
    serverUrl: baseUrl, authToken: tokens.access_token, refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
    profileId, profileToken,
  };
  sessionCache.set(`${baseUrl}::${cfg.username}::${profileId}`, session);
  return session;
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
async function getValidSession(cfg, forceRefresh = false) {
  const baseUrl = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const cacheKey = `${baseUrl}::${cfg.username}::${cfg.profileId || ''}`;
  let session = sessionCache.get(cacheKey);
  if (!session) return authenticateSiloV2(cfg);
  if (!forceRefresh && Date.now() < session.expiresAt - 60000) return session;
  try {
    const refreshed = await axios.post(`${baseUrl}${SILO_V2_ROUTES.refreshPath}`, { refresh_token: session.refreshToken }, { timeout: 15000 });
    session.authToken = refreshed.data.access_token;
    session.refreshToken = refreshed.data.refresh_token;
    session.expiresAt = Date.now() + Number(refreshed.data.expires_in || 3600) * 1000;
    return session;
  } catch (err) {
    sessionCache.delete(cacheKey);
    throw new Error('Silo session refresh failed. Re-open the addon configuration and connect again.');
  }
}

async function siloV2Get(cfg, path, params = {}, attempt = 0) {
  const session = await getValidSession(cfg, false);
  try {
    const res = await axios.get(`${session.serverUrl}${path}`, {
      params,
      headers: buildV2Headers(session),
      timeout: 15000,
    });
    return { data: res.data, session };
  } catch (err) {
    const status = err.response?.status;
    if (status === 401 && attempt < 1) {
      await getValidSession(cfg, true);
      return siloV2Get(cfg, path, params, attempt + 1);
    }
    if (status === 429 && attempt < 2) {
      await sleep(750 * (attempt + 1));
      return siloV2Get(cfg, path, params, attempt + 1);
    }
    console.error(
      '[SiloBridge] Failed Silo GET:',
      `${session.serverUrl}${path}`,
      'HTTP:',
      status,
      'Response:',
      JSON.stringify(err.response?.data ?? null)
    );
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

// Matches Silo native AdminCatalogItem fields (imdb_id, tmdb_id, tvdb_id)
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

  const list = Array.from(found.values());
  idMapCache.set(cacheKey, list);
  return list;
}

async function searchSiloV2(cfg, itemType, parsed) {
  const candidates = await resolveEquivalentIds(parsed, itemType, cfg);
  const imdbCand = candidates.find((c) => c.provider === 'imdb');
  const baseId = parsed.provider === 'imdb' ? parsed.id : imdbCand?.id || `${parsed.provider}:${parsed.id}`;
  const info = await resolveCinemetaInfo(
    itemType === 'movie' ? 'movie' : 'series',
    baseId,
    parsed.season,
    parsed.episode
  );
  const title = info?.name;
  const session = await getValidSession(cfg, false);

  if (!title) {
    return { matches: [], candidates, session, method: 'None' };
  }

  const { data, session: activeSession } = await siloV2Get(cfg, SILO_V2_ROUTES.searchItemsPath, {
    source: 'query', q: title, type: itemType,
  });

  const items = Array.isArray(data) ? data : data?.items || [];
  const idMatches = items.filter((item) => Boolean(matchAnyCandidateId(item, candidates)));
  const normTarget = normalizeTitle(title);
  const exactTitle = idMatches.filter((item) => normalizeTitle(item.title) === normTarget);
  const chosen = exactTitle.length > 0 ? exactTitle : idMatches;

  if (chosen.length > 0) {
    const matched = matchAnyCandidateId(chosen[0], candidates);
    return {
      matches: [chosen[0]],
      candidates,
      session: activeSession,
      method: matched ? `ExternalId(${matched.provider}:${matched.id})` : `Title(${title})`,
    };
  }

  return { matches: [], candidates, session: activeSession, method: 'None' };
}

async function resolveRequestedEpisodeExternalIds(cfg, candidates, targetSeason, targetEpisode) {
  const tmdbSeries = (candidates || []).find((c) => c.provider === 'tmdb');
  const tmdbKey = (cfg?.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();

  if (!tmdbSeries?.id || !tmdbKey) {
    console.log(
      '[SiloBridge DEBUG] Episode external-ID lookup unavailable:',
      !tmdbSeries?.id ? 'no TMDB series ID' : 'TMDB_API_KEY is not configured'
    );
    return null;
  }

  try {
    const base = `https://api.themoviedb.org/3/tv/${encodeURIComponent(tmdbSeries.id)}/season/${encodeURIComponent(String(targetSeason))}/episode/${encodeURIComponent(String(targetEpisode))}`;
    const params = { api_key: tmdbKey };

    const [episodeRes, externalRes] = await Promise.all([
      axios.get(base, { params, timeout: 7000 }),
      axios.get(`${base}/external_ids`, { params, timeout: 7000 }),
    ]);

    const episode = episodeRes.data || {};
    const external = externalRes.data || {};
    const ids = {
      tmdb: episode.id ? String(episode.id) : null,
      imdb: external.imdb_id ? String(external.imdb_id) : null,
      tvdb: external.tvdb_id ? String(external.tvdb_id) : null,
    };
    const usable = Object.values(ids).some(Boolean);

    console.log('[SiloBridge DEBUG] Requested episode external IDs:', ids);
    return usable ? ids : null;
  } catch (err) {
    console.error(
      '[SiloBridge] TMDB episode external-ID lookup failed:',
      err.response?.status || '',
      err.response?.data || err.message
    );
    return null;
  }
}

function episodeMatchesExternalIds(ep, ids) {
  if (!ep || !ids) return false;
  return Boolean(
    (ids.imdb && ep.imdb_id && String(ep.imdb_id).replace(/^tt/i, '') === ids.imdb.replace(/^tt/i, '')) ||
    (ids.tmdb && ep.tmdb_id && String(ep.tmdb_id) === ids.tmdb) ||
    (ids.tvdb && ep.tvdb_id && String(ep.tvdb_id) === ids.tvdb)
  );
}

async function getEpisodesV2(cfg, seriesContentId, targetSeason, targetEpisode, meta = null) {
  let seasonResults = [];
  let activeSession = null;

  const requestedIds = await resolveRequestedEpisodeExternalIds(
    cfg,
    meta?.seriesCandidates || [],
    targetSeason,
    targetEpisode
  );

  if (requestedIds) {
    const seasonsPath = SILO_V2_ROUTES.seriesSeasonsPath.replace(
      '{seriesId}',
      encodeURIComponent(seriesContentId)
    );

    const seasonsResult = await siloV2Get(cfg, seasonsPath);
    activeSession = seasonsResult.session || activeSession;

    const seasonsData = seasonsResult.data || {};
    const seasons = Array.isArray(seasonsData)
      ? seasonsData
      : (seasonsData.items || []);

    console.log(
      '[SiloBridge DEBUG] Silo seasons:',
      seasons.map((s) => ({
        season_number: s.season_number,
        episode_count: s.episode_count
      }))
    );

    // Search every Silo season because Silo and Stremio can use different numbering.
    for (let i = 0; i < seasons.length; i += 5) {
      const batch = seasons.slice(i, i + 5);

      const batchResults = await Promise.all(
        batch.map(async (season) => {
          const path = SILO_V2_ROUTES.seriesEpisodesPath
            .replace('{seriesId}', encodeURIComponent(seriesContentId))
            .replace('{seasonNumber}', encodeURIComponent(String(season.season_number)));

          try {
            const result = await siloV2Get(cfg, path);

            const data = result.data || {};
            const episodes = Array.isArray(data) ? data : (data.items || []);

            console.log(
              '[SiloBridge DEBUG] Silo season loaded:',
              season.season_number,
              'episodes:',
              episodes.length
            );

            if (Number(season.season_number) === 2026) {
              console.log(
                '[SiloBridge DEBUG] Silo Season 2026 episode IDs:',
                episodes.map((ep) => ({
                  season_number: ep.season_number ?? season.season_number,
                  episode_number: ep.episode_number,
                  content_id: ep.content_id,
                  imdb_id: ep.imdb_id || null,
                  tmdb_id: ep.tmdb_id || null,
                  tvdb_id: ep.tvdb_id || null
                }))
              );
            }

            return { result, episodes };
          } catch (err) {
            console.error(
              '[SiloBridge] Season episode lookup failed:',
              season.season_number,
              err.response?.status || '',
              err.response?.data || err.message
            );

            return null;
          }
        })
      );

      for (const seasonResult of batchResults) {
        if (!seasonResult) continue;

        activeSession = seasonResult.result.session || activeSession;
        seasonResults.push(...seasonResult.episodes);
      }
    }

    console.log(
      '[SiloBridge DEBUG] Total Silo episodes collected:',
      seasonResults.length
    );
  }

  let matched = requestedIds
    ? seasonResults.filter((ep) => episodeMatchesExternalIds(ep, requestedIds))
    : [];

  // If external IDs cannot be obtained, use only the exact requested numbering.
  // Never use title or air-date matching: those can select the wrong recording.
  if (!requestedIds) {
    const epPath = SILO_V2_ROUTES.seriesEpisodesPath
      .replace('{seriesId}', encodeURIComponent(seriesContentId))
      .replace('{seasonNumber}', encodeURIComponent(String(targetSeason)));

    const result = await siloV2Get(cfg, epPath);
    activeSession = result.session || activeSession;

    const data = result.data || {};
    const items = Array.isArray(data) ? data : (data.items || []);

    matched = items.filter(
      (ep) =>
        Number(ep.season_number) === Number(targetSeason) &&
        Number(ep.episode_number) === Number(targetEpisode)
    );
  }

  if (requestedIds && !matched.length) {
    console.log(
      '[SiloBridge DEBUG] No Silo episode matched the requested external IDs; refusing title/date fallback.'
    );
  }

  const hydrated = [];

  for (const ep of matched) {
    try {
      const watchPath = `/api/v2/watch/${encodeURIComponent(ep.content_id)}`;
      const watchResult = await siloV2Get(cfg, watchPath);
      activeSession = watchResult.session || activeSession;

      const watchData = watchResult.data || {};
      hydrated.push({ ...ep, ...watchData });

      console.log(
        '[SiloBridge DEBUG] Episode watch data:',
        ep.title,
        'versions:',
        Array.isArray(watchData.versions) ? watchData.versions.length : 0
      );
    } catch (err) {
      console.error(
        '[SiloBridge] Episode watch lookup failed:',
        ep.title,
        err.response?.status || '',
        err.response?.data || err.message
      );
    }
  }

  return { episodes: hydrated, session: activeSession };
}

      for (const seasonResult of batchResults) {
        if (!seasonResult) continue;
        activeSession = seasonResult.session || activeSession;
        const data = seasonResult.data || {};
        const episodes = Array.isArray(data) ? data : (data.items || []);
        seasonResults.push(...episodes);
      }
    }
  }

  let matched = requestedIds
    ? seasonResults.filter((ep) => episodeMatchesExternalIds(ep, requestedIds))
    : [];

  // If external IDs cannot be obtained, use only the exact requested numbering.
  // Never use title or air-date matching: those can select the wrong recording.
  if (!requestedIds) {
    const epPath = SILO_V2_ROUTES.seriesEpisodesPath
      .replace('{seriesId}', encodeURIComponent(seriesContentId))
      .replace('{seasonNumber}', encodeURIComponent(String(targetSeason)));
    const result = await siloV2Get(cfg, epPath);
    activeSession = result.session || activeSession;
    const data = result.data || {};
    const items = Array.isArray(data) ? data : (data.items || []);
    matched = items.filter(
      (ep) =>
        Number(ep.season_number) === Number(targetSeason) &&
        Number(ep.episode_number) === Number(targetEpisode)
    );
  }

  if (requestedIds && !matched.length) {
    console.log(
      '[SiloBridge DEBUG] No Silo episode matched the requested external IDs; refusing title/date fallback.'
    );
  }

  const hydrated = [];
  for (const ep of matched) {
    try {
      const watchPath = `/api/v2/watch/${encodeURIComponent(ep.content_id)}`;
      const watchResult = await siloV2Get(cfg, watchPath);
      activeSession = watchResult.session || activeSession;

      const watchData = watchResult.data || {};
      hydrated.push({ ...ep, ...watchData });

      console.log(
        '[SiloBridge DEBUG] Episode watch data:',
        ep.title,
        'versions:',
        Array.isArray(watchData.versions) ? watchData.versions.length : 0
      );
    } catch (err) {
      console.error(
        '[SiloBridge] Episode watch lookup failed:',
        ep.title,
        err.response?.status || '',
        err.response?.data || err.message
      );
    }
  }

  return { episodes: hydrated, session: activeSession };
}

const mediaTargets = new Map();

function playbackRequestBody(profileId, fileId, installationId) {
  return {
    installation_id: String(installationId),
    protocol_version: 3,
    client_features: ['hls'],
    file_id: String(fileId),
    profile_id: String(profileId),
    playback_attempt_id: crypto.randomUUID(),
    quality_preference: 'auto',
    subtitle_fidelity_preference: 'compatible',
    client_capabilities: {
      video_evidence: 'declared',
      audio_evidence: 'declared',
      codecs_video: ['h264', 'hevc'],
      codecs_video_hardware: [],
      codecs_audio: ['aac', 'ac3', 'eac3'],
      containers: ['mp4', 'mkv'],
      hdr: false,
    },
    client_playback_context: {
      protocol_version: 3,
      form_factor: 'tv',
      app_version: '1.0.0',
      device: {},
      output: {},
      deliveries: {},
    },
  };
}

async function createPlaybackStream(cfg, item, version, title, addonBaseUrl, season = null, episode = null) {
  const session = await getValidSession(cfg);
  const fileId = version?.media_file_id || version?.file_id;
  if (!fileId) return null;

  const response = await axios.post(
    `${session.serverUrl}/api/v2/direct-download/links`,
    { file_id: String(fileId) },
    { headers: buildV2Headers(session), timeout: 30000 }
  );

  const link = response.data || {};
  if (!link.url || !link.expires_at) {
    console.warn('[SiloBridge] Silo did not return a valid original-file link.');
    return null;
  }

  const target = new URL(link.url, session.serverUrl).toString();
  const mediaKey = crypto.randomBytes(18).toString('base64url');
  const expiresAt = Date.parse(link.expires_at);

  mediaTargets.set(mediaKey, {
    url: target,
    headers: {},
    serverUrl: session.serverUrl,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60 * 1000,
  });

  const parts = [
    version?.resolution,
    version?.codec_video,
    version?.codec_audio,
    version?.container,
    version?.edition
  ].filter(Boolean);

  const isEpisode = Number.isInteger(season) && Number.isInteger(episode);

  const displayTitle = isEpisode
    ? `${title || 'Silo'}\nSE${String(season).padStart(2, '0')} - E${String(episode).padStart(2, '0')}`
    : `${title || item.title || 'Silo'}`;

console.log('[SiloBridge DEBUG] Stream display:', {
  title: title,
  season: season,
  episode: episode,
  itemTitle: item.title
});
  return {
name: '\u200B',
  title: isEpisode
    ? `${title || item.title || 'Silo'}\nSE${season} * EP${String(episode).padStart(2, '0')}\n${cfg?.addonName || 'Silo'}`
    : `${title || item.title || 'Silo'}\n${cfg?.addonName || 'Silo'}`,
  url: `${addonBaseUrl}/__media/${mediaKey}`,
  behaviorHints: { notWebReady: false, bingeGroup: 'silo-original' },
};
}


async function buildStreamCardsV2(item, cfg, addonBaseUrl, seriesTitle = '', seriesId = null) {
  const versions = Array.isArray(item.versions) ? item.versions : [];

  let season = null;
  let episode = null;

  if (seriesId) {
    const idParts = String(seriesId).split(':');
    if (idParts.length >= 3) {
      season = Number(idParts[1]);
      episode = Number(idParts[2]);
    }
  }

  const cards = [];

  for (const version of versions.slice(0, 5)) {
    try {
      const card = await createPlaybackStream(
      cfg,
        item,
        version,
        seriesTitle,
        addonBaseUrl,
        season,
        episode
        
      );
      if (card) cards.push(card);
    } catch (err) {
      console.error('[SiloBridge] Playback start failed:', err.response?.status || '', err.response?.data || err.message);
    }
  }

  console.log('[SiloBridge DEBUG] Stream cards created:', cards.length);
  return cards;
}


function getManifest(configured = false, cfg = null) {
  return {
    id: 'org.silo.stremio.bridge.v2',
    version: '2.0.0-alpha',
    name: cfg?.addonName || 'Silo Server',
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
  res.json(getManifest(Boolean(cfg?.serverUrl && cfg?.username), cfg));
});

app.post('/api/profiles', async (req, res) => {
  const { serverUrl, username, password } = req.body || {};
  if (!serverUrl || !username || !password) {
    return res.status(400).json({ error: 'Server URL, username, and password are required.' });
  }
  try {
    const baseUrl = String(serverUrl).replace(/\/+$/, '');
    const loginRes = await axios.post(`${baseUrl}${SILO_V2_ROUTES.loginPath}`, {
      username, password,
    }, { timeout: 20000 });
    const accessToken = loginRes.data?.access_token;
    if (!accessToken) throw new Error('Silo login did not return an access token.');
    const profilesRes = await axios.get(`${baseUrl}/api/v2/profiles`, {
      headers: { Authorization: `Bearer ${accessToken}` }, timeout: 15000,
    });
    const profiles = Array.isArray(profilesRes.data?.items) ? profilesRes.data.items : [];
    return res.json({ profiles: profiles.map(({ id, name, is_primary, has_pin }) => ({ id, name, is_primary, has_pin })) });
  } catch (err) {
    return res.status(err.response?.status || 500).json({
      error: err.response?.data?.message || err.response?.data?.error || err.message,
    });
  }
});

app.post('/api/auth', async (req, res) => {
  const { serverUrl, username, password, profileId, pin, addonName } = req.body || {};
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
      addonName: String(addonName || '').trim().slice(0, 50) || 'Silo Server',
    });
    return res.json({ configToken: tokenConfig });
  } catch (err) {
    console.error('[SiloBridge] /api/auth failed:', {
      status: err.response?.status,
      url: err.config?.url,
      response: err.response?.data,
      message: err.message
    });
    return res.status(err.response?.status || 500).json({
      error: err.response?.data?.message || err.response?.data?.error || err.message,
    });
  }
});

async function computeStreams(cfg, type, id, addonBaseUrl) {
  const parsed = parseStremioId(id);
  if (!parsed) return [];

  const itemType = type === 'movie' ? 'movie' : 'series';
  const { matches: foundItems, candidates, method } =
    await searchSiloV2(cfg, itemType, parsed);

  let matches = [];

  if (type === 'movie') {
    for (const item of foundItems) {
      const watch = await siloV2Get(
        cfg,
        `/api/v2/watch/${encodeURIComponent(item.content_id)}`
      );

      const watchItem = watch.data || {};
      const versions = Array.isArray(watchItem.versions)
        ? watchItem.versions
        : [];

      console.log(
        '[SiloBridge DEBUG] Movie watch data:',
        watchItem.title || item.title,
        'versions:',
        versions.length
      );

      if (versions.length) {
        matches.push({ ...item, ...watchItem });
      }
    }
  } else if (
    type === 'series' &&
    parsed.season !== null &&
    parsed.episode !== null
  ) {
    const epMeta = await resolveEpisodeMetadata(
      candidates,
      parsed.season,
      parsed.episode
    );

    for (const series of foundItems) {
      const epRes = await getEpisodesV2(
        cfg,
        series.content_id,
        parsed.season,
        parsed.episode,
        { ...epMeta, seriesCandidates: candidates }
      );
      matches.push(...epRes.episodes);
    }
  }

  console.log(
    `[SiloBridge v2] ${type} ${id} via [${method}] -> ${matches.length} item(s)`
  );


  const streams = [];

  for (const item of matches) {
    streams.push(
      ...await buildStreamCardsV2(
        item,
        cfg,
        addonBaseUrl,
        foundItems[0]?.title,
        type === 'series' ? id : null
      )
    );
  }

  return streams;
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
      const addonBaseUrl = `${req.protocol}://${req.get('host')}`;
      const streams = await computeStreams(cfg, type, id, addonBaseUrl);
      streamCache.set(cacheKey, { expiresAt: Date.now() + STREAM_CACHE_TTL_MS, streams });
      return streams;
    } catch (err) {
      console.error(
        '[SiloBridge v2] Stream lookup failed:',
        'HTTP:', err.response?.status || '',
        'Response:', JSON.stringify(err.response?.data ?? null),
        'Message:', err.message
      );
      return [];
    } finally {
      inflightLookups.delete(cacheKey);
    }
  })();

  inflightLookups.set(cacheKey, promise);
  return res.json({ streams: await promise });
});

app.get('/__media/:mediaKey', async (req, res) => {
  const target = mediaTargets.get(req.params.mediaKey);
  if (!target || (target.expiresAt && target.expiresAt < Date.now())) {
    mediaTargets.delete(req.params.mediaKey);
    return res.status(404).send('Playback session expired. Request the stream again.');
  }
  try {
    const headers = { ...target.headers };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await axios.get(target.url, {
      headers,
      responseType: 'stream',
      timeout: 60000,
      validateStatus: s => s < 500
    });
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    }
    const contentType = String(upstream.headers['content-type'] || '');
    if (contentType.includes('mpegurl') || /\.m3u8(?:$|\?)/i.test(target.url)) {
      let body = '';
      upstream.data.setEncoding('utf8');
      for await (const chunk of upstream.data) body += chunk;
      const base = new URL(target.url);
      const proxify = (raw) => {
        const absolute = new URL(raw, base).toString();
        const key = crypto.randomBytes(18).toString('base64url');
        mediaTargets.set(key, {
          url: absolute,
          headers: target.headers,
          serverUrl: target.serverUrl,
          expiresAt: Date.now() + 4 * 60 * 60 * 1000
        });
        return `/__media/${key}`;
      };
      body = body.split(/\r?\n/).map(line => {
        if (!line || line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${proxify(u)}"`);
        return proxify(line.trim());
      }).join('\n');
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      return res.send(body);
    }
    upstream.data.pipe(res);
  } catch (err) {
    console.error('[SiloBridge] Media proxy error:', err.message);
    if (!res.headersSent) res.status(502).send('Unable to retrieve media from Silo.');
  }
});

app.get(['/configure', '/:config/configure'], (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(CONFIGURE_HTML);
});

app.listen(PORT, () => {
  console.log(`Silo /api/v2 Stremio Bridge running on port ${PORT}`);
});

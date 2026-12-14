const express = require('express');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 7000;
const BRIDGE_PUBLIC_URL =
  process.env.RENDER_EXTERNAL_URL || 'https://silo2stremio.onrender.com';

const SESSION_TTL_MS = 1000 * 60 * 25; // 25 minutes
const STREAM_CACHE_TTL_MS = 1000 * 60 * 5; // 5 minutes

const sessionCache = new Map();
const streamCache = new Map();
const inFlightStreams = new Map();

function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function encodeConfig(cfg) {
  const payload = JSON.stringify({
    serverUrl: normalizeBaseUrl(cfg?.serverUrl || ''),
    username: String(cfg?.username || '').trim(),
    password: String(cfg?.password || ''),
    profileId: String(cfg?.profileId || '').trim(),
    profilePin: String(cfg?.profilePin || '').trim(),
  });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

function decodeConfig(token) {
  if (!token) return null;
  try {
    const raw = Buffer.from(String(token), 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    const serverUrl = normalizeBaseUrl(parsed?.serverUrl || '');
    const username = String(parsed?.username || '').trim();
    if (!serverUrl || !username) return null;
    return {
      serverUrl,
      username,
      password: String(parsed?.password || ''),
      profileId: String(parsed?.profileId || '').trim(),
      profilePin: String(parsed?.profilePin || '').trim(),
    };
  } catch {
    return null;
  }
}

function getInstanceBadge(serverUrl) {
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl || 'silo';
  }
}

function getManifest(configured = false, cfg = null) {
  const hostLabel = cfg?.serverUrl ? ` · ${getInstanceBadge(cfg.serverUrl)}` : '';
  return {
    id: 'org.silo.stremio.bridge.v2',
    version: '2.2.0',
    name: `Silo Server (v2)${hostLabel}`,
    description: 'Multi-instance Silo /api/v2 stream bridge for Stremio',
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

function buildSessionKey(cfg) {
  const pinHash = cfg.profilePin
    ? crypto.createHash('sha256').update(cfg.profilePin).digest('hex').slice(0, 12)
    : '';
  const passHash = cfg.password
    ? crypto.createHash('sha256').update(cfg.password).digest('hex').slice(0, 12)
    : '';
  return `${cfg.serverUrl}::${cfg.username}::${passHash}::${cfg.profileId || 'auto'}::${pinHash}`;
}

async function siloFetchJson(baseUrl, pathAndQuery, options = {}) {
  const url = new URL(pathAndQuery, baseUrl);
  const res = await fetch(url.toString(), {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const detail = json?.detail || json?.message || text || `HTTP ${res.status}`;
    const err = new Error(`Request failed with status code ${res.status}: ${detail}`);
    err.status = res.status;
    err.body = json || text;
    err.url = url.toString();
    throw err;
  }

  return json;
}

async function authenticateSiloV2(cfg) {
  const authRes = await siloFetchJson(cfg.serverUrl, '/api/v2/auth/login', {
    method: 'POST',
    body: JSON.stringify({
      username: cfg.username,
      password: cfg.password,
    }),
  });

  const authToken =
    authRes?.access_token ||
    authRes?.token ||
    authRes?.session_token ||
    authRes?.data?.token ||
    '';

  const authHeaders = authToken ? { Authorization: `Bearer ${authToken}` } : {};

  let profileId = cfg.profileId;
  if (!profileId) {
    const profilesRes = await siloFetchJson(cfg.serverUrl, '/api/v2/profiles', {
      method: 'GET',
      headers: authHeaders,
    });
    const list = Array.isArray(profilesRes)
      ? profilesRes
      : Array.isArray(profilesRes?.profiles)
      ? profilesRes.profiles
      : Array.isArray(profilesRes?.items)
      ? profilesRes.items
      : [];

    const selected = list.find((p) => p?.is_primary) || list[0];
    if (!selected?.id) {
      throw new Error(`No profiles returned by ${cfg.serverUrl}/api/v2/profiles`);
    }
    profileId = String(selected.id);
    console.log(
      `[SiloBridge v2] Auto-selected profile ${profileId} from /api/v2/profiles (${getInstanceBadge(
        cfg.serverUrl
      )})`
    );
  }

  let profileToken = '';
  if (cfg.profilePin) {
    const pinRes = await siloFetchJson(
      cfg.serverUrl,
      `/api/v2/profiles/${encodeURIComponent(profileId)}/verify-pin`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ pin: cfg.profilePin }),
      }
    );
    profileToken =
      pinRes?.profile_token ||
      pinRes?.token ||
      pinRes?.x_profile_token ||
      pinRes?.data?.token ||
      '';
  }

  return {
    baseUrl: cfg.serverUrl,
    authToken,
    profileId,
    profileToken,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
}

async function getValidSession(cfg, forceRefresh = false) {
  const key = buildSessionKey(cfg);
  const existing = sessionCache.get(key);
  if (!forceRefresh && existing && existing.expiresAt > Date.now() + 15000) {
    return existing;
  }

  const fresh = await authenticateSiloV2(cfg);
  sessionCache.set(key, fresh);
  return fresh;
}

function buildSiloHeaders(session) {
  return {
    ...(session.authToken ? { Authorization: `Bearer ${session.authToken}` } : {}),
    ...(session.profileId ? { 'X-Profile-Id': session.profileId } : {}),
    ...(session.profileToken ? { 'X-Profile-Token': session.profileToken } : {}),
  };
}

function parseStremioId(stremioId) {
  const parts = String(stremioId || '').split(':');
  if (
    parts.length >= 3 &&
    /^\d+$/.test(parts[parts.length - 2]) &&
    /^\d+$/.test(parts[parts.length - 1])
  ) {
    const episode = Number(parts.pop());
    const season = Number(parts.pop());
    return { rawId: parts.join(':'), season, episode, isEpisode: true };
  }
  return { rawId: String(stremioId || ''), season: null, episode: null, isEpisode: false };
}

function extractCatalogItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function matchesProviderId(item, rawId) {
  const normalized = String(rawId || '').toLowerCase();
  const bareNum = normalized.replace(/^(tmdb:|tvdb:)/i, '');

  const candidates = [
    item?.imdb_id,
    item?.imdbId,
    item?.provider_id,
    item?.providerId,
    item?.external_id,
    item?.externalId,
    item?.external_ids?.imdb_id,
    item?.external_ids?.imdb,
    item?.external_ids?.tmdb_id ? `tmdb:${item.external_ids.tmdb_id}` : '',
    item?.external_ids?.tvdb_id ? `tvdb:${item.external_ids.tvdb_id}` : '',
    item?.tvdb_id ? `tvdb:${item.tvdb_id}` : '',
    item?.tvdb_id ? String(item.tvdb_id) : '',
    item?.tmdb_id ? `tmdb:${item.tmdb_id}` : '',
    item?.tmdb_id ? String(item.tmdb_id) : '',
  ]
    .filter(Boolean)
    .map((v) => String(v).toLowerCase());

  return candidates.includes(normalized) || candidates.includes(bareNum);
}

function buildProviderQueryCandidates(rawId, type) {
  const candidates = [];
  const t = encodeURIComponent(type);

  if (/^tt\d+$/i.test(rawId)) {
    candidates.push({
      label: `provider_id=${rawId}`,
      query: `/api/v2/catalog?provider_id=${encodeURIComponent(rawId)}&type=${t}&limit=25`,
    });
    candidates.push({
      label: `imdb_id=${rawId}`,
      query: `/api/v2/catalog?imdb_id=${encodeURIComponent(rawId)}&type=${t}&limit=25`,
    });
  } else if (/^tmdb:(\d+)$/i.test(rawId)) {
    const numId = rawId.replace(/^tmdb:/i, '');
    candidates.push({
      label: `provider_id=${rawId}`,
      query: `/api/v2/catalog?provider_id=${encodeURIComponent(rawId)}&type=${t}&limit=25`,
    });
    candidates.push({
      label: `tmdb_id=${numId}`,
      query: `/api/v2/catalog?tmdb_id=${encodeURIComponent(numId)}&type=${t}&limit=25`,
    });
  } else if (/^tvdb:(\d+)$/i.test(rawId)) {
    const numId = rawId.replace(/^tvdb:/i, '');
    candidates.push({
      label: `provider_id=${rawId}`,
      query: `/api/v2/catalog?provider_id=${encodeURIComponent(rawId)}&type=${t}&limit=25`,
    });
    candidates.push({
      label: `tvdb_id=${numId}`,
      query: `/api/v2/catalog?tvdb_id=${encodeURIComponent(numId)}&type=${t}&limit=25`,
    });
  }

  return candidates;
}

async function findMatchingItems(cfg, session, type, parsed) {
  const headers = buildSiloHeaders(session);
  const { rawId } = parsed;
  const providerQueries = buildProviderQueryCandidates(rawId, type);

  for (const candidate of providerQueries) {
    try {
      const res = await siloFetchJson(cfg.serverUrl, candidate.query, {
        method: 'GET',
        headers,
      });
      const items = extractCatalogItems(res);
      if (items.length > 0) {
        return { items, via: `ProviderQuery(${candidate.label})` };
      }
    } catch (err) {
      if (err.status === 422) {
        // Unsupported query param name on this Silo build; try next candidate
        continue;
      }
      throw err;
    }
  }

  // Fallback: browse catalog by type and match provider/external IDs locally
  try {
    const browseRes = await siloFetchJson(
      cfg.serverUrl,
      `/api/v2/catalog?type=${encodeURIComponent(type)}&limit=100`,
      { method: 'GET', headers }
    );
    const browseItems = extractCatalogItems(browseRes);
    const matched = browseItems.filter((item) => matchesProviderId(item, rawId));
    if (matched.length > 0) {
      return { items: matched, via: `CatalogProviderMatch(${rawId})` };
    }
  } catch {
    // Ignore if type-only listing isn't supported
  }

  const q = rawId.replace(/^(tmdb:|tvdb:)/i, '');
  const catRes = await siloFetchJson(
    cfg.serverUrl,
    `/api/v2/catalog?q=${encodeURIComponent(q)}&type=${encodeURIComponent(type)}&limit=25`,
    { method: 'GET', headers }
  );
  const items = extractCatalogItems(catRes);
  return { items, via: `Query(${q})` };
}

async function resolvePlaybackTargets(cfg, session, item, parsed) {
  const headers = buildSiloHeaders(session);
  const contentId = item?.id || item?.content_id || item?.slug;
  if (!contentId) return [];

  if (!parsed.isEpisode) {
    const files = Array.isArray(item?.files) && item.files.length > 0 ? item.files : [null];
    return files.map((f) => ({
      contentId: String(contentId),
      fileId: f?.id ? String(f.id) : '',
      label: f?.label || f?.name || item?.title || item?.name || 'Stream',
    }));
  }

  try {
    const detail = await siloFetchJson(
      cfg.serverUrl,
      `/api/v2/items/${encodeURIComponent(contentId)}`,
      { method: 'GET', headers }
    );
    const episodes = Array.isArray(detail?.episodes)
      ? detail.episodes
      : Array.isArray(detail?.items)
      ? detail.items
      : [];

    const matchedEp = episodes.find(
      (ep) =>
        Number(ep?.season_number ?? ep?.season) === parsed.season &&
        Number(ep?.episode_number ?? ep?.episode) === parsed.episode
    );

    if (matchedEp) {
      const epId = matchedEp.id || matchedEp.content_id || contentId;
      const files =
        Array.isArray(matchedEp.files) && matchedEp.files.length > 0 ? matchedEp.files : [null];
      return files.map((f) => ({
        contentId: String(epId),
        fileId: f?.id ? String(f.id) : '',
        label:
          f?.label ||
          f?.name ||
          matchedEp?.title ||
          `S${String(parsed.season).padStart(2, '0')}E${String(parsed.episode).padStart(2, '0')}`,
      }));
    }
  } catch {
    // Fall back to contentId directly if episode sub-lookup is not needed
  }

  return [
    {
      contentId: String(contentId),
      fileId: '',
      label: `S${String(parsed.season).padStart(2, '0')}E${String(parsed.episode).padStart(2, '0')}`,
    },
  ];
}

function buildStreamCardsV2(cfg, configToken, type, item, targets) {
  const hostBadge = getInstanceBadge(cfg.serverUrl);
  const title = item?.title || item?.name || 'Silo Stream';

  return targets.map((target, idx) => {
    const playUrl = new URL(`/${configToken}/play`, BRIDGE_PUBLIC_URL);
    playUrl.searchParams.set('content_id', target.contentId);
    if (target.fileId) {
      playUrl.searchParams.set('file_id', target.fileId);
    }

    return {
      name: `Silo (${hostBadge})`,
      title: `${title} · ${target.label}${targets.length > 1 ? ` #${idx + 1}` : ''}`,
      url: playUrl.toString(),
      behaviorHints: {
        notWebReady: false,
      },
    };
  });
}

async function computeStreams(configToken, type, stremioId) {
  const cfg = decodeConfig(configToken);
  if (!cfg) return { streams: [] };

  const cacheKey = `${configToken}::${type}::${stremioId}`;
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  if (inFlightStreams.has(cacheKey)) {
    return inFlightStreams.get(cacheKey);
  }

  const promise = (async () => {
    try {
      let session = await getValidSession(cfg);
      const parsed = parseStremioId(stremioId);

      let lookup;
      try {
        lookup = await findMatchingItems(cfg, session, type, parsed);
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          session = await getValidSession(cfg, true);
          lookup = await findMatchingItems(cfg, session, type, parsed);
        } else {
          throw err;
        }
      }

      console.log(
        `[SiloBridge v2] ${type} ${stremioId} via [${lookup.via}] -> ${
          lookup.items.length
        } item(s) (${getInstanceBadge(cfg.serverUrl)})`
      );

      const streams = [];
      for (const item of lookup.items.slice(0, 3)) {
        const targets = await resolvePlaybackTargets(cfg, session, item, parsed);
        streams.push(...buildStreamCardsV2(cfg, configToken, type, item, targets));
      }

      const result = { streams };
      streamCache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
      });
      return result;
    } catch (err) {
      console.error(
        `[SiloBridge v2] Stream lookup failed (${getInstanceBadge(cfg.serverUrl)}): ${
          err.message
        }`
      );
      return { streams: [] };
    } finally {
      inFlightStreams.delete(cacheKey);
    }
  })();

  inFlightStreams.set(cacheKey, promise);
  return promise;
}

// Configure UI
app.get(['/', '/configure', '/:config/configure'], (req, res) => {
  const existing = decodeConfig(req.params.config) || {};
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Silo /api/v2 Bridge</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f1117; color: #f3f4f6; display: flex; justify-content: center; padding: 40px 16px; }
    .card { width: 100%; max-width: 460px; background: #181b24; border: 1px solid #2b3040; border-radius: 12px; padding: 24px; }
    label { display: block; font-size: 13px; margin-top: 14px; color: #d1d5db; }
    input { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #11131a; color: #fff; }
    button { width: 100%; margin-top: 20px; padding: 12px; border: 0; border-radius: 8px; background: #6366f1; color: #fff; font-weight: 600; cursor: pointer; }
    .out { margin-top: 16px; word-break: break-all; font-size: 13px; background: #11131a; padding: 12px; border-radius: 8px; display: none; }
    .err { color: #f87171; border: 1px solid #7f1d1d; }
    .ok { color: #a5f3fc; border: 1px solid #164e63; }
  </style>
</head>
<body>
  <form class="card" id="cfgForm">
    <h2>Silo /api/v2 Bridge</h2>
    <label>Silo Server Base URL
      <input name="serverUrl" required placeholder="https://silo.nimrod.to" value="${existing.serverUrl || ''}" />
    </label>
    <label>Username
      <input name="username" required value="${existing.username || ''}" />
    </label>
    <label>Password
      <input name="password" type="password" required value="${existing.password || ''}" />
    </label>
    <label>Profile ID (optional — auto-picked if blank)
      <input name="profileId" placeholder="Optional profile ID" value="${existing.profileId || ''}" />
    </label>
    <label>Profile PIN (optional)
      <input name="profilePin" type="password" placeholder="Optional PIN" value="${existing.profilePin || ''}" />
    </label>
    <button type="submit">Generate Manifest URL</button>
    <div class="out" id="out"></div>
  </form>
  <script>
    const form = document.getElementById('cfgForm');
    const out = document.getElementById('out');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      out.style.display = 'block';
      out.className = 'out ok';
      out.textContent = 'Validating credentials...';
      const data = Object.fromEntries(new FormData(form).entries());
      const res = await fetch('/api/generate-manifest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
      const json = await res.json();
      if (!res.ok) {
        out.className = 'out err';
        out.textContent = json.error || ('Request failed with status code ' + res.status);
        return;
      }
      out.className = 'out ok';
      out.innerHTML = '<div>Manifest URL:</div><div><strong>' + json.manifestUrl + '</strong></div>';
    });
  </script>
</body>
</html>`);
});

app.post('/api/generate-manifest', async (req, res) => {
  try {
    const cfg = {
      serverUrl: normalizeBaseUrl(req.body?.serverUrl || ''),
      username: String(req.body?.username || '').trim(),
      password: String(req.body?.password || ''),
      profileId: String(req.body?.profileId || '').trim(),
      profilePin: String(req.body?.profilePin || '').trim(),
    };

    if (!cfg.serverUrl || !cfg.username || !cfg.password) {
      return res.status(400).json({ error: 'Server URL, username, and password are required.' });
    }

    const session = await authenticateSiloV2(cfg);
    sessionCache.set(buildSessionKey(cfg), session);

    const token = encodeConfig(cfg);
    const manifestUrl = `${BRIDGE_PUBLIC_URL.replace(/\/+$/, '')}/${token}/manifest.json`;
    return res.json({ manifestUrl, token, profileId: session.profileId });
  } catch (err) {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 400;
    return res.status(status).json({ error: err.message || 'Authentication failed' });
  }
});

// Manifest routes
app.get('/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json(getManifest(false, null));
});

app.get('/:config/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const cfg = decodeConfig(req.params.config);
  res.json(getManifest(Boolean(cfg?.serverUrl && cfg?.username), cfg));
});

// Stream routes
app.get('/:config/stream/:type/:id.json', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const data = await computeStreams(req.params.config, req.params.type, req.params.id);
  res.json(data);
});

// Playback proxy route (/play)
app.all('/:config/play', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const cfg = decodeConfig(req.params.config);
  if (!cfg) {
    return res.status(400).json({ error: 'Invalid bridge configuration token' });
  }

  try {
    let session = await getValidSession(cfg);
    const contentId = String(req.query.content_id || req.body?.content_id || '');
    const fileId = String(req.query.file_id || req.body?.file_id || '');

    if (!contentId) {
      return res.status(400).json({ error: 'Missing content_id parameter' });
    }

    const targetUrl = new URL('/api/v2/playback/stream', session.baseUrl);
    targetUrl.searchParams.set('content_id', contentId);
    if (fileId) targetUrl.searchParams.set('file_id', fileId);

    const runUpstream = async (activeSession) => {
      const headers = {
        ...buildSiloHeaders(activeSession),
        Accept: 'application/json, video/*, application/octet-stream, */*',
      };

      let upstream = await fetch(targetUrl.toString(), { method: 'GET', headers });
      if (upstream.status === 405) {
        upstream = await fetch(targetUrl.toString(), {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            content_id: contentId,
            ...(fileId ? { file_id: fileId } : {}),
          }),
        });
      }
      return upstream;
    };

    let upstream = await runUpstream(session);
    if (upstream.status === 401 || upstream.status === 403) {
      session = await getValidSession(cfg, true);
      upstream = await runUpstream(session);
    }

    const contentType = upstream.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await upstream.json();
      const streamUrl =
        data?.url ||
        data?.stream_url ||
        data?.playback_url ||
        data?.direct_url ||
        data?.data?.url ||
        '';

      if (streamUrl) {
        const resolvedUrl = new URL(streamUrl, session.baseUrl).toString();
        return res.redirect(302, resolvedUrl);
      }
      return res.status(upstream.status).json(data);
    }

    res.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (!['transfer-encoding', 'content-encoding', 'connection'].includes(lower)) {
        res.setHeader(key, value);
      }
    });

    if (!upstream.body) return res.end();
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    console.error(`[SiloBridge v2] /play error (${getInstanceBadge(cfg.serverUrl)}): ${err.message}`);
    res.status(502).json({ error: err.message || 'Playback proxy failed' });
  }
});

app.listen(PORT, () => {
  console.log(`[SiloBridge v2] Listening on port ${PORT} (${BRIDGE_PUBLIC_URL})`);
});

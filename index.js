const crypto = require('crypto');
const express = require('express');

const app = express();

const SILO_BASE_URL = process.env.SILO_BASE_URL;
const SILO_API_KEY = process.env.SILO_API_KEY;
const SILO_PROFILE_ID = process.env.SILO_PROFILE_ID || '1';
const SILO_PROFILE_TOKEN = process.env.SILO_PROFILE_TOKEN || '';
const SILO_DEVICE_ID = process.env.SILO_DEVICE_ID || 'silo2stremio-bridge';
const SILO_INSTALLATION_ID = process.env.SILO_INSTALLATION_ID || 'silo2stremio-install-1';
const SILO_APP_VERSION = process.env.SILO_APP_VERSION || '1.0.0';
const SILO_APP_BUILD = process.env.SILO_APP_BUILD || '1';
const SILO_APP_CHANNEL = process.env.SILO_APP_CHANNEL || 'release';
const SILO_FORM_FACTOR = process.env.SILO_FORM_FACTOR || 'tv';
const SILO_QUALITY_PREFERENCE = process.env.SILO_QUALITY_PREFERENCE || 'auto';
const SILO_SUBTITLE_FIDELITY = process.env.SILO_SUBTITLE_FIDELITY || 'any';

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

const MANIFEST = {
  id: 'com.silo2stremio.bridge',
  version: '1.0.0',
  name: 'Silo',
  description: 'Silo catalog & stream bridge',
  resources: ['catalog', 'stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt', 'tmdb:', 'tvdb:', 'silo:'],
  behaviorHints: {
    configurable: true,
    configurationRequired: false
  },
  catalogs: [
    { type: 'movie', id: 'silo_movies', name: 'Silo Movies' },
    { type: 'series', id: 'silo_series', name: 'Silo Series' }
  ]
};

function renderConfigureHtml(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const baseUrl = `${proto}://${host}`;
  const manifestUrl = `${baseUrl}/manifest.json`;
  const stremioUrl = manifestUrl.replace(/^https?:\/\//, 'stremio://');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Silo — Stremio Addon</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f1115;
      color: #f3f4f6;
      margin: 0;
      padding: 2rem;
      display: flex;
      justify-content: center;
    }
    .card {
      width: 100%;
      max-width: 540px;
      background: #181b22;
      border: 1px solid #2a2f3a;
      border-radius: 12px;
      padding: 1.75rem;
    }
    h1 {
      margin: 0 0 0.5rem;
      font-size: 1.4rem;
    }
    p {
      color: #9ca3af;
      line-height: 1.5;
      margin: 0 0 1.25rem;
    }
    .field {
      margin-bottom: 1rem;
    }
    label {
      display: block;
      font-size: 0.85rem;
      color: #d1d5db;
      margin-bottom: 0.35rem;
    }
    input, select {
      width: 100%;
      box-sizing: border-box;
      padding: 0.6rem 0.75rem;
      border-radius: 8px;
      border: 1px solid #323846;
      background: #101318;
      color: #f9fafb;
      font-size: 0.95rem;
    }
    .actions {
      display: flex;
      gap: 0.75rem;
      margin-top: 1.5rem;
    }
    button, a.btn {
      flex: 1;
      text-align: center;
      text-decoration: none;
      padding: 0.7rem 1rem;
      border-radius: 8px;
      font-weight: 600;
      font-size: 0.95rem;
      cursor: pointer;
      border: none;
    }
    button {
      background: #2563eb;
      color: #fff;
    }
    a.btn {
      background: #272c37;
      color: #f3f4f6;
      border: 1px solid #3b4252;
    }
    .url-box {
      margin-top: 1rem;
      padding: 0.75rem;
      border-radius: 8px;
      background: #101318;
      border: 1px solid #262b36;
      font-family: monospace;
      font-size: 0.8rem;
      word-break: break-all;
      color: #93c5fd;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Silo Stremio Bridge</h1>
    <p>Install the addon in Stremio using the button below or copy the manifest URL.</p>

    <div class="field">
      <label for="quality">Quality Preference</label>
      <select id="quality">
        <option value="auto" selected>auto</option>
        <option value="1080p">1080p</option>
        <option value="720p">720p</option>
        <option value="480p">480p</option>
      </select>
    </div>

    <div class="actions">
      <button type="button" onclick="installAddon()">Install in Stremio</button>
      <a class="btn" href="${manifestUrl}" target="_blank" rel="noopener">Manifest JSON</a>
    </div>

    <div class="url-box" id="manifestDisplay">${manifestUrl}</div>
  </div>

  <script>
    const baseManifestUrl = ${JSON.stringify(manifestUrl)};
    const baseStremioUrl = ${JSON.stringify(stremioUrl)};

    function installAddon() {
      const quality = document.getElementById('quality').value;
      const url = quality && quality !== 'auto'
        ? baseStremioUrl + '?quality=' + encodeURIComponent(quality)
        : baseStremioUrl;
      window.location.href = url;
    }
  </script>
</body>
</html>`;
}

function siloHeaders(extra = {}) {
  const headers = {
    Authorization: `Bearer ${SILO_API_KEY}`,
    Accept: 'application/json',
    'X-Profile-Id': String(SILO_PROFILE_ID),
    'X-Silo-Device-Id': SILO_DEVICE_ID,
    ...extra
  };
  if (SILO_PROFILE_TOKEN) {
    headers['X-Profile-Token'] = SILO_PROFILE_TOKEN;
  }
  return headers;
}

async function siloGet(path, params = {}) {
  const url = new URL(path, SILO_BASE_URL);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) {
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(k, String(item));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }
  console.log('[siloGet]', url.toString());
  const res = await fetch(url, { headers: siloHeaders() });
  if (!res.ok) {
    const errText = await res.text();
    console.error(`[siloGet] HTTP ${res.status} on ${path}:`, errText);
    throw new Error(`GET ${path} failed (${res.status}): ${errText}`);
  }
  return res.json();
}

async function listAllCatalogItems(baseParams = {}) {
  const all = [];
  let cursor;
  let pageCount = 0;
  do {
    pageCount += 1;
    const page = await siloGet('/api/v2/admin/catalog/items', {
      limit: 200,
      ...baseParams,
      ...(cursor ? { cursor } : {})
    });
    const items = Array.isArray(page) ? page : (page.items || page.data || page.results || []);
    if (pageCount === 1 && !Array.isArray(page)) {
      console.log('[catalog] top-level response keys:', Object.keys(page), 'pageCount:', items.length);
    }
    all.push(...items);
    cursor = page && page.page ? page.page.next_cursor : page?.next_cursor;
  } while (cursor);
  console.log('[catalog] total items fetched:', all.length, 'params:', baseParams);
  if (all.length > 0) {
    console.log('[catalog] sample item keys:', Object.keys(all[0]), 'sample:', JSON.stringify(all[0]).slice(0, 600));
  }
  return all;
}

function toStremioId(item) {
  if (item.imdb_id) {
    return item.imdb_id.startsWith('tt') ? item.imdb_id : `tt${item.imdb_id}`;
  }
  if (item.tmdb_id) return `tmdb:${item.tmdb_id}`;
  if (item.tvdb_id) return `tvdb:${item.tvdb_id}`;
  return `silo:${item.content_id}`;
}

function matchesId(item, rawId) {
  const clean = rawId.replace(/^tmdb:/, '').replace(/^tvdb:/, '').replace(/^silo:/, '');
  const imdbNoTt = rawId.replace(/^tt/, '');
  return (
    item.imdb_id === rawId ||
    item.imdb_id === imdbNoTt ||
    String(item.tmdb_id) === clean ||
    String(item.tvdb_id) === clean ||
    String(item.content_id) === clean ||
    `silo:${item.content_id}` === rawId
  );
}

function buildPlaybackStartBody(ver, qualityOverride) {
  const fileId = ver.file_id ?? ver.id ?? ver.media_file_id;
  const attemptSeed = `${SILO_PROFILE_ID}:${fileId}:${ver.library_id || ''}`;
  const playbackAttemptId = crypto
    .createHash('sha256')
    .update(attemptSeed)
    .digest('hex')
    .slice(0, 24);

  return {
    protocol_version: 3,
    installation_id: SILO_INSTALLATION_ID,
    profile_id: String(SILO_PROFILE_ID),
    file_id: String(fileId),
    playback_attempt_id: playbackAttemptId,
    quality_preference: qualityOverride || SILO_QUALITY_PREFERENCE,
    subtitle_fidelity_preference: SILO_SUBTITLE_FIDELITY,
    client_features: [],
    client_capabilities: {
      video_evidence: 'stremio-bridge',
      audio_evidence: 'stremio-bridge',
      codecs_video: ['h264', 'hevc', 'av1', 'vp9'],
      codecs_video_hardware: ['h264', 'hevc'],
      codecs_audio: ['aac', 'ac3', 'eac3', 'flac', 'opus'],
      containers: ['mp4', 'mkv', 'webm', 'hls'],
      hdr: true
    },
    client_playback_context: {
      protocol_version: 3,
      form_factor: SILO_FORM_FACTOR,
      app_version: SILO_APP_VERSION,
      app_build: SILO_APP_BUILD,
      app_channel: SILO_APP_CHANNEL,
      device: {
        device_id: SILO_DEVICE_ID,
        platform: 'stremio'
      },
      output: {
        resolution: '1080p'
      },
      deliveries: {
        direct: { supported: true },
        hls: { supported: true }
      }
    }
  };
}

function resolveStreamUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  return rawUrl.startsWith('http') ? rawUrl : new URL(rawUrl, SILO_BASE_URL).toString();
}

async function startVersionPlayback(item, ver, qualityOverride) {
  const url = new URL('/api/v2/playback/start', SILO_BASE_URL);
  const body = buildPlaybackStartBody(ver, qualityOverride);
  console.log('[playback/start] POST', url.toString(), 'body:', JSON.stringify(body));

  const res = await fetch(url, {
    method: 'POST',
    headers: siloHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body)
  });

  const rawText = await res.text();
  console.log('[playback/start] response status:', res.status, 'body:', rawText.slice(0, 1000));

  if (!res.ok) {
    throw new Error(`POST /api/v2/playback/start failed (${res.status}): ${rawText}`);
  }

  const decision = JSON.parse(rawText);
  if (decision.outcome !== 'playable') {
    throw new Error(
      `Playback outcome "${decision.outcome}"${decision.terminal ? `: ${JSON.stringify(decision.terminal)}` : ''}`
    );
  }

  const streamSpec = decision.playback_plan?.stream;
  const playUrl = resolveStreamUrl(streamSpec?.url);
  if (!playUrl) {
    throw new Error(`Missing playback_plan.stream.url in decision: ${JSON.stringify(decision)}`);
  }

  const label = [
    ver.resolution,
    ver.codec_video,
    ver.dynamic_range,
    ver.atmos ? 'Atmos' : ver.codec_audio,
    streamSpec?.container || ver.container,
    streamSpec?.protocol
  ]
    .filter(Boolean)
    .join(' · ');

  const streamObj = {
    name: ver.resolution || 'Silo',
    title: `${item.series_title || item.title}\n${label || body.file_id}`,
    url: playUrl,
    behaviorHints: {
      bingeGroup: `silo-${item.content_id}-${ver.resolution || 'default'}`
    }
  };

  if (streamSpec?.headers && Object.keys(streamSpec.headers).length > 0) {
    streamObj.behaviorHints.proxyHeaders = {
      request: streamSpec.headers
    };
  }

  return streamObj;
}

app.get('/', (req, res) => {
  res.redirect('/configure');
});

app.get('/configure', (req, res) => {
  console.log('[configure]');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(renderConfigureHtml(req));
});

app.get('/:config/configure', (req, res) => {
  console.log('[configure] with config:', req.params.config);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(renderConfigureHtml(req));
});

app.get('/manifest.json', (req, res) => {
  console.log('[manifest]');
  res.json(MANIFEST);
});

app.get('/:config/manifest.json', (req, res) => {
  console.log('[manifest] with config:', req.params.config);
  res.json(MANIFEST);
});

app.get('/catalog/:type/:id.json', async (req, res) => {
  try {
    const { type, id } = req.params;
    console.log('[catalog] request:', { type, id });
    const siloType = type === 'series' ? 'series' : 'movie';
    const items = await listAllCatalogItems({ type: siloType });

    const metas = items
      .filter((item) => item.type === siloType)
      .map((item) => ({
        id: toStremioId(item),
        type: siloType,
        name: item.series_title || item.title,
        poster: item.poster || undefined,
        releaseInfo:
          String(item.release_date || item.first_air_date || item.air_date || '').slice(0, 4) ||
          undefined
      }));

    console.log('[catalog] returning metas count:', metas.length);
    res.json({ metas });
  } catch (err) {
    console.error('[catalog] error:', err.message);
    res.status(500).json({ metas: [] });
  }
});

app.get('/stream/:type/:id.json', async (req, res) => {
  try {
    const { type, id } = req.params;
    const qualityOverride = req.query.quality ? String(req.query.quality) : undefined;
    const parts = id.split(':');
    const baseId =
      id.startsWith('tmdb:') || id.startsWith('tvdb:') || id.startsWith('silo:')
        ? `${parts[0]}:${parts[1]}`
        : parts[0];

    const seasonStr =
      id.startsWith('tmdb:') || id.startsWith('tvdb:') || id.startsWith('silo:')
        ? parts[2]
        : parts[1];
    const episodeStr =
      id.startsWith('tmdb:') || id.startsWith('tvdb:') || id.startsWith('silo:')
        ? parts[3]
        : parts[2];

    console.log('[stream] incoming:', { type, id, baseId, seasonStr, episodeStr, qualityOverride });
    const items = await listAllCatalogItems();

    const idMatched = items.filter((item) => matchesId(item, baseId));
    console.log('[stream] idMatched count:', idMatched.length);

    const matching = idMatched.filter((item) => {
      if (type === 'series' || item.type === 'episode') {
        const s = seasonStr !== undefined ? Number(seasonStr) : undefined;
        const e = episodeStr !== undefined ? Number(episodeStr) : undefined;
        if (s !== undefined && Number(item.season_number) !== s) return false;
        if (e !== undefined && Number(item.episode_number) !== e) return false;
      }
      return true;
    });

    console.log('[stream] final matching count:', matching.length);
    if (matching.length > 0) {
      console.log('[stream] first matched item versions:', JSON.stringify(matching[0].versions));
    }

    const streams = [];
    for (const item of matching) {
      const versions = Array.isArray(item.versions) ? item.versions : [];
      for (const ver of versions) {
        try {
          const stream = await startVersionPlayback(item, ver, qualityOverride);
          streams.push(stream);
        } catch (err) {
          console.error(`[stream] playback error for ${item.content_id} (${ver.file_id}):`, err.message);
        }
      }
    }

    console.log('[stream] returning streams count:', streams.length);
    res.json({ streams });
  } catch (err) {
    console.error('[stream] error:', err.message);
    res.status(500).json({ streams: [] });
  }
});

const PORT = process.env.PORT || 7000;
app.listen(PORT, () => {
  console.log(`Silo2stremio listening on ${PORT}`, {
    SILO_BASE_URL,
    SILO_PROFILE_ID,
    SILO_DEVICE_ID,
    hasApiKey: Boolean(SILO_API_KEY)
  });
});

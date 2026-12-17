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

const CONFIGURE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/><title>Silo + Jellyfin Stremio Bridge</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f1117;color:#e5e7eb;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;padding:16px}.card{background:#181b23;border:1px solid #2a2f3d;border-radius:12px;padding:28px;width:100%;max-width:460px;box-shadow:0 12px 32px rgba(0,0,0,.4)}h1{font-size:1.35rem;margin:0 0 6px;color:#fff}p.sub{font-size:.9rem;color:#9ca3af;margin:0 0 20px}label{display:block;font-size:.85rem;font-weight:600;margin-bottom:6px;color:#d1d5db}input,select{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #374151;background:#0f1117;color:#fff;font-size:.95rem;margin-bottom:14px}button{width:100%;padding:11px;border:0;border-radius:8px;font-size:.95rem;font-weight:600;cursor:pointer;background:#6366f1;color:#fff}button:disabled{opacity:.6;cursor:not-allowed}.hint{font-size:.78rem;color:#9ca3af;margin:-10px 0 14px}.result{margin-top:18px;padding:14px;border-radius:8px;background:#0f1117;border:1px solid #2a2f3d;display:none}.error{border-color:#ef4444;color:#fca5a5}.manifest-box{word-break:break-all;font-family:monospace;font-size:.82rem;color:#a5b4fc;background:#141720;padding:10px;border-radius:6px;margin:10px 0}.btn-row{display:flex;gap:8px;margin-top:10px}.btn-secondary{background:#262b38}
</style></head><body><div class="card"><h1>Silo + Jellyfin Bridge</h1><p class="sub">Create a separate Stremio addon connection for each server.</p>
<label for="serverType">Server type</label><select id="serverType" onchange="switchType()"><option value="silo">Silo</option><option value="jellyfin">Jellyfin</option></select>
<label for="serverUrl">Server URL</label><input id="serverUrl" type="url" placeholder="https://your-server.example.com" required/><div class="hint">Enter the server address without a trailing slash.</div>
<label for="username">Username</label><input id="username" type="text" placeholder="Username" required/><label for="password">Password</label><input id="password" type="password"/>
<div id="siloFields"><button type="button" id="loadProfilesBtn" class="btn-secondary" onclick="loadProfiles()">Find my Silo profiles</button><label for="profileId" style="margin-top:14px">Choose Profile</label><select id="profileId" disabled><option value="">Find profiles first</option></select><label for="pin">Profile PIN (optional)</label><input id="pin" type="password" placeholder="Optional PIN"/></div>
<label for="addonName">Name to display in Stremio</label><input id="addonName" type="text" placeholder="e.g. Main Silo or Jellyfin" maxlength="50"/><button id="connectBtn" onclick="connectServer()">Generate Manifest URL</button>
<div id="errorBox" class="result error"></div><div id="successBox" class="result"><div style="font-size:.85rem;font-weight:600;color:#34d399">Connected! Copy this Manifest URL into Stremio:</div><div id="manifestUrl" class="manifest-box"></div><div class="btn-row"><button type="button" class="btn-secondary" onclick="copyManifest()">Copy Manifest URL</button><button type="button" onclick="installStremio()">Install in Stremio</button></div></div>
</div><script>
let generatedUrl="";
function switchType(){const jelly=document.getElementById('serverType').value==='jellyfin';document.getElementById('siloFields').style.display=jelly?'none':'block';document.getElementById('serverUrl').placeholder=jelly?'http://your-jellyfin-server:8096':'https://silo.nimrod.to';document.getElementById('addonName').placeholder=jelly?'e.g. Home Jellyfin':'e.g. Main Silo';}
async function loadProfiles(){const btn=document.getElementById('loadProfilesBtn'),err=document.getElementById('errorBox');const serverUrl=document.getElementById('serverUrl').value.trim(),username=document.getElementById('username').value.trim(),password=document.getElementById('password').value;err.style.display='none';if(!serverUrl||!username||!password){err.textContent='Enter your Silo URL, username, and password first.';err.style.display='block';return;}btn.disabled=true;btn.textContent='Finding profiles...';try{const r=await fetch('/api/profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({serverUrl,username,password})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Could not load profiles');const sel=document.getElementById('profileId');sel.innerHTML='';for(const p of d.profiles||[]){const o=document.createElement('option');o.value=p.id;o.textContent=p.name+(p.is_primary?' (Primary)':'')+(p.has_pin?' — PIN required':'');sel.appendChild(o);}if(!sel.options.length)throw new Error('Silo returned no profiles.');sel.disabled=false;const primary=(d.profiles||[]).find(p=>p.is_primary);if(primary)sel.value=primary.id;}catch(e){err.textContent=e.message;err.style.display='block';}finally{btn.disabled=false;btn.textContent='Find my Silo profiles';}}
async function connectServer(){const btn=document.getElementById('connectBtn'),err=document.getElementById('errorBox'),success=document.getElementById('successBox');err.style.display='none';success.style.display='none';const serverType=document.getElementById('serverType').value,serverUrl=document.getElementById('serverUrl').value.trim(),username=document.getElementById('username').value.trim(),password=document.getElementById('password').value,addonName=document.getElementById('addonName').value.trim();const payload={serverUrl,username,password,addonName};let endpoint='/api/auth';if(serverType==='silo'){payload.profileId=document.getElementById('profileId').value.trim();payload.pin=document.getElementById('pin').value.trim();if(!serverUrl||!username||!payload.profileId){err.textContent='Enter your Silo URL and username, then find and choose a profile.';err.style.display='block';return;}}else{endpoint='/api/jellyfin/auth';if(!serverUrl||!username||!password){err.textContent='Enter your Jellyfin URL, username, and password.';err.style.display='block';return;}}btn.disabled=true;btn.textContent='Testing server connection...';try{const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!r.ok)throw new Error(d.error||'Connection failed');generatedUrl=window.location.origin+'/'+d.configToken+'/manifest.json';document.getElementById('manifestUrl').textContent=generatedUrl;success.style.display='block';}catch(e){err.textContent=e.message;err.style.display='block';}finally{btn.disabled=false;btn.textContent='Generate Manifest URL';}}
function copyManifest(){if(generatedUrl){navigator.clipboard.writeText(generatedUrl);alert('Manifest URL copied!');}}function installStremio(){if(generatedUrl)window.location.href=generatedUrl.replace('https://','stremio://').replace('http://','stremio://');}switchType();
</script></body></html>`;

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

async function authenticateJellyfin(cfg) {
  const baseUrl = String(cfg.serverUrl || '').replace(/\/+$/, '');
  const response = await axios.post(`${baseUrl}/Users/AuthenticateByName`, {
    Username: cfg.username,
    Pw: cfg.password,
  }, {
    headers: {
      'X-Emby-Authorization': 'MediaBrowser Client="SiloBridge", Device="Stremio", DeviceId="silo-stremio-bridge", Version="1.0.0"',
      'Content-Type': 'application/json',
    },
    timeout: 20000,
  });
  const accessToken = response.data?.AccessToken;
  const userId = response.data?.User?.Id;
  if (!accessToken || !userId) throw new Error('Jellyfin did not return an access token and user ID.');
  return { serverUrl: baseUrl, accessToken, userId };
}

function jellyfinHeaders(cfg) {
  return { 'X-Emby-Token': cfg.accessToken };
}

function jellyfinProviderMatch(item, candidates) {
  const ids = item?.ProviderIds || {};
  return (candidates || []).some((candidate) => {
    const key = candidate.provider === 'imdb' ? 'Imdb' : candidate.provider === 'tmdb' ? 'Tmdb' : candidate.provider === 'tvdb' ? 'Tvdb' : null;
    if (!key || !ids[key]) return false;
    return String(ids[key]).replace(/^tt/i, '') === String(candidate.id).replace(/^tt/i, '');
  });
}

async function jellyfinGet(cfg, path, params = {}) {
  const response = await axios.get(`${cfg.serverUrl}${path}`, {
    params: { ...params, api_key: cfg.accessToken },
    headers: jellyfinHeaders(cfg),
    timeout: 20000,
  });
  return response.data;
}


function jellyfinResolution(item, source = null) {
  function resolutionFromStreams(streams) {
    if (!Array.isArray(streams)) return null;

    const video = streams.find(stream =>
      stream.Type === 'Video' &&
      (Number(stream.Width) > 0 || Number(stream.Height) > 0)
    );

    if (!video) return null;

    const width = Number(video.Width) || 0;
    const height = Number(video.Height) || 0;

    if (height >= 2000 || width >= 3500) return '4K';
    if (height >= 1000 || width >= 1900) return '1080p';
    if (height >= 700 || width >= 1200) return '720p';
    if (height > 0) return `${height}p`;

    return null;
  }

  function resolutionFromName(name) {
    if (!name) return null;

    const match = String(name).match(
      /(?:^|[\s•])((?:2160|1440|1080|720|576|540|480|360|240)p|4k)(?=[\s•]|$)/i
    );

    if (!match) return null;

    const value = match[1].toLowerCase();

    return value === '4k' ? '4K' : value;
  }

  // 1. Use the actual dimensions for this specific media source.
  const sourceResolution = resolutionFromStreams(
    source?.MediaStreams
  );

  if (sourceResolution) return sourceResolution;

  // 2. Use the resolution included in this source's name.
  const sourceNameResolution = resolutionFromName(source?.Name);

  if (sourceNameResolution) return sourceNameResolution;

  // 3. Only use item-level metadata when it cannot mix
  //    information from multiple media sources.
  const mediaSources = Array.isArray(item?.MediaSources)
    ? item.MediaSources
    : [];

  if (!source && mediaSources.length <= 1) {
    const itemResolution = resolutionFromStreams(
      item?.MediaStreams
    );

    if (itemResolution) return itemResolution;
  }

  // 4. No reliable resolution information was provided.
  return 'Unknown resolution';
}




async function buildJellyfinStream(cfg, item, title, addonBaseUrl, season = null, episode = null, source = null) {
  const mediaKey = crypto.randomBytes(18).toString('base64url');
  const params = new URLSearchParams({
    static: 'true',
    api_key: cfg.accessToken,
  });
  if (source?.Id) {
    params.set('mediaSourceId', String(source.Id));
  }
  const streamUrl = `${cfg.serverUrl}/Videos/${encodeURIComponent(item.Id)}/stream?${params.toString()}`;
  mediaTargets.set(mediaKey, { url: streamUrl, headers: {}, serverUrl: cfg.serverUrl });
  const resolution = jellyfinResolution(item, source);
  const isEpisode = Number.isInteger(season) && Number.isInteger(episode);
  const displayLines = [
    resolution,
    isEpisode
      ? `${item.SeriesName || title || 'Jellyfin'}\nSE${season} * EP${String(episode).padStart(2, '0')}`
      : (title || item.Name || 'Jellyfin'),
    cfg.addonName || 'Jellyfin',
  ].filter(Boolean);
  return {
    name: '\u200B',
    title: displayLines.join('\n'),
    url: `${addonBaseUrl}/__media/${mediaKey}`,
    behaviorHints: { notWebReady: false, bingeGroup: 'jellyfin-original' },
  };
}


async function computeJellyfinStreams(cfg, type, id, addonBaseUrl) {
  const parsed = parseStremioId(id);
  if (!parsed) return [];

  const itemType = type === 'movie' ? 'Movie' : 'Series';

  const candidates = await resolveEquivalentIds(
    parsed,
    type === 'movie' ? 'movie' : 'series',
    cfg
  );

  const imdb = candidates.find(
    candidate => candidate.provider === 'imdb'
  );

  const lookupId =
    imdb?.id ||
    (parsed.provider === 'imdb'
      ? parsed.id
      : `${parsed.provider}:${parsed.id}`);

  const meta = await resolveCinemetaInfo(
    type === 'movie' ? 'movie' : 'series',
    lookupId,
    parsed.season,
    parsed.episode
  );

  if (!meta?.name) return [];

  const search = await jellyfinGet(cfg, '/Items', {
    userId: cfg.userId,
    searchTerm: meta.name,
    includeItemTypes: itemType,
    recursive: true,
    fields: 'ProviderIds,MediaSources,MediaStreams',
    limit: 50,
  });

  const items = Array.isArray(search?.Items) ? search.Items : [];

  const idMatches = items.filter(item =>
    jellyfinProviderMatch(item, candidates)
  );

  const exactTitle = items.filter(item =>
    normalizeTitle(item.Name) === normalizeTitle(meta.name) &&
    (!meta.year ||
      !item.ProductionYear ||
      Number(item.ProductionYear) === Number(meta.year))
  );

  const shows = idMatches.length ? idMatches : exactTitle;

  if (!shows.length) {
    console.log(`[Jellyfin] No ${itemType} match for ${meta.name} (${id})`);
    return [];
  }

  let playable = [];

  if (type === 'movie') {
    playable = shows;
  } else if (parsed.season !== null && parsed.episode !== null) {
    for (const show of shows) {
      const episodeData = await jellyfinGet(
        cfg,
        `/Shows/${encodeURIComponent(show.Id)}/Episodes`,
        {
          userId: cfg.userId,
          season: parsed.season,
          fields: 'ProviderIds,MediaSources,MediaStreams',
        }
      );

      const episodes = Array.isArray(episodeData?.Items)
        ? episodeData.Items
        : [];

      const matched = episodes.filter(ep =>
        Number(ep.ParentIndexNumber) === Number(parsed.season) &&
        Number(ep.IndexNumber) === Number(parsed.episode)
      );

      playable.push(...matched);
    }
  }

  const streams = [];

  for (let item of playable) {
    // Check whether each media source has its own video stream metadata.
    const hasSourceVideoStreams = (item.MediaSources || []).some(source =>
      (source.MediaStreams || []).some(stream =>
        stream.Type === 'Video' &&
        (Number(stream.Width) > 0 || Number(stream.Height) > 0)
      )
    );

    // Item-level streams are only a safe fallback when there is
    // no more than one media source.
    const hasSingleSourceItemVideo =
      (!item.MediaSources || item.MediaSources.length <= 1) &&
      (item.MediaStreams || []).some(stream =>
        stream.Type === 'Video' &&
        (Number(stream.Width) > 0 || Number(stream.Height) > 0)
      );

    if (!hasSourceVideoStreams && !hasSingleSourceItemVideo) {
      try {
        const details = await jellyfinGet(
          cfg,
          `/Items/${encodeURIComponent(item.Id)}`,
          {
            userId: cfg.userId,
            fields: 'MediaSources,MediaStreams,ProviderIds',
          }
        );

        item = { ...item, ...details };
      } catch (err) {
        console.warn(
          '[Jellyfin] Could not load media details:',
          item.Id,
          err.message
        );
      }
    }

    const sources =
      Array.isArray(item.MediaSources) && item.MediaSources.length
        ? item.MediaSources
        : [null];

    for (const source of sources) {
      const resolution = jellyfinResolution(item, source);

      console.log('[Jellyfin] Media source diagnostic:', {
  item: item.Name,
  itemId: item.Id,

  itemLevelVideoStreams: (item.MediaStreams || [])
    .filter(stream => stream.Type === 'Video')
    .map(stream => ({
      width: stream.Width,
      height: stream.Height,
      displayTitle: stream.DisplayTitle,
      videoRange: stream.VideoRange,
      videoCodec: stream.Codec,
      bitrate: stream.BitRate,
      keys: Object.keys(stream),
    })),

  mediaSource: source ? {
    id: source.Id,
    name: source.Name,
    container: source.Container,
    size: source.Size,
    videoStreams: (source.MediaStreams || [])
      .filter(stream => stream.Type === 'Video')
      .map(stream => ({
        width: stream.Width,
        height: stream.Height,
        displayTitle: stream.DisplayTitle,
        videoRange: stream.VideoRange,
        videoCodec: stream.Codec,
        bitrate: stream.BitRate,
        keys: Object.keys(stream),
      })),
    mediaStreamCount: source.MediaStreams?.length || 0,
    keys: Object.keys(source),
  } : null,
});
   

      streams.push(
        await buildJellyfinStream(
          cfg,
          item,
          meta.name,
          addonBaseUrl,
          type === 'series' ? parsed.season : null,
          type === 'series' ? parsed.episode : null,
          source
        )
      );
    }
  }

  console.log(
    `[Jellyfin] ${type} ${id} -> ${streams.length} stream(s)`
  );

  return streams;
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

  if ((!epTitle || !epReleased) && (imdbCand?.id || tvdbCand?.id)) {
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
        epTitle = epTitle || epRes.data?.name || null;
        epReleased = epReleased || (epRes.data?.airdate ? String(epRes.data.airdate).slice(0, 10) : null);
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

  if (parsed.provider === 'imdb' && tmdbKey) {
    try {
      const findRes = await axios.get(
        `https://api.themoviedb.org/3/find/${encodeURIComponent(parsed.id)}`,
        { params: { api_key: tmdbKey, external_source: 'imdb_id' }, timeout: 5000 }
      );
      const tvResults = Array.isArray(findRes.data?.tv_results) ? findRes.data.tv_results : [];
      const movieResults = Array.isArray(findRes.data?.movie_results) ? findRes.data.movie_results : [];
      const primary = itemType === 'movie' ? movieResults[0] : tvResults[0];
      if (primary?.id) {
        found.set(`tmdb:${primary.id}`, { provider: 'tmdb', id: String(primary.id) });
      }
    } catch {
      // Ignore TMDB find error
    }
  }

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

  const imdbCand = candidates.find(
    candidate => candidate.provider === 'imdb'
  );

  const baseId =
    parsed.provider === 'imdb'
      ? parsed.id
      : imdbCand?.id || `${parsed.provider}:${parsed.id}`;

  const info = await resolveCinemetaInfo(
    itemType === 'movie' ? 'movie' : 'series',
    baseId,
    parsed.season,
    parsed.episode
  );

  const title = info?.name;
  const session = await getValidSession(cfg, false);

  console.log('[SiloBridge DIAGNOSTIC] Series lookup:', {
    requestedId: `${parsed.provider}:${parsed.id}`,
    itemType,
    resolvedCandidates: candidates,
    cinemetaLookupId: baseId,
    resolvedTitle: title || null,
    resolvedYear: info?.year || null,
  });

  if (!title) {
    console.log(
      '[SiloBridge DIAGNOSTIC] Search skipped: Cinemeta returned no title.',
      {
        requestedId: `${parsed.provider}:${parsed.id}`,
        candidates,
      }
    );

    return {
      matches: [],
      candidates,
      session,
      method: 'None',
    };
  }

  const { data, session: activeSession } = await siloV2Get(
    cfg,
    SILO_V2_ROUTES.searchItemsPath,
    {
      source: 'query',
      q: title,
      type: itemType,
    }
  );

  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : [];

  const normTarget = normalizeTitle(title);

  const diagnostics = items.map(item => {
    const matchedCandidate = matchAnyCandidateId(item, candidates);
    const normalizedItemTitle = normalizeTitle(item.title);

    return {
      title: item.title,
      content_id: item.content_id,
      providerIds: {
        imdb_id: item.imdb_id || null,
        tmdb_id: item.tmdb_id || null,
        tvdb_id: item.tvdb_id || null,
      },
      normalizedTitle: normalizedItemTitle,
      exactTitleMatch: normalizedItemTitle === normTarget,
      matchedCandidate: matchedCandidate
        ? `${matchedCandidate.provider}:${matchedCandidate.id}`
        : null,
    };
  });

  console.log('[SiloBridge DIAGNOSTIC] Silo search response:', {
    requestedTitle: title,
    normalizedTitle: normTarget,
    candidateIds: candidates,
    returnedCount: items.length,
    returnedItems: diagnostics,
  });

  const idMatches = items.filter(item =>
    Boolean(matchAnyCandidateId(item, candidates))
  );

  const exactTitle = idMatches.filter(
    item => normalizeTitle(item.title) === normTarget
  );

  const chosen = exactTitle.length > 0
    ? exactTitle
    : idMatches;

  if (chosen.length > 0) {
    const matched = matchAnyCandidateId(chosen[0], candidates);

    console.log('[SiloBridge DIAGNOSTIC] Silo result accepted:', {
      title: chosen[0].title,
      content_id: chosen[0].content_id,
      matchedBy: matched
        ? `${matched.provider}:${matched.id}`
        : 'Unknown',
    });

    return {
      matches: [chosen[0]],
      candidates,
      session: activeSession,
      method: matched
        ? `ExternalId(${matched.provider}:${matched.id})`
        : `Title(${title})`,
    };
  }

  console.log('[SiloBridge DIAGNOSTIC] No Silo result accepted:', {
    requestedTitle: title,
    returnedCount: items.length,
    reason: items.length
      ? 'Silo returned items, but none matched the resolved external IDs.'
      : 'Silo returned no items for the title search.',
    candidates,
  });

  return {
    matches: [],
    candidates,
    session: activeSession,
    method: 'None',
  };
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

function normalizeEpisodeDate(value) {
  if (!value) return null;
  const text = String(value).trim();
  const isoDate = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoDate) return isoDate[1];
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function episodeDateDistanceDays(firstDate, secondDate) {
  if (!firstDate || !secondDate) return null;
  const first = Date.parse(`${firstDate}T00:00:00Z`);
  const second = Date.parse(`${secondDate}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
  return Math.round(Math.abs(first - second) / 86400000);
}

function getSiloEpisodeDate(ep) {
  const candidates = [
    ep?.air_date, ep?.airdate, ep?.released, ep?.release_date,
    ep?.original_air_date, ep?.first_aired, ep?.published_at, ep?.date,
    ep?.metadata?.air_date, ep?.metadata?.airdate,
    ep?.metadata?.released, ep?.metadata?.release_date,
  ];
  for (const value of candidates) {
    const date = normalizeEpisodeDate(value);
    if (date) return date;
  }
  return null;
}

function getSiloEpisodeTitle(ep) {
  return ep?.title || ep?.name || ep?.episode_title || ep?.metadata?.title || ep?.metadata?.name || null;
}

function parseSiloEpisodeNumbers(ep) {
  const seasonNum = Number(ep?.season_number ?? ep?.season ?? ep?.parent_index_number);
  const episodeNum = Number(ep?.episode_number ?? ep?.episode ?? ep?.index_number);
  if (Number.isInteger(seasonNum) && Number.isInteger(episodeNum)) {
    return { season: seasonNum, episode: episodeNum };
  }

  const match = String(ep?.content_id || ep?.id || '').match(/-(\d+)-(\d+)$/);
  if (match) {
    return { season: Number(match[1]), episode: Number(match[2]) };
  }
  return null;
}

function isPlaceholderTitle(normalizedTitle) {
  return !normalizedTitle || ['tba', 'tbd', 'untitled', 'episode'].includes(normalizedTitle);
}

async function getEpisodesV2(cfg, seriesContentId, targetSeason, targetEpisode, meta = null) {
  let seasonResults = [];
  let activeSession = null;

  console.log('\n[SiloBridge DIAGNOSTIC] ===== EPISODE LOOKUP START =====');
  console.log('[SiloBridge DIAGNOSTIC] Requested episode:', {
    seriesContentId,
    targetSeason,
    targetEpisode,
    requestedTitle: meta?.epTitle || null,
    requestedReleaseDate: meta?.epReleased || null,
    seriesCandidates: meta?.seriesCandidates || [],
  });

  // Resolve the requested episode's external IDs using TMDB.
  const requestedIds = await resolveRequestedEpisodeExternalIds(
    cfg,
    meta?.seriesCandidates || [],
    targetSeason,
    targetEpisode
  );

  console.log('[SiloBridge DIAGNOSTIC] Requested external IDs:', requestedIds);

  const seasonsPath = SILO_V2_ROUTES.seriesSeasonsPath.replace(
    '{seriesId}',
    encodeURIComponent(seriesContentId)
  );

  console.log('[SiloBridge DIAGNOSTIC] Fetching Silo seasons:', seasonsPath);

  const seasonsResult = await siloV2Get(cfg, seasonsPath);
  activeSession = seasonsResult.session || activeSession;

  const seasonsData = seasonsResult.data || {};
  const seasons = Array.isArray(seasonsData)
    ? seasonsData
    : (seasonsData.items || []);

  console.log('[SiloBridge DIAGNOSTIC] Silo seasons returned:', seasons.length);

  console.log(
    '[SiloBridge DIAGNOSTIC] Season list:',
    seasons.map((season) => ({
      season_number: season.season_number,
      title: season.title || season.name || null,
      content_id: season.content_id || null,
    }))
  );

  if (!seasons.length) {
    console.warn(
      '[SiloBridge DIAGNOSTIC] No seasons returned for series:',
      seriesContentId
    );
  }

  // Search every Silo season because Silo and Stremio may number seasons differently.
  for (let i = 0; i < seasons.length; i += 5) {
    const batch = seasons.slice(i, i + 5);

    console.log(
      '[SiloBridge DIAGNOSTIC] Fetching season batch:',
      batch.map((season) => season.season_number)
    );

    const batchResults = await Promise.all(
      batch.map(async (season) => {
        const path = SILO_V2_ROUTES.seriesEpisodesPath
          .replace('{seriesId}', encodeURIComponent(seriesContentId))
          .replace(
            '{seasonNumber}',
            encodeURIComponent(String(season.season_number))
          );

        try {
          const result = await siloV2Get(cfg, path);

          const data = result.data || {};
          const episodes = Array.isArray(data)
            ? data
            : (data.items || []);

          console.log(
            '[SiloBridge DIAGNOSTIC] Season episode response:',
            {
              siloSeason: season.season_number,
              episodeCount: episodes.length,
              path,
            }
          );

          return result;
        } catch (err) {
          console.error(
            '[SiloBridge DIAGNOSTIC] Season episode lookup failed:',
            {
              siloSeason: season.season_number,
              status: err.response?.status || null,
              response: err.response?.data || null,
              message: err.message,
            }
          );

          return null;
        }
      })
    );

    for (const seasonResult of batchResults) {
      if (!seasonResult) continue;

      activeSession = seasonResult.session || activeSession;

      const data = seasonResult.data || {};
      const episodes = Array.isArray(data)
        ? data
        : (data.items || []);

      seasonResults.push(...episodes);
    }
  }

  console.log(
    '[SiloBridge DIAGNOSTIC] Total Silo episode records collected:',
    seasonResults.length
  );

  // Show the episode metadata Silo actually returned.
  // This is especially useful when external IDs or air dates are missing.
  console.log(
    '[SiloBridge DIAGNOSTIC] Silo episode candidates:',
    seasonResults.map((ep) => ({
      content_id: ep.content_id || null,
      title: getSiloEpisodeTitle(ep),
      season_number: ep.season_number ?? ep.season ?? null,
      episode_number: ep.episode_number ?? ep.episode ?? null,
      tmdb_id: ep.tmdb_id || null,
      imdb_id: ep.imdb_id || null,
      tvdb_id: ep.tvdb_id || null,
      air_date: getSiloEpisodeDate(ep),
      raw_air_date: ep.air_date || ep.airdate || ep.released || null,
    }))
  );

  // First attempt: exact external-ID matching.
  let matched = requestedIds
    ? seasonResults.filter((ep) =>
        episodeMatchesExternalIds(ep, requestedIds)
      )
    : [];

  if (matched.length) {
    console.log(
      '[SiloBridge DIAGNOSTIC] Episode match method: exact external ID'
    );

    console.log(
      '[SiloBridge DIAGNOSTIC] Exact ID matches:',
      matched.map((ep) => ({
        content_id: ep.content_id,
        title: getSiloEpisodeTitle(ep),
        tmdb_id: ep.tmdb_id || null,
        imdb_id: ep.imdb_id || null,
        tvdb_id: ep.tvdb_id || null,
      }))
    );
  } else {
    console.log(
      '[SiloBridge DIAGNOSTIC] No exact external-ID match found.'
    );

    // Fallback is allowed only when BOTH normalized title and exact air date match.
    // Never match by title alone, date alone, or season/episode numbering alone.
    const requestedTitle = normalizeTitle(meta?.epTitle);
    const requestedDate = normalizeEpisodeDate(meta?.epReleased);

    console.log(
      '[SiloBridge DIAGNOSTIC] Checking title/date fallback:',
      {
        requestedTitle,
        requestedDate,
        idLookupAvailable: Boolean(requestedIds),
      }
    );

    if (requestedTitle && requestedDate) {
      const fallbackMatches = seasonResults.filter((ep) => {
        const siloTitle = normalizeTitle(getSiloEpisodeTitle(ep));
        const siloDate = getSiloEpisodeDate(ep);

        return (
          siloTitle === requestedTitle &&
          siloDate === requestedDate
        );
      });

      console.log(
        '[SiloBridge DIAGNOSTIC] Title/date fallback candidates:',
        fallbackMatches.map((ep) => ({
          content_id: ep.content_id,
          title: getSiloEpisodeTitle(ep),
          air_date: getSiloEpisodeDate(ep),
        }))
      );

      if (fallbackMatches.length === 1) {
        matched = fallbackMatches;

        console.log(
          '[SiloBridge DIAGNOSTIC] Episode match method: exact normalized title + air date'
        );
      } else if (fallbackMatches.length > 1) {
        console.warn(
          '[SiloBridge DIAGNOSTIC] Title/date fallback was ambiguous; refusing to choose:',
          {
            matchCount: fallbackMatches.length,
            requestedTitle,
            requestedDate,
          }
        );
      } else {
        console.log(
          '[SiloBridge DIAGNOSTIC] No exact ID or unique title/date match; returning no episode.',
          {
            requestedTitle,
            requestedDate,
            idLookupAvailable: Boolean(requestedIds),
            totalSiloEpisodesChecked: seasonResults.length,
          }
        );
      }
    } else {
      console.log(
        '[SiloBridge DIAGNOSTIC] Cannot use title/date fallback because metadata is incomplete.',
        {
          requestedTitle: meta?.epTitle || null,
          requestedDate: meta?.epReleased || null,
        }
      );
    }
  }

  console.log(
    '[SiloBridge DIAGNOSTIC] Final matched episode count:',
    matched.length
  );

  // Hydrate matched episodes with their watch data.
  const hydrated = [];

  for (const ep of matched) {
    try {
      const watchPath = `/api/v2/watch/${encodeURIComponent(ep.content_id)}`;

      console.log(
        '[SiloBridge DIAGNOSTIC] Fetching episode watch data:',
        {
          title: getSiloEpisodeTitle(ep),
          content_id: ep.content_id,
          path: watchPath,
        }
      );

      const watchResult = await siloV2Get(cfg, watchPath);
      activeSession = watchResult.session || activeSession;

      const watchData = watchResult.data || {};

      hydrated.push({
        ...ep,
        ...watchData,
      });

      console.log(
        '[SiloBridge DIAGNOSTIC] Episode watch data received:',
        {
          title: getSiloEpisodeTitle(ep),
          content_id: ep.content_id,
          versions: Array.isArray(watchData.versions)
            ? watchData.versions.length
            : 0,
          versionDetails: Array.isArray(watchData.versions)
            ? watchData.versions.map((version) => ({
                file_id: version.file_id || null,
                media_file_id: version.media_file_id || null,
                name: version.name || null,
                quality: version.quality || null,
              }))
            : [],
        }
      );
    } catch (err) {
      console.error(
        '[SiloBridge DIAGNOSTIC] Episode watch lookup failed:',
        {
          title: getSiloEpisodeTitle(ep),
          content_id: ep.content_id,
          status: err.response?.status || null,
          response: err.response?.data || null,
          message: err.message,
        }
      );
    }
  }

  console.log(
    '[SiloBridge DIAGNOSTIC] Episode lookup finished:',
    {
      seriesContentId,
      targetSeason,
      targetEpisode,
      totalEpisodesChecked: seasonResults.length,
      matchedEpisodes: matched.length,
      hydratedEpisodes: hydrated.length,
    }
  );

  console.log('[SiloBridge DIAGNOSTIC] ===== EPISODE LOOKUP END =====\n');

  return {
    episodes: hydrated,
    session: activeSession,
  };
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
    cfg,
    fileId: String(fileId),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60 * 1000,
    refreshPromise: null,
  });

  const isEpisode = Number.isInteger(season) && Number.isInteger(episode);
  const resolution = version?.resolution;

  console.log('[SiloBridge DEBUG] Stream display:', {
    title: title,
    season: season,
    episode: episode,
    itemTitle: item.title
  });

  const displayLines = [
    resolution,
    isEpisode
      ? `${title || item.title || 'Silo'}\nSE${season} * EP${String(episode).padStart(2, '0')}`
      : (title || item.title || 'Silo'),
    cfg?.addonName || 'Silo',
  ].filter(Boolean);

  return {
    name: '\u200B',
    title: displayLines.join('\n'),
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
    name: cfg?.addonName || (cfg?.type === 'jellyfin' ? 'Jellyfin Server' : 'Silo Server'),
    description: cfg?.type === 'jellyfin' ? 'Jellyfin Stremio stream resolver' : 'Native /api/v2 stream resolver for Silo Server',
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

app.post('/api/jellyfin/auth', async (req, res) => {
  const { serverUrl, username, password, addonName } = req.body || {};
  if (!serverUrl || !username || !password) {
    return res.status(400).json({ error: 'Jellyfin server URL, username, and password are required.' });
  }
  try {
    const normalizedUrl = String(serverUrl).replace(/\/+$/, '');
    const session = await authenticateJellyfin({ serverUrl: normalizedUrl, username, password });
    const tokenConfig = encodeConfig({
      type: 'jellyfin',
      serverUrl: normalizedUrl,
      username,
      password,
      accessToken: session.accessToken,
      userId: session.userId,
      addonName: String(addonName || '').trim().slice(0, 50) || 'Jellyfin',
    });
    return res.json({ configToken: tokenConfig });
  } catch (err) {
    console.error('[Jellyfin] Authentication failed:', err.response?.status || '', err.response?.data || err.message);
    return res.status(err.response?.status || 500).json({
      error: err.response?.data?.Message || err.response?.data?.message || err.message,
    });
  }
});

async function computeStreams(cfg, type, id, addonBaseUrl) {
  if (cfg?.type === 'jellyfin') return computeJellyfinStreams(cfg, type, id, addonBaseUrl);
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
  if (!cfg?.serverUrl || !cfg?.username || (cfg.type === 'jellyfin' && (!cfg.accessToken || !cfg.userId))) {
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

async function refreshDirectDownloadTarget(target) {
  if (!target.cfg || !target.fileId) return;
  if (target.expiresAt && target.expiresAt > Date.now() + 60000) return;
  if (target.refreshPromise) return target.refreshPromise;

  target.refreshPromise = (async () => {
    const session = await getValidSession(target.cfg);
    const response = await axios.post(
      `${session.serverUrl}/api/v2/direct-download/links`,
      { file_id: target.fileId },
      { headers: buildV2Headers(session), timeout: 30000 }
    );
    const link = response.data || {};
    if (!link.url || !link.expires_at) {
      throw new Error('Silo did not return a renewed direct-download link.');
    }
    target.url = new URL(link.url, session.serverUrl).toString();
    const expiresAt = Date.parse(link.expires_at);
    target.expiresAt = Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60 * 1000;
    target.serverUrl = session.serverUrl;
    console.log('[SiloBridge] Renewed direct-download link for file:', target.fileId);
  })();

  try {
    await target.refreshPromise;
  } finally {
    target.refreshPromise = null;
  }
}

app.get('/__media/:mediaKey', async (req, res) => {
  const target = mediaTargets.get(req.params.mediaKey);
  if (!target) {
    return res.status(404).send('Playback session not found. Request the stream again.');
  }
  try {
    await refreshDirectDownloadTarget(target);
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

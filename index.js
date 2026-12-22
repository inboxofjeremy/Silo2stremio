const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT) || 7000;

app.use(cors());
app.use(express.json());

// Keep Railway logs readable: hide verbose diagnostic dumps.
// A single concise [STREAM] line is emitted for each completed lookup.
const originalConsoleLog = console.log.bind(console);
console.log = (...args) => {
  const label = String(args[0] || '');
  if (/^\[(?:SiloBridge|Jellyfin)(?: DIAGNOSTIC| DEBUG)\]/.test(label)) return;
  originalConsoleLog(...args);
};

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

function jellyfinResolution(mediaSource) {
  const source = mediaSource || {};

  // Use ONLY this media source's streams. Falling back to item.MediaStreams
  // reuses the same first-version dimensions for every alternate version.
  const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
  const video = streams.find((stream) => String(stream.Type).toLowerCase() === 'video') || {};
  const width = Number(video.Width || source.Width || 0);
  const height = Number(video.Height || source.Height || 0);

  if (height >= 2000 || width >= 3500) return '4K';
  if (height >= 1000 || width >= 1900) return '1080p';
  if (height >= 700 || width >= 1200) return '720p';
  if (height > 0) return `${height}p`;

  // Some Jellyfin libraries encode quality in the version label or filename.
  const sourceLabel = `${source.Name || ''} ${source.Path || ''}`;
  if (/2160|4k|uhd/i.test(sourceLabel)) return '4K';
  if (/1080|fhd/i.test(sourceLabel)) return '1080p';
  if (/720|hd\b/i.test(sourceLabel)) return '720p';
  if (/480|sd\b/i.test(sourceLabel)) return '480p';
  return 'Quality unknown';
}

async function buildJellyfinStream(cfg, item, mediaSource, title, addonBaseUrl, season = null, episode = null) {
  const mediaKey = crypto.randomBytes(18).toString('base64url');

  const params = new URLSearchParams({
    static: 'true',
    api_key: cfg.accessToken,
  });

  if (mediaSource?.Id) {
    params.set('MediaSourceId', mediaSource.Id);
  }

  const streamUrl = `${cfg.serverUrl}/Videos/${encodeURIComponent(item.Id)}/stream?${params.toString()}`;
  mediaTargets.set(mediaKey, { url: streamUrl, headers: {}, serverUrl: cfg.serverUrl });
  const resolution = jellyfinResolution(mediaSource);
  const isEpisode = Number.isInteger(season) && Number.isInteger(episode);
  return {
    name: '\u200B',
    title: isEpisode
      ? `${resolution}\n${title || item.SeriesName || 'Jellyfin'}\nSE${season} * EP${String(episode).padStart(2, '0')}\n${cfg.addonName || 'Jellyfin'}`
      : `${resolution}\n${title || item.Name || 'Jellyfin'}\n${cfg.addonName || 'Jellyfin'}`,
    url: `${addonBaseUrl}/__media/${mediaKey}`,
    behaviorHints: { notWebReady: false, bingeGroup: 'jellyfin-original' },
  };
}

async function computeJellyfinStreams(cfg, type, id, addonBaseUrl) {
  const parsed = parseStremioId(id);
  if (!parsed) return [];
  const itemType = type === 'movie' ? 'Movie' : 'Series';
  const candidates = await resolveEquivalentIds(parsed, type === 'movie' ? 'movie' : 'series', cfg);
  const imdb = candidates.find((candidate) => candidate.provider === 'imdb');
  const lookupId = imdb?.id || (parsed.provider === 'imdb' ? parsed.id : `${parsed.provider}:${parsed.id}`);
  const meta = await resolveCinemetaInfo(type === 'movie' ? 'movie' : 'series', lookupId, parsed.season, parsed.episode);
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
  // Only accept an exact external-provider ID match. Jellyfin's searchTerm
  // can return similarly named items, so falling back to a title match can
  // create false stream cards for media that is not actually in this library.
  const shows = items.filter((item) => jellyfinProviderMatch(item, candidates));
  if (!shows.length) {
    console.log('[Jellyfin] No exact provider-ID match; refusing title-only fallback:', {
      itemType,
      requestedTitle: meta.name,
      requestedId: id,
      candidates,
      searchResults: items.length,
    });
    return [];
  }
  let playable = [];
  if (type === 'movie') {
    playable = shows;
  } else if (parsed.season !== null && parsed.episode !== null) {
    for (const show of shows) {
      const episodeData = await jellyfinGet(cfg, `/Shows/${encodeURIComponent(show.Id)}/Episodes`, {
        userId: cfg.userId,
        season: parsed.season,
        fields: 'ProviderIds,MediaSources,MediaStreams',
      });
      const episodes = Array.isArray(episodeData?.Items) ? episodeData.Items : [];
      const matched = episodes.filter((ep) => Number(ep.ParentIndexNumber) === Number(parsed.season) && Number(ep.IndexNumber) === Number(parsed.episode));
      playable.push(...matched);
    }
  }
  const streams = [];

  for (let item of playable) {
    // Jellyfin's PlaybackInfo endpoint is a POST endpoint. Its response
    // contains the authoritative media-source IDs needed by /Videos/{id}/stream.
    let mediaSources = [];
    try {
      const playbackResponse = await axios.post(
        `${cfg.serverUrl}/Items/${encodeURIComponent(item.Id)}/PlaybackInfo`,
        { UserId: cfg.userId },
        {
          params: { api_key: cfg.accessToken },
          headers: jellyfinHeaders(cfg),
          timeout: 20000,
        }
      );
      const playbackInfo = playbackResponse.data;
      if (Array.isArray(playbackInfo?.MediaSources)) {
        mediaSources = playbackInfo.MediaSources;
      }
    } catch (err) {
      console.warn('[Jellyfin] PlaybackInfo POST failed; skipping item rather than creating an unverified stream:', {
        itemId: item.Id,
        status: err.response?.status,
        error: err.response?.data || err.message,
      });
      continue;
    }

    // Log the exact PlaybackInfo response characteristics so we can identify
    // why Jellyfin is advertising a source for an item it cannot play.
    console.log('[Jellyfin DIAGNOSTIC] PlaybackInfo item:', {
      itemId: item.Id,
      itemName: item.Name || null,
      itemType: item.Type || null,
      itemPath: item.Path || null,
      mediaSourceCount: mediaSources.length,
      mediaSources: mediaSources.map((source) => ({
        id: source?.Id || null,
        name: source?.Name || null,
        path: source?.Path || null,
        protocol: source?.Protocol || null,
        type: source?.Type || null,
        container: source?.Container || null,
        isRemote: source?.IsRemote ?? null,
        supportsDirectPlay: source?.SupportsDirectPlay ?? null,
        supportsDirectStream: source?.SupportsDirectStream ?? null,
        supportsTranscoding: source?.SupportsTranscoding ?? null,
        mediaStreams: Array.isArray(source?.MediaStreams)
          ? source.MediaStreams.map((stream) => ({
              type: stream?.Type || null,
              codec: stream?.Codec || null,
              width: stream?.Width || null,
              height: stream?.Height || null,
            }))
          : [],
      })),
    });

    // Metadata-only library entries can still be returned by /Items and may
    // even produce a MediaSourceId. Require an actual file path AND a video
    // stream in PlaybackInfo before exposing a Stremio stream card.
    const validMediaSources = mediaSources.filter((source) => {
      const hasSourceId = typeof source?.Id === 'string' && source.Id.trim().length > 0;
      const sourceName = String(source?.Name || '').trim().toLowerCase();
      const sourcePath = String(source?.Path || '').trim().replace(/\\\\/g, '/').toLowerCase();
      const isNoStreamsPlaceholder =
        sourceName === 'no streams found' ||
        sourcePath === '/videos/no-streams' ||
        sourcePath.endsWith('/videos/no-streams');
      const hasFilePath = typeof source?.Path === 'string' && source.Path.trim().length > 0;
      const hasVideoStream = Array.isArray(source?.MediaStreams) &&
        source.MediaStreams.some((mediaStream) =>
          String(mediaStream?.Type || '').toLowerCase() === 'video'
        );
      return hasSourceId && hasFilePath && hasVideoStream && !isNoStreamsPlaceholder;
    });

    if (!validMediaSources.length) {
      console.log('[Jellyfin] Skipping item without a real video file source:', {
        itemId: item.Id,
        mediaSourceCount: mediaSources.length,
        sources: mediaSources.map((source) => ({
          hasId: Boolean(source?.Id),
          hasPath: Boolean(source?.Path),
          hasVideoStream: Array.isArray(source?.MediaStreams) &&
            source.MediaStreams.some((mediaStream) =>
              String(mediaStream?.Type || '').toLowerCase() === 'video'
            ),
        })),
      });
      continue;
    }

    for (const mediaSource of validMediaSources) {
      streams.push(await buildJellyfinStream(
        cfg,
        item,
        mediaSource,
        meta.name,
        addonBaseUrl,
        type === 'series' ? parsed.season : null,
        type === 'series' ? parsed.episode : null
      ));
    }
  }

  console.log(`[Jellyfin] ${type} ${id} -> ${streams.length} stream(s)`);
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

  // Fill whichever metadata field Cinemeta did not provide.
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

  // IMDb requests need the reverse lookup as well. Cinemeta commonly returns
  // the IMDb ID but not the TMDB ID, which prevents exact TMDB episode lookup.
  if (parsed.provider === 'imdb' && tmdbKey) {
    try {
      const res = await axios.get(
        `https://api.themoviedb.org/3/find/${encodeURIComponent(parsed.id)}`,
        {
          params: { api_key: tmdbKey, external_source: 'imdb_id' },
          timeout: 6000,
        }
      );
      const results = itemType === 'movie'
        ? (res.data?.movie_results || [])
        : (res.data?.tv_results || []);
      if (results.length === 1 && results[0]?.id) {
        found.set(`tmdb:${results[0].id}`, {
          provider: 'tmdb',
          id: String(results[0].id),
        });
      } else if (results.length > 1) {
        console.warn('[SiloBridge DIAGNOSTIC] IMDb to TMDB lookup was ambiguous:', {
          imdb: parsed.id,
          matches: results.map((item) => item.id),
        });
      }
    } catch (err) {
      console.warn('[SiloBridge DIAGNOSTIC] IMDb to TMDB lookup failed:', {
        imdb: parsed.id,
        status: err.response?.status,
        error: err.response?.data || err.message,
      });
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

const kidsCatalogCache = new Map();
const KIDS_TV_CATALOG_URL = 'https://inboxofjeremy.github.io/Kidsmovies/catalog/series/kids_tv.json';

async function resolveKidsCatalogMetadata(parsed, itemType) {
  if (itemType !== 'series') return null;

  const cacheKey = 'kids-tv-catalog';
  let metas = kidsCatalogCache.get(cacheKey);
  if (!metas || metas.expiresAt <= Date.now()) {
    try {
      const response = await axios.get(KIDS_TV_CATALOG_URL, { timeout: 8000 });
      metas = {
        items: Array.isArray(response.data?.metas) ? response.data.metas : [],
        expiresAt: Date.now() + 30 * 60 * 1000,
      };
      kidsCatalogCache.set(cacheKey, metas);
    } catch (err) {
      console.warn('[SiloBridge DIAGNOSTIC] Kids TV catalog metadata fallback failed:', {
        status: err.response?.status,
        error: err.message,
      });
      return null;
    }
  }

  const requestedId = String(parsed.id || '').replace(/^tt/i, '');
  const item = metas.items.find((entry) => {
    if (parsed.provider === 'imdb') {
      return [entry.id, entry.imdb_id, entry.imdb]
        .some((value) => String(value || '').replace(/^tt/i, '') === requestedId);
    }
    if (parsed.provider === 'tmdb') return String(entry.tmdb_id || '') === requestedId;
    if (parsed.provider === 'tvdb') return String(entry.tvdb_id || '') === requestedId;
    return false;
  });

  if (!item?.name) return null;

  return {
    title: item.name,
    year: item.releaseInfo ? Number(String(item.releaseInfo).slice(0, 4)) || null : null,
    candidates: [
      item.imdb_id || item.imdb ? { provider: 'imdb', id: String(item.imdb_id || item.imdb) } : null,
      item.tmdb_id ? { provider: 'tmdb', id: String(item.tmdb_id) } : null,
      item.tvdb_id ? { provider: 'tvdb', id: String(item.tvdb_id) } : null,
    ].filter(Boolean),
  };
}

async function resolveSiloSearchTitle(cfg, parsed, candidates, itemType, catalogMeta = null) {
  // Prefer Cinemeta, as before. A Cinemeta miss must not prevent an ID-based
  // Silo search when TMDB or TVDB identifiers are already available.
  const imdbCand = candidates.find((c) => c.provider === 'imdb');
  const baseId = parsed.provider === 'imdb'
    ? parsed.id
    : imdbCand?.id || `${parsed.provider}:${parsed.id}`;

  const info = await resolveCinemetaInfo(
    itemType === 'movie' ? 'movie' : 'series',
    baseId,
    parsed.season,
    parsed.episode
  );

  if (info?.name) {
    return { title: info.name, year: info.year || null, source: 'Cinemeta' };
  }

  if (catalogMeta?.title) {
    console.log('[SiloBridge DIAGNOSTIC] Series title resolved through Kids TV catalog:', {
      title: catalogMeta.title,
      matchedBy: `${parsed.provider}:${parsed.id}`,
      catalogCandidates: catalogMeta.candidates,
    });
    return { title: catalogMeta.title, year: catalogMeta.year || null, source: 'Kids TV catalog' };
  }

  console.warn('[SiloBridge DIAGNOSTIC] Cinemeta title unavailable; trying metadata fallback.', {
    requestedId: `${parsed.provider}:${parsed.id}`,
    candidates,
  });

  // For movies, IMDb-to-TMDB resolution may already have supplied the exact
  // TMDB ID even when Cinemeta has no metadata. Use that ID to recover the
  // title instead of skipping the Silo search.
  if (itemType === 'movie') {
    const tmdbCand = candidates.find((c) => c.provider === 'tmdb');
    const tmdbKey = (cfg?.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();

    if (tmdbCand?.id && tmdbKey) {
      try {
        const response = await axios.get(
          `https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbCand.id)}`,
          { params: { api_key: tmdbKey }, timeout: 7000 }
        );
        const name = response.data?.title;
        if (name) {
          const year = response.data?.release_date
            ? Number(String(response.data.release_date).slice(0, 4))
            : null;
          console.log('[SiloBridge DIAGNOSTIC] Movie title resolved through TMDB:', {
            title: name, year, tmdb: tmdbCand.id,
          });
          return { title: name, year, source: 'TMDB' };
        }
      } catch (err) {
        console.warn('[SiloBridge DIAGNOSTIC] TMDB movie title fallback failed:', {
          tmdb: tmdbCand.id,
          status: err.response?.status,
          error: err.response?.data || err.message,
        });
      }
    } else {
      console.warn('[SiloBridge DIAGNOSTIC] TMDB movie title fallback unavailable:', {
        hasTmdbId: Boolean(tmdbCand?.id),
        hasApiKey: Boolean(tmdbKey),
      });
    }
  }

  // Use the configured/environment TMDB key and the incoming TMDB series ID.
  if (itemType === 'series' && parsed.provider === 'tmdb') {
    const tmdbKey = (cfg?.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
    if (tmdbKey) {
      try {
        const response = await axios.get(
          `https://api.themoviedb.org/3/tv/${encodeURIComponent(parsed.id)}`,
          { params: { api_key: tmdbKey }, timeout: 7000 }
        );
        const name = response.data?.name;
        if (name) {
          const year = response.data?.first_air_date
            ? Number(String(response.data.first_air_date).slice(0, 4))
            : null;
          console.log('[SiloBridge DIAGNOSTIC] Series title resolved through TMDB:', {
            title: name, year,
          });
          return { title: name, year, source: 'TMDB' };
        }
      } catch (err) {
        console.warn('[SiloBridge DIAGNOSTIC] TMDB title fallback failed:', {
          status: err.response?.status,
          error: err.response?.data || err.message,
        });
      }
    } else {
      console.warn('[SiloBridge DIAGNOSTIC] TMDB title fallback unavailable: TMDB_API_KEY is not configured.');
    }
  }

  // TVMaze can resolve the show title directly from the known TVDB ID.
  if (itemType === 'series') {
    const tvdbCand = candidates.find((c) => c.provider === 'tvdb');
    if (tvdbCand?.id) {
      try {
        const response = await axios.get('https://api.tvmaze.com/lookup/shows', {
          params: { thetvdb: tvdbCand.id },
          timeout: 7000,
        });
        const name = response.data?.name;
        if (name) {
          const year = response.data?.premiered
            ? Number(String(response.data.premiered).slice(0, 4))
            : null;
          console.log('[SiloBridge DIAGNOSTIC] Series title resolved through TVMaze:', {
            title: name, year, tvdb: tvdbCand.id,
          });
          return { title: name, year, source: 'TVMaze' };
        }
      } catch (err) {
        console.warn('[SiloBridge DIAGNOSTIC] TVMaze title fallback failed:', {
          status: err.response?.status,
          error: err.response?.data || err.message,
        });
      }
    }
  }

  console.warn('[SiloBridge DIAGNOSTIC] All title lookups failed:', {
    requestedId: `${parsed.provider}:${parsed.id}`,
    candidates,
  });
  return { title: null, year: null, source: 'None' };
}

async function searchSiloV2(cfg, itemType, parsed) {
  const candidates = await resolveEquivalentIds(parsed, itemType, cfg);
  const catalogMeta = await resolveKidsCatalogMetadata(parsed, itemType);
  if (catalogMeta?.candidates) {
    for (const candidate of catalogMeta.candidates) {
      if (!candidates.some((existing) =>
        existing.provider === candidate.provider && String(existing.id) === String(candidate.id)
      )) {
        candidates.push(candidate);
      }
    }
  }

  console.log('[SiloBridge DIAGNOSTIC] Series lookup:', {
    requestedId: `${parsed.provider}:${parsed.id}`,
    itemType,
    resolvedCandidates: candidates,
  });

  const resolved = await resolveSiloSearchTitle(cfg, parsed, candidates, itemType, catalogMeta);
  const title = resolved.title;
  const session = await getValidSession(cfg, false);

  console.log('[SiloBridge DIAGNOSTIC] Search title resolution:', {
    requestedId: `${parsed.provider}:${parsed.id}`,
    title,
    year: resolved.year,
    source: resolved.source,
  });

  if (!title) {
    console.log(`[LOOKUP] ${cfg.addonName || 'Silo'} | no title resolved | candidates: ${candidates.map((c) => `${c.provider}:${c.id}`).join(', ') || 'none'}`);
    console.warn('[SiloBridge DIAGNOSTIC] Search skipped: no title could be resolved.', {
      requestedId: `${parsed.provider}:${parsed.id}`,
      candidates,
    });
    return { matches: [], candidates, session, method: 'None' };
  }

  const { data, session: activeSession } = await siloV2Get(
    cfg,
    SILO_V2_ROUTES.searchItemsPath,
    { source: 'query', q: title, type: itemType }
  );

  const items = Array.isArray(data) ? data : data?.items || [];
  console.log('[SiloBridge DIAGNOSTIC] Silo series search results:', {
    title,
    titleSource: resolved.source,
    resultCount: items.length,
    results: items.map((item) => ({
      title: item.title,
      content_id: item.content_id,
      tmdb_id: item.tmdb_id,
      imdb_id: item.imdb_id,
      tvdb_id: item.tvdb_id,
    })),
  });

  // Preserve strict external-ID matching. Do not accept a title-only match.
  const idMatches = items.filter((item) => Boolean(matchAnyCandidateId(item, candidates)));
  console.log(`[LOOKUP] ${cfg.addonName || 'Silo'} | "${title}" | candidates: ${candidates.map((c) => `${c.provider}:${c.id}`).join(', ') || 'none'} | Silo results: ${items.length} | ID matches: ${idMatches.length}`);
  const normTarget = normalizeTitle(title);
  const exactTitle = idMatches.filter((item) => normalizeTitle(item.title) === normTarget);
  const chosen = exactTitle.length > 0 ? exactTitle : idMatches;

  if (chosen.length > 0) {
    const matched = matchAnyCandidateId(chosen[0], candidates);
    console.log('[SiloBridge DIAGNOSTIC] Silo series accepted:', {
      title: chosen[0].title,
      content_id: chosen[0].content_id,
      matchedBy: matched ? `${matched.provider}:${matched.id}` : null,
      titleSource: resolved.source,
    });
    return {
      matches: [chosen[0]],
      candidates,
      session: activeSession,
      method: matched ? `ExternalId(${matched.provider}:${matched.id})` : `Title(${title})`,
    };
  }

  console.warn('[SiloBridge DIAGNOSTIC] No Silo series matched the resolved title and IDs:', {
    requestedId: `${parsed.provider}:${parsed.id}`,
    title,
    titleSource: resolved.source,
    candidates,
    siloResults: items.length,
  });
  return { matches: [], candidates, session: activeSession, method: 'None' };
}

async function findQiXlSeriesV2(cfg) {
  const expectedIds = [
    { provider: 'tmdb', id: '312415' },
    { provider: 'tvdb', id: '369316' },
  ];
  const { data, session } = await siloV2Get(
    cfg,
    SILO_V2_ROUTES.searchItemsPath,
    { source: 'query', q: 'QI XL', type: 'series' }
  );
  const items = Array.isArray(data) ? data : data?.items || [];
  const matches = items.filter((item) =>
    expectedIds.some((candidate) => matchCatalogItemId(item, candidate.provider, candidate.id))
  );
  if (matches.length !== 1) {
    console.warn('[SiloBridge DIAGNOSTIC] QI XL fallback series lookup was not unique:', {
      resultCount: items.length,
      matchingSeries: matches.map((item) => ({ title: item.title, content_id: item.content_id })),
    });
    return { series: null, session };
  }
  console.log('[SiloBridge DIAGNOSTIC] QI XL fallback series accepted:', {
    title: matches[0].title,
    content_id: matches[0].content_id,
    matchedBy: matchAnyCandidateId(matches[0], expectedIds),
  });
  return { series: matches[0], session };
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

function getSiloEpisodeNumber(ep) {
  const value = ep?.episode_number ?? ep?.episode ?? ep?.episodeNumber ??
    ep?.number ?? ep?.metadata?.episode_number ?? ep?.metadata?.episode ??
    ep?.metadata?.number;
  const number = Number(value);
  if (Number.isInteger(number) && number > 0) return number;
  const titleMatch = String(getSiloEpisodeTitle(ep) || '').trim().match(/^(?:episode|ep)\s*(\d+)$/i);
  return titleMatch ? Number(titleMatch[1]) : null;
}

async function getEpisodesV2(cfg, seriesContentId, targetSeason, targetEpisode, meta = null, options = {}) {
  let seasonResults = [];
  let activeSession = null;
  const requestedIds = await resolveRequestedEpisodeExternalIds(
    cfg,
    meta?.seriesCandidates || [],
    targetSeason,
    targetEpisode
  );

  const seasonsPath = SILO_V2_ROUTES.seriesSeasonsPath.replace(
    '{seriesId}',
    encodeURIComponent(seriesContentId)
  );
  console.log('[SiloBridge DIAGNOSTIC] Fetching Silo seasons:', { seriesContentId, seasonsPath });
  const seasonsResult = await siloV2Get(cfg, seasonsPath);
  activeSession = seasonsResult.session || activeSession;
  const seasonsData = seasonsResult.data || {};
  const seasons = Array.isArray(seasonsData)
    ? seasonsData
    : (seasonsData.items || []);
  console.log('[SiloBridge DIAGNOSTIC] Silo seasons response:', {
    seriesContentId,
    responseShape: Array.isArray(seasonsData) ? 'array' : typeof seasonsData,
    seasonCount: seasons.length,
    seasons: seasons.slice(0, 30).map((season) => ({
      season_number: season.season_number ?? season.number ?? null,
      title: season.title || season.name || null,
      content_id: season.content_id || season.id || null,
    })),
  });

  console.log(`[EPISODES] ${cfg.addonName || 'Silo'} | series ${seriesContentId} | requested S${targetSeason}E${targetEpisode} | seasons: ${seasons.map((season) => season.season_number ?? season.number ?? '?').join(', ') || 'none'}`);

  // Search every Silo season because Silo and Stremio may number seasons differently.
  for (let i = 0; i < seasons.length; i += 5) {
    const batch = seasons.slice(i, i + 5);
    const batchResults = await Promise.all(
      batch.map(async (season) => {
        const seasonNumber = season.season_number ?? season.number;
        const path = SILO_V2_ROUTES.seriesEpisodesPath
          .replace('{seriesId}', encodeURIComponent(seriesContentId))
          .replace('{seasonNumber}', encodeURIComponent(String(seasonNumber)));
        try {
          return await siloV2Get(cfg, path);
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
      activeSession = seasonResult.session || activeSession;
      const data = seasonResult.data || {};
      const episodes = Array.isArray(data) ? data : (data.items || []);
      seasonResults.push(...episodes);
      console.log('[SiloBridge DIAGNOSTIC] Silo season episodes response:', {
        seasonCount: episodes.length,
        sample: episodes.slice(0, 3).map((ep) => ({
          title: getSiloEpisodeTitle(ep),
          content_id: ep.content_id || ep.id || null,
          season_number: ep.season_number ?? ep.season ?? null,
          episode_number: getSiloEpisodeNumber(ep),
          imdb_id: ep.imdb_id || ep.imdb || null,
          tmdb_id: ep.tmdb_id || ep.tmdb || null,
          tvdb_id: ep.tvdb_id || ep.tvdb || null,
          air_date: getSiloEpisodeDate(ep) || null,
        })),
      });
    }
  }

  console.log('[EPISODE-CHECK] ' + (cfg.addonName || 'Silo') + ' | metadata: ' + JSON.stringify({ title: meta?.epTitle || null, date: meta?.epReleased || null }) + ' | sample: ' + JSON.stringify(seasonResults.slice(0, 8).map((ep) => ({ keys: Object.keys(ep || {}), title: getSiloEpisodeTitle(ep), content_id: ep?.content_id || ep?.id || null, season: ep?.season_number ?? ep?.season ?? null, episode: getSiloEpisodeNumber(ep), episode_number_end: ep?.episode_number_end ?? null, spanned_episodes: ep?.spanned_episodes ?? null, files_count: Array.isArray(ep?.files) ? ep.files.length : null, tmdb: ep?.tmdb_id ?? ep?.tmdb ?? ep?.metadata?.tmdb_id ?? null, tvdb: ep?.tvdb_id ?? ep?.tvdb ?? ep?.metadata?.tvdb_id ?? null, imdb: ep?.imdb_id ?? ep?.imdb ?? ep?.metadata?.imdb_id ?? null, date: getSiloEpisodeDate(ep) }))));
  
  console.log('[SiloBridge DIAGNOSTIC] Episode matching inputs:', {
    seriesContentId,
    targetSeason,
    targetEpisode,
    totalEpisodesFound: seasonResults.length,
    requestedIds,
    requestedEpisodeTitle: meta?.epTitle || null,
    requestedEpisodeDate: meta?.epReleased || null,
  });
  let matched = requestedIds
    ? seasonResults.filter((ep) => episodeMatchesExternalIds(ep, requestedIds))
    : [];

  // Silo can store a two-part episode as one playable parent record. In that
  // case the requested episode is represented in spanned_episodes, not by the
  // parent's external IDs. Only accept it when season, episode number, title,
  // and air date all agree with the requested metadata.
  if (!matched.length) {
    const requestedTitle = normalizeTitle(meta?.epTitle);
    const requestedDate = normalizeEpisodeDate(meta?.epReleased);
    const requestedSeason = Number(targetSeason);
    const requestedNumber = Number(targetEpisode);
    if (requestedTitle && requestedDate && Number.isFinite(requestedSeason) && Number.isFinite(requestedNumber)) {
      const spanMatches = seasonResults.filter((ep) => {
        const parentSeason = Number(ep?.season_number ?? ep?.season);
        const parentDate = normalizeEpisodeDate(getSiloEpisodeDate(ep));
        if (parentSeason !== requestedSeason || parentDate !== requestedDate) return false;
        const spans = Array.isArray(ep?.spanned_episodes) ? ep.spanned_episodes : [];
        return spans.some((span) =>
          Number(span?.episode_number) === requestedNumber &&
          normalizeTitle(span?.title || span?.name) === requestedTitle
        );
      });
      if (spanMatches.length === 1) {
        matched = spanMatches;
        console.log('[SiloBridge DEBUG] Episode match method: exact spanned episode number + title + air date');
      } else if (spanMatches.length > 1) {
        console.warn('[SiloBridge DEBUG] Spanned episode match was ambiguous; refusing to choose:', spanMatches.length);
      }
    }
  }

  console.log('[SiloBridge DIAGNOSTIC] Exact episode ID match result:', {
    matchedCount: matched.length,
    sampleLibraryEpisodes: matched.length ? [] : seasonResults.slice(0, 12).map((ep) => ({
      title: getSiloEpisodeTitle(ep),
      content_id: ep.content_id || ep.id || null,
      episode_number: getSiloEpisodeNumber(ep),
      imdb_id: ep.imdb_id || ep.imdb || null,
      tmdb_id: ep.tmdb_id || ep.tmdb || null,
      tvdb_id: ep.tvdb_id || ep.tvdb || null,
      air_date: getSiloEpisodeDate(ep) || null,
    })),
  });

  if (matched.length) {
    console.log('[SiloBridge DEBUG] Episode match method: exact external ID');
  } else {
    // Fallback is allowed only when BOTH normalized title and exact air date match.
    // Never match by title alone, date alone, or season/episode numbering alone.
    const requestedTitle = normalizeTitle(meta?.epTitle);
    const requestedDate = normalizeEpisodeDate(meta?.epReleased);

    if (requestedTitle && requestedDate) {
      const fallbackMatches = seasonResults.filter((ep) => {
        const siloTitle = normalizeTitle(getSiloEpisodeTitle(ep));
        const siloDate = getSiloEpisodeDate(ep);
        const exactTitleAndDate = siloTitle === requestedTitle && siloDate === requestedDate;
        const genericTitle = /^(episode|ep)\s*\d+$/i.test(String(getSiloEpisodeTitle(ep) || '').trim());
        const genericNumberAndDate = options.allowGenericEpisodeTitle === true &&
          genericTitle && getSiloEpisodeNumber(ep) === Number(targetEpisode) &&
          siloDate === requestedDate;
        return exactTitleAndDate || genericNumberAndDate;
      });

      if (fallbackMatches.length === 1) {
        matched = fallbackMatches;
        console.log('[SiloBridge DEBUG] Episode match method:',
          normalizeTitle(getSiloEpisodeTitle(fallbackMatches[0])) === requestedTitle
            ? 'exact normalized title + air date'
            : 'generic episode number + exact air date');
      } else if (fallbackMatches.length > 1) {
        console.warn(
          '[SiloBridge DEBUG] Title/date fallback was ambiguous; refusing to choose:',
          fallbackMatches.length,
          requestedTitle,
          requestedDate
        );
      } else {
        console.log(
          '[SiloBridge DEBUG] No exact ID or unique title/date match; returning no episode.',
          { requestedTitle, requestedDate, idLookupAvailable: Boolean(requestedIds) }
        );
      }
    } else {
      console.log(
        '[SiloBridge DEBUG] Cannot use title/date fallback because metadata is incomplete.',
        { requestedTitle: meta?.epTitle || null, requestedDate: meta?.epReleased || null }
      );
    }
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
        getSiloEpisodeTitle(ep),
        'versions:',
        Array.isArray(watchData.versions) ? watchData.versions.length : 0
      );
    } catch (err) {
      console.error(
        '[SiloBridge] Episode watch lookup failed:',
        getSiloEpisodeTitle(ep),
        err.response?.status || '',
        err.response?.data || err.message
      );
    }
  }

  console.log(`[EPISODES] ${cfg.addonName || 'Silo'} | requested S${targetSeason}E${targetEpisode} | episode records: ${seasonResults.length} | matched: ${matched.length} | playable records: ${hydrated.length} | requested IDs: ${requestedIds ? JSON.stringify(requestedIds) : 'none'}`);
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
    cfg,
    fileId: String(fileId),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60 * 1000,
    refreshPromise: null,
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
      ? `${version?.resolution || 'Original file'}\n${title || item.title || 'Silo'}\nSE${season} * EP${String(episode).padStart(2, '0')}\n${cfg?.addonName || 'Silo'}`
      : `${version?.resolution || 'Original file'}\n${title || item.title || 'Silo'}\n${cfg?.addonName || 'Silo'}`,
    url: `${addonBaseUrl}/__media/${mediaKey}`,
    behaviorHints: { notWebReady: false, bingeGroup: 'silo-original' },
  };
}


async function buildStreamCardsV2(item, cfg, addonBaseUrl, seriesTitle = '', seriesId = null) {
  const versions = Array.isArray(item.versions) ? item.versions : [];

  let season = null;
  let episode = null;

  if (seriesId) {
    // Parse the Stremio ID consistently for IMDb, TMDB, and TVDB formats.
    // For example, tmdb:312415:19:6 means season 19, episode 6;
    // the provider ID itself must not be mistaken for the season number.
    const parsedSeriesId = parseStremioId(seriesId);
    if (parsedSeriesId && parsedSeriesId.season !== null && parsedSeriesId.episode !== null) {
      season = parsedSeriesId.season;
      episode = parsedSeriesId.episode;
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
  if (cfg?.type === 'jellyfin') {
    const streams = await computeJellyfinStreams(cfg, type, id, addonBaseUrl);
    console.log(`[STREAM] ${cfg.addonName || 'Jellyfin'} | ${type} ${id} | ${streams.length} stream(s)`);
    return streams;
  }
  const parsed = parseStremioId(id);
  console.log('[SiloBridge DIAGNOSTIC] Incoming stream request:', {
    rawId: id,
    type,
    parsedProvider: parsed?.provider || null,
    parsedId: parsed?.id || null,
    season: parsed?.season ?? null,
    episode: parsed?.episode ?? null,
    parsedSuccessfully: Boolean(parsed),
  });
  if (!parsed) return [];

  const itemType = type === 'movie' ? 'movie' : 'series';
  const { matches: foundItems, candidates, method } =
    await searchSiloV2(cfg, itemType, parsed);
  console.log('[SiloBridge DIAGNOSTIC] Series/movie search completed:', {
    type,
    itemType,
    rawId: id,
    season: parsed.season ?? null,
    episode: parsed.episode ?? null,
    foundItemCount: foundItems.length,
    foundItems: foundItems.slice(0, 10).map((item) => ({
      title: item.title || null,
      content_id: item.content_id || null,
    })),
    method,
  });

  let matches = [];
  let displaySeriesTitle = foundItems[0]?.title || '';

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

    // QI and QI XL have overlapping episode metadata but separate Silo catalog
    // entries. Only activate this narrowly-scoped fallback for the QI IMDb ID,
    // and only after the primary QI series yielded no playable episode.
    const isQiRequest = parsed.provider === 'imdb' && parsed.id === 'tt0380136';
    if (isQiRequest && matches.length === 0) {
      console.log('[SiloBridge DIAGNOSTIC] Primary QI episode lookup was empty; trying QI XL fallback.');
      try {
        const { series: qiXlSeries } = await findQiXlSeriesV2(cfg);
        if (qiXlSeries?.content_id) {
          const qiXlCandidates = [
            { provider: 'tmdb', id: '312415' },
            { provider: 'tvdb', id: '369316' },
          ];
          const fallbackResult = await getEpisodesV2(
            cfg,
            qiXlSeries.content_id,
            parsed.season,
            parsed.episode,
            // Do not use QI XL's TMDB episode IDs here: the cross-series fallback
            // must prove the match by exact title/date or generic episode number/date.
            { ...epMeta, seriesCandidates: [] },
            { allowGenericEpisodeTitle: true }
          );
          if (fallbackResult.episodes.length) {
            matches.push(...fallbackResult.episodes);
            displaySeriesTitle = 'QI';
            console.log('[SiloBridge DIAGNOSTIC] QI XL fallback returned episode(s):',
              fallbackResult.episodes.length);
          }
        }
      } catch (err) {
        console.error('[SiloBridge DIAGNOSTIC] QI XL fallback failed:',
          err.response?.status || '', err.response?.data || err.message);
      }
    }
  }

  const streams = [];
  for (const item of matches) {
    streams.push(
      ...await buildStreamCardsV2(
        item,
        cfg,
        addonBaseUrl,
        displaySeriesTitle,
        type === 'series' ? id : null
      )
    );
  }

  console.log(`[STREAM] ${cfg.addonName || 'Silo'} | ${type} ${id} | ${matches.length} matched item(s), ${streams.length} stream(s)`);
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
  // Silo's direct-download link expiry limits when a NEW request may start;
  // a transfer already accepted by Silo may continue beyond that time.
  // Renew before subsequent Range requests need the link.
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
    // Refresh an expiring Silo download link before handing playback to the
    // player. The player then downloads the media directly from the source
    // server; this service does not fetch or relay video bytes.
    await refreshDirectDownloadTarget(target);
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(307, target.url);
  } catch (err) {
    console.error('[SiloBridge] Direct playback redirect error:', err.message);
    if (!res.headersSent) {
      return res.status(502).send('Unable to prepare the direct media link. Request the stream again.');
    }
  }
});

app.get(['/configure', '/:config/configure'], (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(CONFIGURE_HTML);
});

app.listen(PORT, () => {
  console.log(`Silo /api/v2 Stremio Bridge running on port ${PORT}`);
});

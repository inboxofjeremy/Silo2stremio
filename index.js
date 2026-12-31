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

function normalizeEpisodeTitle(str) {
  // Episode titles often differ only in list punctuation:
  // TMDB: "A, B, C, D" / server: "A, B, C and D".
  // Ignore the standalone conjunction for episode comparisons only.
  return normalizeTitle(str)
    .replace(/\band\b/g, ' ')
    .replace(/\s+/g, ' ')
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
  const resolvedMeta = await resolveSiloSearchTitle(cfg, parsed, candidates, type === 'movie' ? 'movie' : 'series');
  if (!resolvedMeta?.title) return [];
  const meta = { name: resolvedMeta.title };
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
  } else if (Number.isSafeInteger(parsed.season) && Number.isSafeInteger(parsed.episode)) {
    const requestedEpisodeIds = await resolveRequestedEpisodeExternalIds(
      cfg, candidates, parsed.season, parsed.episode
    );
    const requestedEpisodeMeta = await resolveEpisodeMetadata(
      cfg, candidates, parsed.season, parsed.episode
    );
    const requestedEpisodeTitle = normalizeEpisodeTitle(requestedEpisodeMeta?.epTitle);
    const requestedEpisodeDate = normalizeEpisodeDate(requestedEpisodeMeta?.epReleased);

    for (const show of shows) {
      // Query episodes for this exact ID-matched series, not the Jellyfin
      // library. Omitting Season lets us reconcile TMDB specials/regular
      // seasons against Jellyfin's alternate season numbering.
      // The endpoint is scoped to a series, but never trust that alone:
      // some Jellyfin libraries can return malformed/cross-linked records.
      if (String(show.Type || '') !== 'Series' || !show.Id) {
        console.warn('[Jellyfin] Rejecting invalid series search result:', {
          id: show.Id || null, type: show.Type || null, name: show.Name || null,
        });
        continue;
      }
      const episodes = [];
      const pageSize = 500;
      const maxEpisodes = 5000;
      for (let startIndex = 0; startIndex < maxEpisodes; startIndex += pageSize) {
        const episodeData = await jellyfinGet(
          cfg,
          '/Shows/' + encodeURIComponent(show.Id) + '/Episodes',
          {
            userId: cfg.userId,
            fields: 'ProviderIds,MediaSources,MediaStreams',
            startIndex,
            limit: pageSize,
          }
        );
        const page = Array.isArray(episodeData?.Items) ? episodeData.Items : [];
        episodes.push(...page);
        const total = Number(episodeData?.TotalRecordCount || 0);
        if (!page.length || page.length < pageSize ||
            (total > 0 && episodes.length >= total)) break;
      }

      // Keep only real Episode items belonging to this exact matched series.
      // This prevents a wrongly indexed Movie (or an episode from another
      // series) from ever being advertised with an episode title/number.
      const verifiedEpisodes = episodes.filter((ep) =>
        String(ep?.Type || '') === 'Episode' &&
        String(ep?.SeriesId || '') === String(show.Id) &&
        Boolean(ep?.Id)
      );
      if (verifiedEpisodes.length !== episodes.length) {
        console.warn('[Jellyfin] Rejected non-episode or cross-series records:', {
          seriesId: show.Id,
          returned: episodes.length,
          verified: verifiedEpisodes.length,
        });
      }

      const idCandidates = requestedEpisodeIds
        ? [
            requestedEpisodeIds.imdb ? { provider: 'imdb', id: requestedEpisodeIds.imdb } : null,
            requestedEpisodeIds.tmdb ? { provider: 'tmdb', id: requestedEpisodeIds.tmdb } : null,
            requestedEpisodeIds.tvdb ? { provider: 'tvdb', id: requestedEpisodeIds.tvdb } : null,
          ].filter(Boolean)
        : [];
      let episodeMatches = [];

      if (idCandidates.length) {
        const idMatches = verifiedEpisodes.filter((ep) => jellyfinProviderMatch(ep, idCandidates));
        const consistent = idMatches.filter((ep) => {
          const libraryTitle = normalizeEpisodeTitle(ep.Name);
          return !requestedEpisodeTitle || !libraryTitle || libraryTitle === requestedEpisodeTitle;
        });
        if (consistent.length === 1) {
          episodeMatches = consistent;
        } else if (consistent.length > 1) {
          const dateMatches = requestedEpisodeDate
            ? consistent.filter((ep) => normalizeEpisodeDate(ep.PremiereDate) === requestedEpisodeDate)
            : [];
          if (dateMatches.length === 1) episodeMatches = dateMatches;
        }
        if (idMatches.length && !consistent.length) {
          console.warn('[Jellyfin] Rejecting episode provider-ID collision with conflicting title:', {
            requestedTitle: requestedEpisodeMeta?.epTitle || null,
            candidates: idMatches.map((ep) => ({
              title: ep.Name, season: ep.ParentIndexNumber, episode: ep.IndexNumber,
            })),
          });
        }
      }

      // Exact episode title is a safe cross-season fallback. Dates may differ
      // by a day between providers; use exact date only to disambiguate repeated
      // titles, never as a title-free match.
      if (!episodeMatches.length && requestedEpisodeTitle) {
        const titleMatches = verifiedEpisodes.filter((ep) =>
          normalizeEpisodeTitle(ep.Name) === requestedEpisodeTitle
        );
        if (titleMatches.length === 1) {
          episodeMatches = titleMatches;
        } else if (titleMatches.length > 1 && requestedEpisodeDate) {
          const dateMatches = titleMatches.filter((ep) =>
            normalizeEpisodeDate(ep.PremiereDate) === requestedEpisodeDate
          );
          if (dateMatches.length === 1) episodeMatches = dateMatches;
        }
      }

      // Only use ordinal matching when TMDB supplied no episode identity at all.
      if (!episodeMatches.length && !requestedEpisodeIds &&
          !requestedEpisodeTitle && !requestedEpisodeDate) {
        const ordinalMatches = verifiedEpisodes.filter((ep) =>
          Number(ep.ParentIndexNumber) === Number(parsed.season) &&
          Number(ep.IndexNumber) === Number(parsed.episode)
        );
        if (ordinalMatches.length === 1) episodeMatches = ordinalMatches;
      }

      console.log('[Jellyfin] Episode reconciliation:', {
        show: show.Name || show.Id,
        requested: 'S' + parsed.season + 'E' + parsed.episode,
        requestedTitle: requestedEpisodeMeta?.epTitle || null,
        requestedDate: requestedEpisodeDate,
        episodeCount: episodes.length,
        matched: episodeMatches.map((ep) => ({
          title: ep.Name,
          season: ep.ParentIndexNumber,
          episode: ep.IndexNumber,
          premiereDate: ep.PremiereDate || null,
          providerIds: ep.ProviderIds || {},
        })),
      });
      // Final identity check immediately before PlaybackInfo lookup.
      const safeMatches = episodeMatches.filter((ep) =>
        String(ep?.Type || '') === 'Episode' &&
        String(ep?.SeriesId || '') === String(show.Id) &&
        Boolean(ep?.Id)
      );
      playable.push(...safeMatches);
    }
  }
  const streams = [];

  for (let item of playable) {
    // Defense in depth: an episode stream must never be built from a Movie,
    // a missing parent link, or an episode outside the exact matched series.
    if (type === 'series' &&
        (String(item?.Type || '') !== 'Episode' ||
         !item?.SeriesId ||
         !shows.some((show) => String(show.Id) === String(item.SeriesId)))) {
      console.warn('[Jellyfin] Refusing unsafe episode playback item:', {
        id: item?.Id || null, type: item?.Type || null,
        seriesId: item?.SeriesId || null, name: item?.Name || null,
      });
      continue;
    }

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

    // PlaybackInfo was requested for this exact Jellyfin item ID, so its
    // returned MediaSources are associated with that item. Do not require
    // Path equality: Jellyfin may omit or normalize Path differently between
    // the item and PlaybackInfo response for otherwise playable episodes.
    // Still reject explicit item-ID conflicts, virtual entries, and sources
    // without a real video stream.
    const validMediaSources = mediaSources.filter((source) => {
      const sourceItemId = source?.ItemId ?? source?.itemId ?? null;
      if (sourceItemId != null && String(sourceItemId) !== String(item.Id)) return false;

      const normalizePath = (value) => String(value || '').trim().replaceAll(String.fromCharCode(92), '/').toLowerCase();
      const itemPath = normalizePath(item?.Path);
      const sourcePath = normalizePath(source?.Path);
      // Require positive ownership evidence for the selected source. An
      // explicit ItemId is strongest; otherwise both paths must be present
      // and identical. If both paths exist but conflict, always reject.
      if (itemPath && sourcePath && itemPath !== sourcePath) return false;
      const sourceBelongsToItem =
        (sourceItemId != null && String(sourceItemId) === String(item.Id)) ||
        Boolean(itemPath && sourcePath && itemPath === sourcePath);
      if (!sourceBelongsToItem) return false;

      const hasSourceId = typeof source?.Id === 'string' && source.Id.trim().length > 0;
      const sourceName = String(source?.Name || '').trim().toLowerCase();
      const isNoStreamsPlaceholder =
        sourceName.includes('no streams found') ||
        sourceName.includes('no playable streams');
      const hasVideoStream = Array.isArray(source?.MediaStreams) &&
        source.MediaStreams.some((mediaStream) =>
          String(mediaStream?.Type || '').toLowerCase() === 'video'
        );
      const isRealLibraryFile = item?.IsVirtualItem !== true &&
        String(item?.LocationType || '').toLowerCase() !== 'virtual';
      return hasSourceId && hasVideoStream && isRealLibraryFile && !isNoStreamsPlaceholder;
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
        type === 'series'
          ? (item.ParentIndexNumber != null && Number.isInteger(Number(item.ParentIndexNumber))
              ? Number(item.ParentIndexNumber) : parsed.season)
          : null,
        type === 'series'
          ? (item.IndexNumber != null && Number.isInteger(Number(item.IndexNumber))
              ? Number(item.IndexNumber) : parsed.episode)
          : null
      ));
    }
  }

  console.log(`[Jellyfin] ${type} ${id} -> ${streams.length} stream(s)`);
  return streams;
}

function parseStremioId(rawId) {
  const parts = String(rawId).split(':');
  const parseIndex = (value) => {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'null' || normalized === 'undefined') return null;
    const number = Number(normalized);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  };

  if (parts[0].startsWith('tt')) {
    return {
      provider: 'imdb',
      id: parts[0],
      season: parseIndex(parts[1]),
      episode: parseIndex(parts[2]),
    };
  }
  const provider = ['tmdb', 'tvdb'].includes(parts[0].toLowerCase()) ? parts[0].toLowerCase() : null;
  if (provider && parts[1]) {
    return {
      provider,
      id: parts[1],
      season: parseIndex(parts[2]),
      episode: parseIndex(parts[3]),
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



async function resolveEpisodeMetadata(cfg, candidates, targetSeason, targetEpisode) {
  const tmdbCand = (candidates || []).find((c) => c.provider === 'tmdb');
  const tmdbKey = (cfg?.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
  const cacheKey = `${tmdbCand?.id || ''}|${targetSeason}|${targetEpisode}`;
  if (epMetaCache.has(cacheKey)) return epMetaCache.get(cacheKey);
  let result = { epTitle: null, epReleased: null };
  if (!tmdbCand?.id || !tmdbKey) {
    console.warn('[SiloBridge DIAGNOSTIC] TMDB episode metadata unavailable:', {
      hasTmdbSeriesId: Boolean(tmdbCand?.id), hasApiKey: Boolean(tmdbKey),
      season: targetSeason, episode: targetEpisode,
    });
    epMetaCache.set(cacheKey, result);
    return result;
  }
  try {
    const url = `https://api.themoviedb.org/3/tv/${encodeURIComponent(tmdbCand.id)}/season/${encodeURIComponent(String(targetSeason))}/episode/${encodeURIComponent(String(targetEpisode))}`;
    const response = await axios.get(url, { params: { api_key: tmdbKey }, timeout: 7000 });
    const episode = response.data || {};
    result = { epTitle: episode.name || null, epReleased: normalizeEpisodeDate(episode.air_date) };
    console.log('[SiloBridge DIAGNOSTIC] Episode metadata resolved through TMDB:', {
      tmdbSeriesId: tmdbCand.id, season: targetSeason, episode: targetEpisode,
      title: result.epTitle, airDate: result.epReleased, episodeId: episode.id || null,
    });
  } catch (err) {
    console.warn('[SiloBridge DIAGNOSTIC] TMDB episode metadata lookup failed:', {
      tmdbSeriesId: tmdbCand.id, season: targetSeason, episode: targetEpisode,
      status: err.response?.status, error: err.response?.data || err.message,
    });
  }
  epMetaCache.set(cacheKey, result);
  return result;
}

async function resolveEquivalentIds(parsed, itemType = 'series', cfg = {}) {
  const incoming = { provider: parsed.provider, id: String(parsed.id) };
  const cacheKey = `${itemType}:${parsed.provider}:${parsed.id}`;
  if (idMapCache.has(cacheKey)) return idMapCache.get(cacheKey);

  const found = new Map([[`${incoming.provider}:${incoming.id}`, incoming]]);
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
        const tmdbId = String(results[0].id);
        found.set(`tmdb:${tmdbId}`, {
          provider: 'tmdb',
          id: tmdbId,
        });

        // Silo catalogs frequently index series by TVDB ID. Recover the
        // equivalent TVDB ID from this exact TMDB result so IMDb requests
        // can match those library records without title-only matching.
        try {
          const externalRes = await axios.get(
            `https://api.themoviedb.org/3/tv/${encodeURIComponent(tmdbId)}/external_ids`,
            { params: { api_key: tmdbKey }, timeout: 6000 }
          );
          const tvdbId = externalRes.data?.tvdb_id;
          if (tvdbId) {
            found.set(`tvdb:${tvdbId}`, {
              provider: 'tvdb',
              id: String(tvdbId),
            });
          }
        } catch (externalErr) {
          console.warn('[SiloBridge DIAGNOSTIC] TMDB-to-TVDB ID lookup failed:', {
            tmdb: tmdbId,
            status: externalErr.response?.status,
            error: externalErr.response?.data || externalErr.message,
          });
        }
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

  // A TVDB request also needs its TMDB series/movie ID so episode metadata
  // can be resolved from the same provider used by the strict title/date matcher.
  if (parsed.provider === 'tvdb' && tmdbKey) {
    try {
      const res = await axios.get(
        `https://api.themoviedb.org/3/find/${encodeURIComponent(parsed.id)}`,
        {
          params: { api_key: tmdbKey, external_source: 'tvdb_id' },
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
        console.warn('[SiloBridge DIAGNOSTIC] TVDB to TMDB lookup was ambiguous:', {
          tvdb: parsed.id,
          matches: results.map((item) => item.id),
        });
      }
    } catch (err) {
      console.warn('[SiloBridge DIAGNOSTIC] TVDB to TMDB lookup failed:', {
        tvdb: parsed.id,
        status: err.response?.status,
        error: err.response?.data || err.message,
      });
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
  const tmdbCand = candidates.find((c) => c.provider === 'tmdb');
  const tmdbKey = (cfg?.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
  if (tmdbCand?.id && tmdbKey) {
    try {
      const endpoint = itemType === 'movie' ? 'movie' : 'tv';
      const response = await axios.get(`https://api.themoviedb.org/3/${endpoint}/${encodeURIComponent(tmdbCand.id)}`, {
        params: { api_key: tmdbKey }, timeout: 7000,
      });
      const title = itemType === 'movie' ? response.data?.title : response.data?.name;
      const date = itemType === 'movie' ? response.data?.release_date : response.data?.first_air_date;
      if (title) return { title, year: date ? Number(String(date).slice(0, 4)) : null, source: 'TMDB' };
    } catch (err) {
      console.warn('[SiloBridge DIAGNOSTIC] TMDB title lookup failed:', {
        tmdb: tmdbCand.id, status: err.response?.status, error: err.response?.data || err.message,
      });
    }
  }
  if (catalogMeta?.title) return { title: catalogMeta.title, year: catalogMeta.year || null, source: 'Kids TV catalog' };

  // TVMaze is used only when the incoming series ID has no TMDB equivalent.
  // Episode matching continues to use TMDB metadata and exact IDs/title + air date.
  if (itemType === 'series' && !tmdbCand?.id) {
    const tvdbCand = candidates.find((c) => c.provider === 'tvdb');
    if (tvdbCand?.id) {
      try {
        const response = await axios.get('https://api.tvmaze.com/lookup/shows', {
          params: { thetvdb: tvdbCand.id }, timeout: 7000,
        });
        if (response.data?.name) return {
          title: response.data.name,
          year: response.data?.premiered ? Number(String(response.data.premiered).slice(0, 4)) : null,
          source: 'TVMaze title fallback',
        };
      } catch (err) {
        console.warn('[SiloBridge DIAGNOSTIC] TVDB title fallback failed:', {
          status: err.response?.status, error: err.response?.data || err.message,
        });
      }
    }
  }
  console.warn('[SiloBridge DIAGNOSTIC] No TMDB title metadata available:', {
    requestedId: `${parsed.provider}:${parsed.id}`, candidates, hasTmdbApiKey: Boolean(tmdbKey),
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
      // The same successful episode response is the most reliable source
      // for the requested episode's title/date. Carry these into matching so
      // a separate metadata request cannot silently leave ID-only matching.
      episodeTitle: episode.name || null,
      episodeDate: normalizeEpisodeDate(episode.air_date),
    };
    const usable = Boolean(ids.tmdb || ids.imdb || ids.tvdb);

    console.log('[SiloBridge DEBUG] Requested episode external IDs and metadata:', ids);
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
  // Silo catalog responses can expose provider IDs either at the top level
  // or inside metadata/provider-id containers. Read both representations.
  const metadata = ep.metadata || {};
  const providerIds = ep.provider_ids || ep.providerIds || ep.external_ids ||
    ep.externalIds || metadata.provider_ids || metadata.providerIds ||
    metadata.external_ids || metadata.externalIds || {};
  const imdb = ep.imdb_id ?? ep.imdb ?? metadata.imdb_id ?? metadata.imdb ??
    providerIds.imdb_id ?? providerIds.imdb ?? providerIds.Imdb;
  const tmdb = ep.tmdb_id ?? ep.tmdb ?? metadata.tmdb_id ?? metadata.tmdb ??
    providerIds.tmdb_id ?? providerIds.tmdb ?? providerIds.Tmdb;
  const tvdb = ep.tvdb_id ?? ep.tvdb ?? metadata.tvdb_id ?? metadata.tvdb ??
    providerIds.tvdb_id ?? providerIds.tvdb ?? providerIds.Tvdb;
  return Boolean(
    (ids.imdb && imdb && String(imdb).replace(/^tt/i, '') === String(ids.imdb).replace(/^tt/i, '')) ||
    (ids.tmdb && tmdb && String(tmdb) === String(ids.tmdb)) ||
    (ids.tvdb && tvdb && String(tvdb) === String(ids.tvdb))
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

async function getEpisodesV2(cfg, seriesContentId, targetSeason, targetEpisode, meta = null) {
  let activeSession = null;
  const requestedIds = await resolveRequestedEpisodeExternalIds(
    cfg,
    meta?.seriesCandidates || [],
    targetSeason,
    targetEpisode
  );
  const requestedTitle = normalizeEpisodeTitle(meta?.epTitle || requestedIds?.episodeTitle);
  const requestedDate = normalizeEpisodeDate(meta?.epReleased || requestedIds?.episodeDate);

  // Episode numbering is not consistent between providers and libraries.
  // Discover seasons for THIS matched series only, then inspect those season
  // episode lists. This is not a library-wide search and never searches other
  // series. The cap protects the bridge from malformed/unbounded season data.
  const seasonNumbers = [];
  const addSeason = (value) => {
    const n = Number(value);
    // Some libraries use the release year itself as a season number
    // (for example, season "2026"). Do not discard those valid seasons
    // with the conventional 0-100 season-number limit.
    if (Number.isSafeInteger(n) && n >= 0 && n <= 9999 && !seasonNumbers.includes(n)) {
      seasonNumbers.push(n);
    }
  };
  addSeason(targetSeason);
  addSeason(0);
  if (requestedDate) addSeason(Number(requestedDate.slice(0, 4)));

  // Silo versions may wrap the season array in different response
  // envelopes. Unwrap known collection fields without assuming a particular
  // season numbering scheme or a particular season name.
  const unwrapCollection = (payload, keys, depth = 0) => {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object' || depth > 3) return [];
    for (const key of keys) {
      if (Array.isArray(payload[key])) return payload[key];
    }
    for (const key of ['data', 'result', 'response']) {
      if (payload[key] && typeof payload[key] === 'object') {
        const nested = unwrapCollection(payload[key], keys, depth + 1);
        if (nested.length) return nested;
      }
    }
    return [];
  };

  try {
    const seasonsPath = SILO_V2_ROUTES.seriesSeasonsPath
      .replace('{seriesId}', encodeURIComponent(seriesContentId));
    const seasonsResult = await siloV2Get(cfg, seasonsPath);
    activeSession = seasonsResult.session || activeSession;
    const seasonItems = unwrapCollection(seasonsResult.data,
      ['items', 'seasons', 'results', 'rows', 'records']);
    const parseSeasonNumber = (value) => {
      if (value === undefined || value === null || value === '') return null;
      if (Number.isInteger(Number(value))) return Number(value);
      const text = String(value).trim();
      if (/^(?:specials?|season\s*0)$/i.test(text)) return 0;
      const match = text.match(/^(?:(?:season|series)\s*)?(\d+)$/i) ||
        text.match(/(?:season|series)\s*(\d+)/i);
      return match ? Number(match[1]) : null;
    };
    for (const season of seasonItems) {
      // Silo's season object can encode its number as a numeric field OR a
      // label in the "season" property itself (for example "Season 0").
      // Parse each candidate independently so a non-numeric earlier field
      // cannot hide a valid later field.
      const seasonValues = [
        season?.season_number, season?.seasonNumber, season?.number,
        season?.season, season?.index, season?.season_index,
        season?.seasonIndex, season?.name, season?.title, season?.label,
      ];
      const seasonNumber = seasonValues.map(parseSeasonNumber)
        .find((value) => value !== null);
      addSeason(seasonNumber);
    }
  } catch (err) {
    console.warn('[SiloBridge] Could not enumerate seasons for matched series; using targeted known seasons:', {
      seriesContentId,
      status: err.response?.status || null,
      error: err.response?.data || err.message,
    });
  }

  // Silo season lists are scoped to one already-ID-matched series. Keep a
  // hard cap even if the server returns unexpected season metadata.
  const seasonsToCheck = seasonNumbers.slice(0, 30);
  const records = [];
  for (const seasonNumber of seasonsToCheck) {
    const episodesPath = SILO_V2_ROUTES.seriesEpisodesPath
      .replace('{seriesId}', encodeURIComponent(seriesContentId))
      .replace('{seasonNumber}', encodeURIComponent(String(seasonNumber)));
    try {
      const result = await siloV2Get(cfg, episodesPath);
      activeSession = result.session || activeSession;
      const candidates = unwrapCollection(result.data,
        ['items', 'episodes', 'results', 'rows', 'records']);
      console.log('[SiloBridge DIAGNOSTIC] Fetched targeted season for matched series:', {
        seriesContentId, requestedSeason: targetSeason, checkingSeason: seasonNumber,
        episodeCount: candidates.length,
      });
      for (const ep of candidates) records.push({ ep, siloSeason: seasonNumber });
    } catch (err) {
      // The requested season is not privileged: a missing season is normal
      // when metadata and the library use different numbering conventions.
      console.warn('[SiloBridge] Season episode lookup unavailable:', {
        seriesContentId, seasonNumber,
        status: err.response?.status || null,
        error: err.response?.data || err.message,
      });
    }
  }

  const describe = (entry) => ({
    title: getSiloEpisodeTitle(entry.ep),
    content_id: entry.ep.content_id || entry.ep.id || null,
    season: entry.siloSeason,
    episode: getSiloEpisodeNumber(entry.ep),
    tmdb: entry.ep.tmdb_id ?? entry.ep.tmdb ?? null,
    tvdb: entry.ep.tvdb_id ?? entry.ep.tvdb ?? null,
    imdb: entry.ep.imdb_id ?? entry.ep.imdb ?? null,
    date: getSiloEpisodeDate(entry.ep),
  });
  console.log('[EPISODE-CHECK] ' + (cfg.addonName || 'Silo') +
    ' | requested S' + targetSeason + 'E' + targetEpisode +
    ' | seasons checked: ' + seasonsToCheck.join(',') +
    ' | metadata: ' + JSON.stringify({ title: meta?.epTitle || null, date: requestedDate }) +
    ' | records: ' + records.length + ' | candidates: ' +
    JSON.stringify(records.map(describe)));

  let matchedEntries = [];

  // 1. External episode IDs are authoritative. Do not veto an exact
  // provider-ID match because episode titles differ between metadata sources
  // (specials and renamed episodes commonly have different labels).
  if (requestedIds) {
    const idMatches = records.filter(({ ep }) => episodeMatchesExternalIds(ep, requestedIds));
    if (idMatches.length === 1) {
      matchedEntries = idMatches;
      console.log('[SiloBridge DEBUG] Episode match method: exact external episode ID', {
        siloSeason: idMatches[0].siloSeason,
        title: getSiloEpisodeTitle(idMatches[0].ep),
      });
    } else if (idMatches.length > 1) {
      const dateMatches = requestedDate
        ? idMatches.filter(({ ep }) => getSiloEpisodeDate(ep) === requestedDate)
        : [];
      if (dateMatches.length === 1) {
        matchedEntries = dateMatches;
      } else {
        console.warn('[SiloBridge DEBUG] External episode ID match was ambiguous; refusing to choose:', {
          count: idMatches.length, requestedTitle: meta?.epTitle || null,
          requestedDate, candidates: idMatches.map(describe),
        });
      }
    }
  }

  // 2. Exact normalized episode title is a valid cross-numbering match even
  // when providers disagree on the air date. If repeated titles exist, use an
  // exact date to disambiguate; otherwise refuse the ambiguous result.
  if (!matchedEntries.length && requestedTitle) {
    const titleMatches = records.filter(({ ep }) =>
      normalizeEpisodeTitle(getSiloEpisodeTitle(ep)) === requestedTitle
    );
    if (titleMatches.length === 1) {
      matchedEntries = titleMatches;
      console.log('[SiloBridge DEBUG] Episode match method: exact normalized title', {
        siloSeason: titleMatches[0].siloSeason,
        requestedDate, libraryDate: getSiloEpisodeDate(titleMatches[0].ep),
      });
    } else if (titleMatches.length > 1) {
      const dateMatches = requestedDate
        ? titleMatches.filter(({ ep }) => getSiloEpisodeDate(ep) === requestedDate)
        : [];
      if (dateMatches.length === 1) {
        matchedEntries = dateMatches;
        console.log('[SiloBridge DEBUG] Repeated episode title disambiguated by exact air date:', {
          siloSeason: dateMatches[0].siloSeason,
        });
      } else {
        console.warn('[SiloBridge DEBUG] Exact episode title was ambiguous; refusing to choose:', {
          requestedTitle: meta?.epTitle || null,
          requestedDate, candidates: titleMatches.map(describe),
        });
      }
    }
  }

  // 3. Keep a conservative ordinal fallback only when metadata and external
  // IDs are unavailable altogether. Never let a season/episode number
  // override a known title or ID from a different numbering system.
  if (!matchedEntries.length && !requestedTitle && !requestedDate && !requestedIds) {
    const ordinalMatches = records.filter(({ ep, siloSeason }) =>
      siloSeason === Number(targetSeason) &&
      getSiloEpisodeNumber(ep) === Number(targetEpisode)
    );
    if (ordinalMatches.length === 1) matchedEntries = ordinalMatches;
    else if (ordinalMatches.length > 1) {
      console.warn('[SiloBridge DEBUG] Metadata-free ordinal episode match was ambiguous:', {
        requestedSeason: targetSeason, requestedEpisode: targetEpisode,
        candidates: ordinalMatches.map(describe),
      });
    }
  }

  const hydrated = [];
  for (const entry of matchedEntries) {
    const ep = entry.ep;
    try {
      const contentId = ep.content_id || ep.id;
      if (!contentId) continue;
      const watchPath = '/api/v2/watch/' + encodeURIComponent(contentId);
      const watchResult = await siloV2Get(cfg, watchPath);
      activeSession = watchResult.session || activeSession;
      const watchData = watchResult.data || {};
      // Preserve the server's season location separately from provider
      // numbering. This is the season to display and the season endpoint used
      // to locate the playable content, even when TMDB numbers it differently.
      hydrated.push({ ...ep, ...watchData, _bridgeSeason: entry.siloSeason });
      console.log('[SiloBridge DEBUG] Episode watch data:', getSiloEpisodeTitle(ep),
        'Silo season:', entry.siloSeason,
        'versions:', Array.isArray(watchData.versions) ? watchData.versions.length : 0);
    } catch (err) {
      console.error('[SiloBridge] Episode watch lookup failed:',
        getSiloEpisodeTitle(ep), err.response?.status || '',
        err.response?.data || err.message);
    }
  }

  console.log('[EPISODES] ' + (cfg.addonName || 'Silo') +
    ' | requested S' + targetSeason + 'E' + targetEpisode +
    ' | checked Silo season(s): ' + seasonsToCheck.join(',') +
    ' | matched: ' + matchedEntries.length +
    ' | playable records: ' + hydrated.length +
    ' | match: ' + (matchedEntries.length ? 'metadata-validated' : 'none') +
    ' | requested IDs: ' + (requestedIds ? JSON.stringify(requestedIds) : 'none'));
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
    behaviorHints: { notWebReady: false, bingeGroup: 'silo-' + String(cfg?.addonName || 'default').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-original' },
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
      // Prefer the matched server record's numbering. The incoming Stremio ID
      // may carry TMDB/TVDB numbering that differs from the server.
      const sourceSeason = Number(item?._bridgeSeason ??
        item?.season_number ?? item?.seasonNumber ?? item?.season);
      const sourceEpisode = getSiloEpisodeNumber(item);
      season = Number.isInteger(sourceSeason) && sourceSeason >= 0
        ? sourceSeason : parsedSeriesId.season;
      episode = Number.isInteger(sourceEpisode) && sourceEpisode > 0
        ? sourceEpisode : parsedSeriesId.episode;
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
    Number.isSafeInteger(parsed.season) &&
    Number.isSafeInteger(parsed.episode)
  ) {
    const epMeta = await resolveEpisodeMetadata(
      cfg,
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
  console.log('[STREAM REQUEST] ' + (cfg?.addonName || 'Unknown') + ' | ' + type + ' ' + id + ' | config: ' + config.slice(0, 8));
  if (!cfg?.serverUrl || !cfg?.username || (cfg.type === 'jellyfin' && (!cfg.accessToken || !cfg.userId))) {
    return res.json({ streams: [] });
  }

  const cacheKey = `${config}::${type}::${id}`;
  const now = Date.now();
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    console.log('[STREAM CACHE HIT] ' + (cfg.addonName || 'Silo') + ' | ' + type + ' ' + id + ' | streams: ' + cached.streams.length);
    return res.json({ streams: cached.streams });
  }

  if (inflightLookups.has(cacheKey)) {
    console.log('[STREAM IN-FLIGHT] ' + (cfg.addonName || 'Silo') + ' | ' + type + ' ' + id);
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
      console.log('[STREAM RESPONSE] ' + (cfg.addonName || 'Silo') + ' | ' + type + ' ' + id + ' | HTTP payload streams: ' + streams.length + ' | cards: ' + JSON.stringify(streams.map((stream) => ({
        name: stream?.name ?? null,
        title: stream?.title ?? null,
        hasUrl: Boolean(stream?.url),
        urlHost: (() => { try { return new URL(stream.url).host; } catch { return null; } })(),
        behaviorHints: stream?.behaviorHints || null,
      }))));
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

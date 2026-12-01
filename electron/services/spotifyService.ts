/**
 * Desktop-Assistant: Safe Allowlisted Spotify Media Service
 * Resolves requested tracks to exact Spotify track IDs/URIs via Spotify Web API (PKCE OAuth),
 * handles artist/track disambiguation and ambiguity detection, initiates real playback,
 * and preserves pause/resume/next/previous/Liked Songs controls without arbitrary shell execution.
 */

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type { ActionResult } from './actionExecutor';
import { spotifyAuthService } from './spotifyAuthService';

export type SpotifyMediaAction =
  | 'play_track'
  | 'play_query'
  | 'play_liked'
  | 'pause'
  | 'resume'
  | 'next'
  | 'previous'
  | 'authenticate';

export interface SpotifyMediaRequest {
  action: SpotifyMediaAction;
  track?: string;
  artist?: string;
  query?: string;
}

export interface SpotifyMediaCommandResult {
  running: boolean;
  hasWindow: boolean;
  success: boolean;
  title?: string;
  error?: string;
}

export interface SpotifyTrackCandidate {
  id: string;
  uri: string;
  name: string;
  artists: string[];
  album?: string;
  popularity?: number;
}

export type TrackResolutionResult =
  | { status: 'resolved'; track: SpotifyTrackCandidate; score: number }
  | { status: 'ambiguous'; candidates: SpotifyTrackCandidate[] }
  | { status: 'not_found' }
  | { status: 'unauthenticated'; configured: boolean }
  | { status: 'error'; statusCode?: number; message: string };

export interface PlaybackStartResult {
  started: boolean;
  reason?: 'ok' | 'premium_required' | 'no_active_device' | 'unauthorized' | 'api_error';
  statusCode?: number;
  deviceId?: string;
  error?: string;
}

export interface SpotifyServiceDeps {
  isMockMode: () => boolean;
  isSpotifyInstalled: () => boolean;
  openSpotifyUri: (uri: string) => Promise<void>;
  runSpotifyMediaFlag: (
    flag: '--spotify-pause' | '--spotify-resume' | '--spotify-next' | '--spotify-prev'
  ) => Promise<SpotifyMediaCommandResult>;
  isAuthenticated?: () => Promise<boolean>;
  isAuthConfigured?: () => boolean;
  authenticate?: () => Promise<{ success: boolean; message: string; reason?: string }>;
  resolveTrack?: (track: string | undefined, artist: string | undefined, query: string) => Promise<TrackResolutionResult>;
  startPlaybackByUri?: (uris: string[]) => Promise<PlaybackStartResult>;
  getLikedTrackUris?: () => Promise<{ uris: string[]; statusCode?: number; error?: string }>;
}

/**
 * Resolve allowlisted candidate installation paths for Spotify Desktop on Windows.
 */
export function getSpotifyCandidatePaths(): string[] {
  const appData = process.env.APPDATA || '';
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';

  return [
    path.join(appData, 'Spotify', 'Spotify.exe'),
    path.join(localAppData, 'Microsoft', 'WindowsApps', 'Spotify.exe'),
    path.join(localAppData, 'Programs', 'Spotify', 'Spotify.exe'),
    path.join(programFiles, 'Spotify', 'Spotify.exe'),
  ].filter(Boolean);
}

/**
 * Find compiled window-tracker.exe for safe local media commands.
 */
function findWindowTrackerExe(): string {
  const candidates = [
    path.join(__dirname, 'bin', 'window-tracker.exe'),
    path.join(__dirname, '../bin', 'window-tracker.exe'),
    path.join(__dirname, '../electron/bin', 'window-tracker.exe'),
    path.join(process.cwd(), 'electron', 'bin', 'window-tracker.exe'),
    path.join(process.cwd(), 'dist-electron', 'bin', 'window-tracker.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

export function buildSpotifySearchUri(query: string): string {
  const sanitized = query.trim();
  return `spotify:search:${encodeURIComponent(sanitized)}`;
}

export function buildSpotifyLikedSongsUri(): string {
  return 'spotify:collection:tracks';
}

export function buildSpotifyTrackUri(trackId: string): string {
  return `spotify:track:${trackId.trim()}`;
}

export function isSafeSpotifyUri(uri: string): boolean {
  return /^spotify:(track|album|artist|playlist|search|collection):[^\r\n]+$/i.test(uri.trim());
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripEditionSuffix(title: string): string {
  return normalizeMatchText(
    title
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\s+-\s+(remaster|remastered|live|acoustic|radio edit|single version|mono|stereo).*$/i, '')
  );
}

/**
 * Score candidate Spotify tracks against requested track title & artist,
 * rejecting unrelated titles/artists and detecting genuine ambiguity.
 */
export function selectBestTrackCandidate(
  candidates: SpotifyTrackCandidate[],
  requestedTrack?: string,
  requestedArtist?: string,
  rawQuery?: string
): TrackResolutionResult {
  if (!candidates || candidates.length === 0) {
    return { status: 'not_found' };
  }

  const reqTrackNorm = normalizeMatchText(requestedTrack || rawQuery || '');
  const reqTrackBase = stripEditionSuffix(requestedTrack || rawQuery || '');
  const reqArtistNorm = normalizeMatchText(requestedArtist || '');
  const reqArtistWords = reqArtistNorm ? reqArtistNorm.split(' ').filter(Boolean) : [];

  const scored: Array<{ candidate: SpotifyTrackCandidate; score: number; primaryArtist: string; baseTitle: string }> = [];

  for (const item of candidates) {
    const itemTitleNorm = normalizeMatchText(item.name);
    const itemBaseTitle = stripEditionSuffix(item.name);
    const itemArtistsNorm = item.artists.map((a) => normalizeMatchText(a));
    const joinedArtists = itemArtistsNorm.join(' ');
    const primaryArtist = itemArtistsNorm[0] || '';

    let trackScore = 0;
    if (reqTrackNorm) {
      if (itemTitleNorm === reqTrackNorm) {
        trackScore = 50;
      } else if (itemBaseTitle && itemBaseTitle === reqTrackBase) {
        trackScore = 40;
      } else if (
        itemTitleNorm.startsWith(`${reqTrackNorm} `) ||
        itemBaseTitle.startsWith(`${reqTrackBase} `)
      ) {
        trackScore = 26;
      } else if (!reqArtistNorm && itemTitleNorm.includes(reqTrackNorm)) {
        trackScore = 20;
      }
    }

    let artistScore = 0;
    if (reqArtistNorm) {
      if (itemArtistsNorm.some((a) => a === reqArtistNorm)) {
        artistScore = 55;
      } else if (reqArtistWords.length > 0 && reqArtistWords.every((w) => joinedArtists.includes(w))) {
        artistScore = 40;
      } else if (itemArtistsNorm.some((a) => a.includes(reqArtistNorm) || reqArtistNorm.includes(a))) {
        artistScore = 25;
      } else {
        // User explicitly asked for an artist, and this candidate is by someone else -> skip
        continue;
      }
    } else {
      // Artist not specified (e.g. "Play Coldplay on Spotify" or "Play Yellow on Spotify")
      const queryMatchesArtist =
        reqTrackNorm && itemArtistsNorm.some((a) => a === reqTrackNorm || a.includes(reqTrackNorm));
      if (queryMatchesArtist && trackScore === 0) {
        artistScore = 45;
      }
    }

    const totalBase = trackScore + artistScore;
    const minRequired = reqArtistNorm ? 70 : 40;
    if (totalBase < minRequired) {
      continue;
    }

    const popBonus = Math.min(10, Math.round((item.popularity || 0) / 10));
    scored.push({
      candidate: item,
      score: totalBase + popBonus,
      primaryArtist,
      baseTitle: itemBaseTitle || itemTitleNorm,
    });
  }

  if (scored.length === 0) {
    return { status: 'not_found' };
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];

  // Check if a second genuinely distinct track/artist is plausibly tied with the top match
  if (scored.length > 1) {
    const second = scored[1];
    const isSameSong =
      top.baseTitle === second.baseTitle && top.primaryArtist === second.primaryArtist;

    if (!isSameSong && top.score - second.score <= 8 && second.score >= 50) {
      // Deduplicate distinct (title, primaryArtist) pairs
      const uniqueCandidates: SpotifyTrackCandidate[] = [];
      const seen = new Set<string>();
      for (const entry of scored) {
        if (top.score - entry.score > 12) break;
        const key = `${entry.baseTitle}::${entry.primaryArtist}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueCandidates.push(entry.candidate);
        }
        if (uniqueCandidates.length >= 3) break;
      }
      if (uniqueCandidates.length > 1) {
        return { status: 'ambiguous', candidates: uniqueCandidates };
      }
    }
  }

  return {
    status: 'resolved',
    track: top.candidate,
    score: top.score,
  };
}

interface SpotifyApiTrackRaw {
  id: string;
  uri: string;
  name: string;
  popularity?: number;
  artists?: Array<{ name: string }>;
  album?: { name: string };
}

async function searchSpotifyTracksViaApi(
  accessToken: string,
  track: string | undefined,
  artist: string | undefined,
  query: string
): Promise<TrackResolutionResult> {
  const queriesToTry: string[] = [];
  if (track && artist) {
    queriesToTry.push(`track:${track} artist:${artist}`);
    queriesToTry.push(`${track} ${artist}`);
  } else {
    queriesToTry.push(query);
  }

  let lastStatusCode: number | undefined;
  let allCandidates: SpotifyTrackCandidate[] = [];

  for (const q of queriesToTry) {
    const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=10`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    lastStatusCode = resp.status;

    if (resp.status === 401) {
      return { status: 'error', statusCode: 401, message: 'Spotify access token expired or unauthorized.' };
    }

    if (!resp.ok) {
      return {
        status: 'error',
        statusCode: resp.status,
        message: `Spotify search API returned HTTP ${resp.status}.`,
      };
    }

    const data = (await resp.json()) as { tracks?: { items?: SpotifyApiTrackRaw[] } };
    const items = data?.tracks?.items || [];
    allCandidates = items
      .filter((item) => Boolean(item?.id && item?.uri && item?.name))
      .map((item) => ({
        id: item.id,
        uri: item.uri,
        name: item.name,
        artists: (item.artists || []).map((a) => a.name).filter(Boolean),
        album: item.album?.name,
        popularity: item.popularity,
      }));

    if (allCandidates.length > 0) {
      const selection = selectBestTrackCandidate(allCandidates, track, artist, query);
      if (selection.status !== 'not_found') {
        return selection;
      }
    }
  }

  if (lastStatusCode && lastStatusCode >= 400) {
    return { status: 'error', statusCode: lastStatusCode, message: `Spotify API error (${lastStatusCode}).` };
  }
  return { status: 'not_found' };
}

async function getActiveOrPreferredDeviceId(accessToken: string): Promise<string | undefined> {
  try {
    const resp = await fetch('https://api.spotify.com/v1/me/player/devices', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) return undefined;
    const data = (await resp.json()) as {
      devices?: Array<{ id: string; is_active: boolean; type: string; name: string }>;
    };
    const devices = data?.devices || [];
    const active = devices.find((d) => d.is_active && d.id);
    if (active) return active.id;
    const computer = devices.find((d) => d.type?.toLowerCase() === 'computer' && d.id);
    if (computer) return computer.id;
    return devices.find((d) => d.id)?.id;
  } catch {
    return undefined;
  }
}

async function triggerWebApiPlayback(accessToken: string, uris: string[]): Promise<PlaybackStartResult> {
  const deviceId = await getActiveOrPreferredDeviceId(accessToken);
  const endpoint = deviceId
    ? `https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`
    : 'https://api.spotify.com/v1/me/player/play';

  const resp = await fetch(endpoint, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ uris }),
  });

  if (resp.ok || resp.status === 204 || resp.status === 202) {
    return { started: true, reason: 'ok', statusCode: resp.status, deviceId };
  }

  let errorDetail = '';
  try {
    const errJson = (await resp.json()) as { error?: { message?: string; reason?: string } };
    errorDetail = errJson?.error?.reason || errJson?.error?.message || '';
  } catch {
    // Ignore body parse failure
  }

  if (resp.status === 401) {
    return { started: false, reason: 'unauthorized', statusCode: 401, error: errorDetail };
  }
  if (resp.status === 403) {
    return { started: false, reason: 'premium_required', statusCode: 403, error: errorDetail };
  }
  if (resp.status === 404) {
    return { started: false, reason: 'no_active_device', statusCode: 404, error: errorDetail };
  }

  return {
    started: false,
    reason: 'api_error',
    statusCode: resp.status,
    error: errorDetail || `HTTP ${resp.status}`,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDefaultDeps(isMockModeFn: () => boolean): SpotifyServiceDeps {
  return {
    isMockMode: isMockModeFn,
    isSpotifyInstalled: () => getSpotifyCandidatePaths().some((p) => fs.existsSync(p)),
    openSpotifyUri: async (uri: string) => {
      if (!isSafeSpotifyUri(uri)) {
        throw new Error(`Rejected non-allowlisted Spotify URI: ${uri}`);
      }
      // Lazy-require Electron shell so unit tests can import spotifyService in Node.js
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { shell } = require('electron') as typeof import('electron');
      await shell.openExternal(uri);
    },
    runSpotifyMediaFlag: async (flag) => {
      const trackerExe = findWindowTrackerExe();
      if (!trackerExe || !fs.existsSync(trackerExe)) {
        return {
          running: false,
          hasWindow: false,
          success: false,
          error: 'Window tracker helper not available',
        };
      }

      return await new Promise<SpotifyMediaCommandResult>((resolve) => {
        const child = spawn(trackerExe, [flag], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        let output = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
        });
        child.on('close', () => {
          try {
            const parsed = JSON.parse(output.trim()) as SpotifyMediaCommandResult;
            resolve(parsed);
          } catch {
            resolve({
              running: false,
              hasWindow: false,
              success: false,
              error: 'Failed to parse Spotify media command output',
            });
          }
        });
        child.on('error', (err) => {
          resolve({
            running: false,
            hasWindow: false,
            success: false,
            error: err.message,
          });
        });
      });
    },
    isAuthConfigured: () => spotifyAuthService.isConfigured(),
    isAuthenticated: async () => Boolean(await spotifyAuthService.getValidAccessToken()),
    authenticate: async () => await spotifyAuthService.authenticateWithPkce(),
    resolveTrack: async (track, artist, query) => {
      const token = await spotifyAuthService.getValidAccessToken();
      if (!token) {
        return { status: 'unauthenticated', configured: spotifyAuthService.isConfigured() };
      }

      let res = await searchSpotifyTracksViaApi(token, track, artist, query);
      if (res.status === 'error' && res.statusCode === 401) {
        const refreshed = await spotifyAuthService.getValidAccessToken();
        if (refreshed && refreshed !== token) {
          res = await searchSpotifyTracksViaApi(refreshed, track, artist, query);
        } else {
          return { status: 'unauthenticated', configured: spotifyAuthService.isConfigured() };
        }
      }
      return res;
    },
    startPlaybackByUri: async (uris: string[]) => {
      const token = await spotifyAuthService.getValidAccessToken();
      if (!token) {
        return { started: false, reason: 'unauthorized' };
      }
      let result = await triggerWebApiPlayback(token, uris);
      if (result.reason === 'unauthorized') {
        const refreshed = await spotifyAuthService.getValidAccessToken();
        if (refreshed && refreshed !== token) {
          result = await triggerWebApiPlayback(refreshed, uris);
        }
      }
      return result;
    },
    getLikedTrackUris: async () => {
      const token = await spotifyAuthService.getValidAccessToken();
      if (!token) {
        return { uris: [], statusCode: 401, error: 'Not authenticated' };
      }
      const resp = await fetch('https://api.spotify.com/v1/me/tracks?limit=20', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        return { uris: [], statusCode: resp.status, error: `HTTP ${resp.status}` };
      }
      const data = (await resp.json()) as {
        items?: Array<{ track?: { uri?: string } }>;
      };
      const uris = (data?.items || [])
        .map((entry) => entry?.track?.uri)
        .filter((u): u is string => Boolean(u && isSafeSpotifyUri(u)));
      return { uris };
    },
  };
}

/**
 * Execute a Spotify media control, OAuth PKCE authentication, or track playback request.
 */
export async function executeSpotifyMediaAction(
  request: SpotifyMediaRequest,
  depsOrMock?: SpotifyServiceDeps | (() => boolean)
): Promise<ActionResult> {
  const deps: SpotifyServiceDeps =
    typeof depsOrMock === 'function'
      ? createDefaultDeps(depsOrMock)
      : depsOrMock || createDefaultDeps(() => false);

  const mockMode = deps.isMockMode();

  // 0. Authenticate / Connect Spotify (Authorization Code with PKCE)
  if (request.action === 'authenticate') {
    if (mockMode) {
      console.log('[spotifyService][MOCK] Simulated Spotify PKCE OAuth connection');
      return {
        success: true,
        message: 'Connected to Spotify!',
        expression: 'happy',
        category: 'spotify_media',
        details: { mocked: true, action: 'authenticate', flow: 'pkce' },
      };
    }

    if (!deps.authenticate) {
      return {
        success: false,
        message: 'Spotify authentication is not available in this environment.',
        expression: 'speaking',
        category: 'spotify_media',
        details: { action: 'authenticate' },
      };
    }

    const authResult = await deps.authenticate();
    return {
      success: authResult.success,
      message: authResult.message,
      expression: authResult.success ? 'happy' : 'speaking',
      category: 'spotify_media',
      details: { action: 'authenticate', reason: authResult.reason },
    };
  }

  // Ensure Spotify Desktop is installed during real execution
  if (!mockMode && !deps.isSpotifyInstalled()) {
    return {
      success: false,
      message: "I couldn't find Spotify installed on this PC.",
      expression: 'speaking',
      category: 'spotify_media',
      details: {
        installed: false,
        playbackStarted: false,
        action: request.action,
      },
    };
  }

  // 1. Play Liked Songs
  if (request.action === 'play_liked') {
    const likedUri = buildSpotifyLikedSongsUri();
    if (mockMode) {
      console.log(`[spotifyService][MOCK] Simulated Liked Songs playback (${likedUri})`);
      return {
        success: true,
        message: 'Opened your Liked Songs in Spotify.',
        expression: 'happy',
        category: 'spotify_media',
        details: {
          mocked: true,
          action: 'play_liked',
          uri: likedUri,
          playbackStarted: false,
        },
      };
    }

    // If authenticated with Web API, try starting playback of Liked Songs directly
    if (deps.getLikedTrackUris && deps.startPlaybackByUri) {
      try {
        const likedRes = await deps.getLikedTrackUris();
        if (likedRes.uris.length > 0) {
          const playRes = await deps.startPlaybackByUri(likedRes.uris);
          if (playRes.started) {
            return {
              success: true,
              message: 'Playing your Liked Songs on Spotify.',
              expression: 'happy',
              category: 'spotify_media',
              details: {
                action: 'play_liked',
                uri: likedUri,
                trackCount: likedRes.uris.length,
                playbackStarted: true,
              },
            };
          }
        }
      } catch (err) {
        console.warn('[spotifyService] Liked Songs API playback unavailable, opening Liked Songs view:', err);
      }
    }

    try {
      await deps.openSpotifyUri(likedUri);
      return {
        success: true,
        message: 'Opened your Liked Songs in Spotify.',
        expression: 'happy',
        category: 'spotify_media',
        details: {
          action: 'play_liked',
          uri: likedUri,
          playbackStarted: false,
        },
      };
    } catch (err) {
      console.error('[spotifyService] Failed to open Liked Songs:', err);
      return {
        success: false,
        message: "I couldn't open your Liked Songs in Spotify.",
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: 'play_liked',
          playbackStarted: false,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  // 2. Play Track / Play Query: resolve track ID via Spotify Web API and trigger real playback
  if (request.action === 'play_track' || request.action === 'play_query') {
    const track = request.track?.trim();
    const artist = request.artist?.trim();
    const searchQuery =
      request.query?.trim() || [track, artist].filter(Boolean).join(' ').trim();

    if (!searchQuery) {
      return {
        success: false,
        message: 'What would you like me to play on Spotify?',
        expression: 'speaking',
        category: 'spotify_media',
        details: { action: request.action, playbackStarted: false },
      };
    }

    if (mockMode) {
      const mockTrackId = '0AJVm6c1N9MOCKTRACKID';
      const mockTrackUri = buildSpotifyTrackUri(mockTrackId);
      const displayLabel = track && artist ? `"${track}" by ${artist}` : `"${searchQuery}"`;
      console.log(`[spotifyService][MOCK] Simulated resolving & playing ${displayLabel} (${mockTrackUri})`);
      return {
        success: true,
        message: `Playing ${displayLabel} on Spotify.`,
        expression: 'happy',
        category: 'spotify_media',
        details: {
          mocked: true,
          action: request.action,
          track,
          artist,
          query: searchQuery,
          trackId: mockTrackId,
          uri: mockTrackUri,
          playbackStarted: true,
        },
      };
    }

    if (!deps.resolveTrack) {
      return {
        success: false,
        message: 'Spotify track lookup is unavailable.',
        expression: 'speaking',
        category: 'spotify_media',
        details: { action: request.action, playbackStarted: false },
      };
    }

    const resolution = await deps.resolveTrack(track, artist, searchQuery);

    if (resolution.status === 'unauthenticated') {
      const message = resolution.configured
        ? "Spotify isn't connected yet. Say \"Connect Spotify\" to sign in and play songs directly."
        : 'Spotify track playback requires connecting your Spotify account (set SPOTIFY_CLIENT_ID and say "Connect Spotify").';
      return {
        success: false,
        message,
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: request.action,
          authenticated: false,
          configured: resolution.configured,
          playbackStarted: false,
        },
      };
    }

    if (resolution.status === 'ambiguous') {
      const topTwo = resolution.candidates
        .slice(0, 2)
        .map((c) => `"${c.name}" by ${c.artists[0] || 'Unknown'}`)
        .join(' or ');
      return {
        success: false,
        message: `I found multiple matches (${topTwo}). Please specify the exact song and artist.`,
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: request.action,
          ambiguous: true,
          candidates: resolution.candidates,
          playbackStarted: false,
        },
      };
    }

    if (resolution.status === 'not_found') {
      const label = track && artist ? `"${track}" by ${artist}` : `"${searchQuery}"`;
      return {
        success: false,
        message: `I couldn't find ${label} on Spotify.`,
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: request.action,
          notFound: true,
          query: searchQuery,
          playbackStarted: false,
        },
      };
    }

    if (resolution.status === 'error') {
      return {
        success: false,
        message: `Spotify track lookup failed: ${resolution.message}`,
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: request.action,
          statusCode: resolution.statusCode,
          error: resolution.message,
          playbackStarted: false,
        },
      };
    }

    // Track resolved cleanly to an exact Spotify track ID & URI
    const resolved = resolution.track;
    const trackUri = isSafeSpotifyUri(resolved.uri) ? resolved.uri : buildSpotifyTrackUri(resolved.id);
    const artistLabel = resolved.artists.join(', ') || artist || 'Unknown Artist';
    const trackLabel = `"${resolved.name}" by ${artistLabel}`;

    // Attempt Web API playback initiation
    let playResult: PlaybackStartResult = deps.startPlaybackByUri
      ? await deps.startPlaybackByUri([trackUri])
      : { started: false, reason: 'no_active_device' };

    // If no active device yet, launch the exact track URI in Spotify Desktop and retry once
    if (!playResult.started && playResult.reason === 'no_active_device') {
      try {
        await deps.openSpotifyUri(trackUri);
        if (deps.startPlaybackByUri) {
          await sleep(1200);
          playResult = await deps.startPlaybackByUri([trackUri]);
        }
      } catch (err) {
        console.warn('[spotifyService] Failed to launch Spotify track URI:', err);
      }
    }

    if (playResult.started) {
      return {
        success: true,
        message: `Playing ${trackLabel} on Spotify.`,
        expression: 'happy',
        category: 'spotify_media',
        details: {
          action: request.action,
          trackId: resolved.id,
          uri: trackUri,
          track: resolved.name,
          artist: artistLabel,
          album: resolved.album,
          deviceId: playResult.deviceId,
          playbackStarted: true,
        },
      };
    }

    // Handle Spotify API limitations / device issues honestly without claiming playback started
    if (playResult.reason === 'premium_required') {
      try {
        await deps.openSpotifyUri(trackUri);
      } catch {
        // Ignore if URI open fails
      }
      return {
        success: false,
        message: `Opened ${trackLabel} in Spotify, but automatic playback via the API requires Spotify Premium.`,
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: request.action,
          trackId: resolved.id,
          uri: trackUri,
          track: resolved.name,
          artist: artistLabel,
          reason: 'premium_required',
          playbackStarted: false,
        },
      };
    }

    if (playResult.reason === 'unauthorized') {
      return {
        success: false,
        message: 'Your Spotify session expired. Say "Connect Spotify" to sign in again.',
        expression: 'speaking',
        category: 'spotify_media',
        details: {
          action: request.action,
          trackId: resolved.id,
          uri: trackUri,
          reason: 'unauthorized',
          playbackStarted: false,
        },
      };
    }

    return {
      success: false,
      message: `Opened ${trackLabel} in Spotify, but playback couldn't be started automatically (no active Spotify device).`,
      expression: 'speaking',
      category: 'spotify_media',
      details: {
        action: request.action,
        trackId: resolved.id,
        uri: trackUri,
        track: resolved.name,
        artist: artistLabel,
        reason: playResult.reason || 'playback_failed',
        error: playResult.error,
        playbackStarted: false,
      },
    };
  }

  // 3. Playback Controls: Pause, Resume, Next, Previous
  const controlMap: Record<
    'pause' | 'resume' | 'next' | 'previous',
    {
      flag: '--spotify-pause' | '--spotify-resume' | '--spotify-next' | '--spotify-prev';
      successMessage: string;
    }
  > = {
    pause: {
      flag: '--spotify-pause',
      successMessage: 'Paused Spotify.',
    },
    resume: {
      flag: '--spotify-resume',
      successMessage: 'Resumed Spotify.',
    },
    next: {
      flag: '--spotify-next',
      successMessage: 'Skipped to the next song.',
    },
    previous: {
      flag: '--spotify-prev',
      successMessage: 'Playing the previous song.',
    },
  };

  const control = controlMap[request.action];
  if (mockMode) {
    console.log(`[spotifyService][MOCK] Simulated Spotify control: ${control.flag}`);
    return {
      success: true,
      message: control.successMessage,
      expression: 'happy',
      category: 'spotify_media',
      details: {
        mocked: true,
        action: request.action,
        flag: control.flag,
      },
    };
  }

  const result = await deps.runSpotifyMediaFlag(control.flag);
  if (!result.running) {
    return {
      success: false,
      message: "Spotify isn't currently running.",
      expression: 'speaking',
      category: 'spotify_media',
      details: {
        action: request.action,
        running: false,
        playbackStarted: false,
      },
    };
  }

  if (!result.success) {
    return {
      success: false,
      message: "I couldn't control Spotify playback right now.",
      expression: 'speaking',
      category: 'spotify_media',
      details: {
        action: request.action,
        running: result.running,
        hasWindow: result.hasWindow,
        error: result.error,
      },
    };
  }

  return {
    success: true,
    message: control.successMessage,
    expression: 'happy',
    category: 'spotify_media',
    details: {
      action: request.action,
      running: true,
      title: result.title,
    },
  };
}

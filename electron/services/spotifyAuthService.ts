/**
 * Desktop-Assistant: Spotify OAuth 2.0 Authorization Code with PKCE Service
 * Runs strictly in the Electron main process. Never hardcodes client secrets
 * and never exposes OAuth tokens to the renderer process.
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';

export const SPOTIFY_REDIRECT_URI = 'http://127.0.0.1:43821/callback';
export const SPOTIFY_CALLBACK_PORT = 43821;
export const SPOTIFY_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'user-library-read',
].join(' ');

export interface SpotifyTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // epoch ms
  tokenType?: string;
  scope?: string;
}

export interface SpotifyAuthConfig {
  clientId: string;
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

/**
 * Generate cryptographically random PKCE verifier, S256 challenge, and CSRF state.
 */
export function generatePkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  return { codeVerifier, codeChallenge, state };
}

/**
 * Build the Spotify OAuth PKCE authorization URL (no client_secret used).
 */
export function buildSpotifyAuthorizeUrl(clientId: string, pkce: PkcePair): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: SPOTIFY_SCOPES,
    redirect_uri: SPOTIFY_REDIRECT_URI,
    state: pkce.state,
    code_challenge_method: 'S256',
    code_challenge: pkce.codeChallenge,
  });
  return `https://accounts.spotify.com/authorize?${params.toString()}`;
}

function getElectronModule(): typeof import('electron') | null {
  try {
    // Lazy require so pure Node unit tests can import PKCE helpers cleanly
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('electron');
    if (mod && typeof mod === 'object' && mod.app) {
      return mod as typeof import('electron');
    }
    return null;
  } catch {
    return null;
  }
}

export class SpotifyAuthService {
  private cachedTokens: SpotifyTokenSet | null = null;
  private activeAuthServer: http.Server | null = null;

  private getStorageDir(): string {
    const electronMod = getElectronModule();
    if (electronMod?.app) {
      try {
        return electronMod.app.getPath('userData');
      } catch {
        // Fallback if app is not ready
      }
    }
    return process.cwd();
  }

  private getTokenFilePath(): string {
    return path.join(this.getStorageDir(), 'spotify-tokens.json');
  }

  private getConfigFilePath(): string {
    return path.join(this.getStorageDir(), 'spotify-config.json');
  }

  /**
   * Retrieve Spotify Client ID from SPOTIFY_CLIENT_ID env var or main-process user config.
   * Never hardcodes a client ID or client secret.
   */
  public getClientId(): string | null {
    const envClientId = process.env.SPOTIFY_CLIENT_ID?.trim();
    if (envClientId) {
      return envClientId;
    }

    try {
      const cfgPath = this.getConfigFilePath();
      if (fs.existsSync(cfgPath)) {
        const raw = fs.readFileSync(cfgPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<SpotifyAuthConfig>;
        if (parsed?.clientId && typeof parsed.clientId === 'string' && parsed.clientId.trim()) {
          return parsed.clientId.trim();
        }
      }
    } catch (err) {
      console.warn('[SpotifyAuthService] Failed to read spotify-config.json:', err);
    }

    return null;
  }

  public isConfigured(): boolean {
    return Boolean(this.getClientId() || process.env.SPOTIFY_ACCESS_TOKEN?.trim());
  }

  private loadTokensFromDisk(): SpotifyTokenSet | null {
    if (this.cachedTokens) {
      return this.cachedTokens;
    }

    const tokenPath = this.getTokenFilePath();
    if (!fs.existsSync(tokenPath)) {
      return null;
    }

    try {
      const raw = fs.readFileSync(tokenPath, 'utf8');
      const parsed = JSON.parse(raw) as { encrypted?: boolean; payload?: string } & Partial<SpotifyTokenSet>;

      if (parsed.encrypted && parsed.payload) {
        const electronMod = getElectronModule();
        if (electronMod?.safeStorage?.isEncryptionAvailable()) {
          const decrypted = electronMod.safeStorage.decryptString(Buffer.from(parsed.payload, 'base64'));
          const tokens = JSON.parse(decrypted) as SpotifyTokenSet;
          if (tokens?.accessToken) {
            this.cachedTokens = tokens;
            return tokens;
          }
        }
        return null;
      }

      if (parsed?.accessToken && typeof parsed.expiresAt === 'number') {
        this.cachedTokens = parsed as SpotifyTokenSet;
        return this.cachedTokens;
      }
    } catch (err) {
      console.warn('[SpotifyAuthService] Failed to load Spotify tokens:', err);
    }

    return null;
  }

  private saveTokensToDisk(tokens: SpotifyTokenSet): void {
    this.cachedTokens = tokens;
    try {
      const tokenPath = this.getTokenFilePath();
      const electronMod = getElectronModule();
      if (electronMod?.safeStorage?.isEncryptionAvailable()) {
        const encryptedBuf = electronMod.safeStorage.encryptString(JSON.stringify(tokens));
        fs.writeFileSync(
          tokenPath,
          JSON.stringify({ encrypted: true, payload: encryptedBuf.toString('base64') }, null, 2),
          'utf8'
        );
      } else {
        fs.writeFileSync(tokenPath, JSON.stringify(tokens, null, 2), 'utf8');
      }
    } catch (err) {
      console.warn('[SpotifyAuthService] Failed to persist Spotify tokens:', err);
    }
  }

  public clearTokens(): void {
    this.cachedTokens = null;
    try {
      const tokenPath = this.getTokenFilePath();
      if (fs.existsSync(tokenPath)) {
        fs.unlinkSync(tokenPath);
      }
    } catch (err) {
      console.warn('[SpotifyAuthService] Failed to clear Spotify tokens:', err);
    }
  }

  public hasStoredAuthentication(): boolean {
    if (process.env.SPOTIFY_ACCESS_TOKEN?.trim()) {
      return true;
    }
    const tokens = this.loadTokensFromDisk();
    return Boolean(tokens?.accessToken || tokens?.refreshToken);
  }

  /**
   * Return a valid Spotify access token, automatically refreshing via PKCE refresh_token if expired.
   */
  public async getValidAccessToken(): Promise<string | null> {
    const envToken = process.env.SPOTIFY_ACCESS_TOKEN?.trim();
    if (envToken) {
      return envToken;
    }

    const tokens = this.loadTokensFromDisk();
    if (!tokens) {
      return null;
    }

    if (tokens.accessToken && Date.now() < tokens.expiresAt - 60_000) {
      return tokens.accessToken;
    }

    if (tokens.refreshToken) {
      const refreshed = await this.refreshAccessToken(tokens.refreshToken);
      return refreshed?.accessToken || null;
    }

    return null;
  }

  /**
   * Refresh access token using Spotify's OAuth token endpoint (PKCE public client, no client_secret).
   */
  public async refreshAccessToken(refreshToken: string): Promise<SpotifyTokenSet | null> {
    const clientId = this.getClientId();
    if (!clientId || !refreshToken) {
      return null;
    }

    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
      });

      const response = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });

      if (!response.ok) {
        console.warn(`[SpotifyAuthService] Token refresh failed with status ${response.status}`);
        if (response.status === 400 || response.status === 401) {
          this.clearTokens();
        }
        return null;
      }

      const data = (await response.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
        token_type?: string;
        scope?: string;
      };

      const nextTokens: SpotifyTokenSet = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || refreshToken,
        expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
        tokenType: data.token_type,
        scope: data.scope,
      };
      this.saveTokensToDisk(nextTokens);
      return nextTokens;
    } catch (err) {
      console.error('[SpotifyAuthService] Error refreshing Spotify token:', err);
      return null;
    }
  }

  /**
   * Launch interactive Authorization Code with PKCE login in the system browser
   * and capture the authorization code on a temporary localhost loopback server.
   */
  public async authenticateWithPkce(timeoutMs: number = 120_000): Promise<{
    success: boolean;
    message: string;
    reason?: string;
  }> {
    const clientId = this.getClientId();
    if (!clientId) {
      return {
        success: false,
        reason: 'missing_client_id',
        message:
          'Spotify authentication needs a Spotify Client ID (set SPOTIFY_CLIENT_ID with redirect URI http://127.0.0.1:43821/callback).',
      };
    }

    const electronMod = getElectronModule();
    if (!electronMod?.shell) {
      return {
        success: false,
        reason: 'shell_unavailable',
        message: 'Cannot open browser for Spotify sign-in outside Electron.',
      };
    }

    if (this.activeAuthServer) {
      try {
        this.activeAuthServer.close();
      } catch {
        // Ignore
      }
      this.activeAuthServer = null;
    }

    const pkce = generatePkcePair();
    const authUrl = buildSpotifyAuthorizeUrl(clientId, pkce);

    return await new Promise((resolve) => {
      let settled = false;
      let timeoutHandle: NodeJS.Timeout | null = null;

      const finish = (res: { success: boolean; message: string; reason?: string }) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (this.activeAuthServer) {
          try {
            this.activeAuthServer.close();
          } catch {
            // Ignore
          }
          this.activeAuthServer = null;
        }
        resolve(res);
      };

      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${SPOTIFY_CALLBACK_PORT}`);
          if (reqUrl.pathname !== '/callback') {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }

          const returnedState = reqUrl.searchParams.get('state');
          const code = reqUrl.searchParams.get('code');
          const authError = reqUrl.searchParams.get('error');

          if (authError) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Spotify authentication cancelled or denied. You can close this tab.</h3></body></html>');
            finish({
              success: false,
              reason: authError,
              message: `Spotify sign-in was not completed (${authError}).`,
            });
            return;
          }

          if (!code || returnedState !== pkce.state) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Invalid OAuth state or missing code. You can close this tab.</h3></body></html>');
            finish({
              success: false,
              reason: 'invalid_state',
              message: 'Spotify authentication failed due to invalid OAuth state.',
            });
            return;
          }

          // Exchange authorization code + PKCE code_verifier for tokens
          const tokenBody = new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: SPOTIFY_REDIRECT_URI,
            client_id: clientId,
            code_verifier: pkce.codeVerifier,
          });

          const tokenResp = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenBody.toString(),
          });

          if (!tokenResp.ok) {
            res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Failed to exchange Spotify authorization code. You can close this tab.</h3></body></html>');
            finish({
              success: false,
              reason: `token_exchange_${tokenResp.status}`,
              message: 'Spotify token exchange failed. Please check your Spotify Client ID and redirect URI.',
            });
            return;
          }

          const tokenData = (await tokenResp.json()) as {
            access_token: string;
            refresh_token?: string;
            expires_in: number;
            token_type?: string;
            scope?: string;
          };

          this.saveTokensToDisk({
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000,
            tokenType: tokenData.token_type,
            scope: tokenData.scope,
          });

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h3>Spotify connected to Desktop-Assistant! You can close this tab now.</h3></body></html>');
          finish({
            success: true,
            message: 'Connected to Spotify! You can ask me to play songs now.',
          });
        } catch (err) {
          finish({
            success: false,
            reason: 'callback_error',
            message: `Spotify authentication error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      });

      this.activeAuthServer = server;
      server.on('error', (err) => {
        finish({
          success: false,
          reason: 'callback_bind_failed',
          message: `Couldn't start local Spotify OAuth callback server: ${err.message}`,
        });
      });

      timeoutHandle = setTimeout(() => {
        finish({
          success: false,
          reason: 'timeout',
          message: 'Spotify sign-in timed out. Please try again.',
        });
      }, timeoutMs);

      server.listen(SPOTIFY_CALLBACK_PORT, '127.0.0.1', () => {
        electronMod.shell.openExternal(authUrl).catch((err) => {
          finish({
            success: false,
            reason: 'browser_open_failed',
            message: `Failed to open browser for Spotify sign-in: ${err.message}`,
          });
        });
      });
    });
  }
}

export const spotifyAuthService = new SpotifyAuthService();

import * as msal from '@azure/msal-node';
import rawLog from '@bksLogger';
import {TokenCache} from '@/common/appdb/models/token_cache';
import globals from '@/common/globals';
import {AzureAuthOptions, AzureAuthType} from '../types';
import {spawn} from 'child_process'
import {getEntraOptions} from "@/lib/db/clients/utils";
import {IDbConnectionServer} from "@/lib/db/backendTypes";
import BksConfig from '@/common/bksConfig';
import platformInfo from "@/common/platform_info";

const log = rawLog.scope('auth/azure');

// The Entra ID app registration used for sign-in. Override it with [azure] clientId
// in the user config to use your own registration.
function azureClientId(): string {
  return BksConfig.azure?.clientId || globals.clientId;
}

export interface AuthConfig {
  type: string,
  options: {
    clientId?: string,
    token?: string,
    password?: string,
    userName?: string,
    tenantId?: string,
    msiEndpoint?: string,
    clientSecret?: string,
    credential?: AzureTokenCredential
  }
}

export interface AuthOptions {
  password?: string,
  userName?: string,
  tenantId?: string,
  clientId?: string,
  msiEndpoint?: string,
  clientSecret?: string
  cliPath?: string,
  signal?: AbortSignal
}

// Based on https://github.com/Azure/azure-sdk-for-js/blob/main/sdk/identity/identity/samples/AzureIdentityExamples.md#custom-credentials
export interface AzureAccessToken {
  token: string,
  expiresOnTimestamp: number
}

export interface AzureTokenCredential {
  getToken(scopes: string | string[]): Promise<AzureAccessToken>
}

function runAzGetAccessToken(cliPath: string, targetArgs: string[]): Promise<AzureAccessToken> {
  return new Promise<AzureAccessToken>((resolve, reject) => {
    const commandArgs = [
      'account',
      'get-access-token',
      ...targetArgs,
      '--output',
      'json'
    ];

    if (platformInfo.isWindows && /["\r\n]/.test(cliPath)) {
      throw new Error('Invalid azure CLI Path');
    }

    // spawn doesn't launch .cmd files, they need a shell, so we manually spawn
    // cmd to all .cmd files to be run on windows, but not allow for escaping into
    // the shell :)
    const proc = platformInfo.isWindows
      ? spawn('cmd.exe', ['/d', '/s', '/c', `""${cliPath}" ${commandArgs.join(' ')}"`], { shell: false, windowsVerbatimArguments: true })
      : spawn(cliPath, commandArgs, { shell: false });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      reject(err);
    });

    proc.on('close', (code) => {
      if (code === 0) {
        try {
          const tokenData = JSON.parse(stdout);
          const expiresOnTimestamp = tokenData.expires_on
            ? Number(tokenData.expires_on) * 1000
            : new Date(tokenData.expiresOn).getTime();
          resolve({ token: tokenData.accessToken, expiresOnTimestamp });
        } catch (err) {
          reject(new Error(`Failed to parse token JSON: ${err}\nRaw output: ${stdout}`));
        }
      } else {
        reject(new Error(`Azure CLI exited with code ${code}\nSTDERR: ${stderr}\nSTDOUT: ${stdout}`));
      }
    });
  });
}

export class AzureCliTokenCredential implements AzureTokenCredential {
  private cached?: { scopes: string, token: AzureAccessToken };

  constructor(private cliPath: string) {
    if (!cliPath) {
      throw new Error('AZ command not specified');
    }
  }

  // Tedious re runs this when getting new connections for the pool, so it will refresh the token for us
  async getToken(scopes: string | string[]): Promise<AzureAccessToken> {
    const scopeList = Array.isArray(scopes) ? scopes : [scopes];
    const key = scopeList.join(' ');
    // Refresh a few minutes early so a token can't expire mid-login.
    if (this.cached?.scopes === key && this.cached.token.expiresOnTimestamp - 5 * 60 * 1000 > Date.now()) {
      return this.cached.token;
    }

    const token = await runAzGetAccessToken(this.cliPath, ['--scope', ...scopeList]);
    this.cached = Number.isFinite(token.expiresOnTimestamp) ? { scopes: key, token } : undefined;
    return token;
  }
}

let localCache: TokenCache;

const cachePlugin = {
  beforeCacheAccess: async (cacheContext: msal.TokenCacheContext): Promise<void> => {
    cacheContext.tokenCache.deserialize(localCache.cache)
  },
  afterCacheAccess: async (cacheContext: msal.TokenCacheContext): Promise<void> => {
    if (cacheContext.cacheHasChanged) {
      localCache.cache = cacheContext.tokenCache.serialize();
      localCache.save();
    }
  }
}

export class AzureAuthService {
  private pca: msal.PublicClientApplication;

  private signal?: AbortSignal;

  public async init(authId: number) {
    if (!authId) {
      throw new Error("No TokenCache entry found in database");
    }

    localCache = await TokenCache.findOneBy({ id: authId });

    const clientConfig = {
     auth: {
       clientId: azureClientId()
     },
     cache: {
       cachePlugin
     }
    };

    log.debug('Creating PCA');
    this.pca = new msal.PublicClientApplication(clientConfig);
  }

  public async configDB(server: IDbConnectionServer, config: any){
    await this.init(server.config.authId)

    const options = getEntraOptions(server, { signal: 0 })

    const authentication = await this.auth(server.config.azureAuthOptions.azureAuthType, options);
    config.password = authentication.options.token
    config.ssl = {}
    return config;
  }

  public async auth(authType: AzureAuthType, options: AuthOptions): Promise<AuthConfig> {
    this.signal = options.signal;
    switch (authType) {
      case AzureAuthType.AccessToken:
        return await this.accessToken();
      case AzureAuthType.Password:
        return this.password(options);
      case AzureAuthType.MSIVM:
        return this.msiVM(options);
      case AzureAuthType.ServicePrincipalSecret:
        return this.servicePrincipal(options);
      case AzureAuthType.CLI:
        return await this.getAzureCLIToken(options);
      case AzureAuthType.Default:
      default:
        return this.default();
    }
  }

  public static async ssoSignOut(authId: number) {
    const service = new AzureAuthService();
    await service.init(authId);
    await service.signOut();
  }

  private servicePrincipal(options: AuthOptions): AuthConfig {
    return {
      type: 'azure-active-directory-service-principal-secret',
      options: {
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        tenantId: options.tenantId
      }
    }
  }

  private msiVM(options: AuthOptions): AuthConfig {
    return {
      type: 'azure-active-directory-msi-vm',
      options: {
        clientId: azureClientId(),
        msiEndpoint: options.msiEndpoint
      }
    }
  }

  private password(options: AuthOptions): AuthConfig {
    return {
      type: 'azure-active-directory-password',
      options: {
        userName: options.userName,
        password: options.password,
        clientId: azureClientId(),
        tenantId: options.tenantId
      }
    }
  }

  private default(): AuthConfig {
    return {
      type: 'azure-active-directory-default',
      options: {
        clientId: azureClientId()
      }
    }
  }

  private async getAzureCLIToken(options: AzureAuthOptions): Promise<AuthConfig> {
    if (!options?.cliPath) {
      throw new Error('AZ command not specified');
    }

    const { token } = await runAzGetAccessToken(options.cliPath, ['--resource', BksConfig.azure.azSQLLoginScope]);
    return {
      type: 'azure-active-directory-access-token',
      options: { token }
    };
  }

  private async accessToken(): Promise<AuthConfig> {
    const refreshToken = await this.tryRefresh();
    if (refreshToken) {
      return refreshToken;
    }
    this.checkAbortSignal();

    // MSAL listens on a loopback port (http://localhost:<port>) for the
    // redirect, so no relay server is involved. The app registration behind
    // the client id must list http://localhost as a public-client redirect URI.
    log.debug('Starting interactive Entra ID sign-in');
    const tokenResponse = await this.pca.acquireTokenInteractive({
      scopes: globals.azureCloudScopes,
      prompt: BksConfig.azure.ssoPrompt,
      openBrowser: async (url: string) => {
        process.parentPort.postMessage({ type: 'openExternal', url });
      },
      successTemplate: '<h1>Signed in</h1><p>You can close this window and return to Jazzy Studio.</p>',
      errorTemplate: '<h1>Sign-in failed</h1><p>{{error}}</p>',
    });

    if (!tokenResponse?.accessToken) {
      throw new Error('Sign-in did not complete in the browser. Try again.');
    }

    localCache.homeId = tokenResponse.account?.homeAccountId;
    localCache.name = tokenResponse.account?.name;
    await localCache.save();
    return {
      type: 'azure-active-directory-access-token',
      options: {
        token: tokenResponse.accessToken,
      }
    };
  }

  public async signOut() {
    const tokenCache = this.pca.getTokenCache();
    const account = await tokenCache.getAccountByHomeId(localCache.homeId);
    await this.pca.signOut({ account })
    await localCache.remove()
  }

  private async tryRefresh(): Promise<AuthConfig | null> {
    const tokenCache = this.pca.getTokenCache();
    const account = await tokenCache.getAccountByHomeId(localCache.homeId);

    if (!account) {
      return null;
    }

    let refreshTokenResponse: msal.AuthenticationResult;

    try {
      refreshTokenResponse = await this.pca.acquireTokenSilent({
        account: account,
        scopes: globals.azureCloudScopes,
        forceRefresh: true
      });
    } catch {
      log.info('refresh failed');
      return null;
    }

    if (refreshTokenResponse) {
      return {
        type: 'azure-active-directory-access-token',
        options: {
          token: refreshTokenResponse.accessToken,
        }
      }
    }

    return null;
  }

  private checkAbortSignal() {
    if (!this.signal) return;
    if (this.signal.aborted) {
      throw new Error("Aborted");
    }
  }
}

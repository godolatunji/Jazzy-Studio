import fs from "fs";
import _ from "lodash";
import rawLog from "@bksLogger";
import { IConnection, SshMode } from "@/common/interfaces/IConnection";
import { IGroupedUserSettings } from "@/common/appdb/models/user_setting";
import { IDbConnectionServerConfig, IDbConnectionServerSSHConfig } from "@/lib/db/types";
import { IDbConnectionPublicServer } from "@/lib/db/serverTypes";
import { readSshConfig, SshConfigResult } from "@/lib/ssh/sshConfigReader";
import { resolveHomePathToAbsolute } from "@/handlers/utils";
import { createServer } from "./db/server";

const log = rawLog.scope("connection-provider");

const DEFAULT_SSH_PORT = 22;

function trimmed(value: Nullable<string> | undefined): Nullable<string> {
  if (_.isNil(value)) return null;
  const result = String(value).trim();
  return result.length ? result : null;
}

function settingValue<T = unknown>(settings: IGroupedUserSettings | undefined, key: string): T | undefined {
  const setting = settings?.[key];
  if (!setting) return undefined;
  try {
    return setting.value as unknown as T;
  } catch (err) {
    log.warn(`Unable to read setting ${key}`, err);
    return undefined;
  }
}

interface ResolvedHop {
  host: Nullable<string>;
  port: number;
  user: Nullable<string>;
  privateKey: Nullable<string>;
  identityFiles?: string[];
  identitiesOnly?: boolean;
  warnings: string[];
}

/**
 * Resolve one SSH hop (the main SSH host or the bastion) against
 * ~/.ssh/config. Values the user typed always win over the config file.
 *
 * - keyfile: only the key the user picked is used, never IdentityFile.
 * - userpass: no key at all.
 * - agent (Automatic): IdentityFile / IdentitiesOnly come from the config,
 *   the way ssh(1) does it.
 */
function resolveHop(options: {
  host: Nullable<string>;
  port: Nullable<number>;
  user: Nullable<string>;
  keyfile: Nullable<string>;
  mode: SshMode;
}): ResolvedHop {
  const host = trimmed(options.host);
  const user = trimmed(options.user);
  const warnings: string[] = [];

  let resolved: SshConfigResult = { host };
  if (host) {
    try {
      resolved = readSshConfig(host, undefined, user ?? undefined);
    } catch (err) {
      log.warn("Failed reading ssh config", err);
      resolved = { host };
    }
  }

  for (const warning of resolved.warnings || []) {
    warnings.push(warning.message);
  }

  const result: ResolvedHop = {
    host: resolved.host || host,
    port: Number(options.port) || resolved.port || DEFAULT_SSH_PORT,
    user: user || resolved.user || null,
    privateKey: null,
    warnings,
  };

  if (options.mode === "keyfile") {
    result.privateKey = trimmed(options.keyfile);
  } else if (options.mode === "agent") {
    const identityFiles = resolved.identityFiles?.length ? resolved.identityFiles : undefined;
    result.identityFiles = identityFiles;
    result.identitiesOnly = !!resolved.identitiesOnly;
    result.privateKey = identityFiles?.[0] ?? null;

    for (const file of identityFiles || []) {
      const absolute = resolveHomePathToAbsolute(file);
      if (!fs.existsSync(absolute)) {
        warnings.push(`IdentityFile ${file} from ~/.ssh/config does not exist and was skipped.`);
      }
    }
  }

  return result;
}

function buildSshConfig(config: IConnection): { ssh: IDbConnectionServerSSHConfig, warnings: string[] } {
  const main = resolveHop({
    host: config.sshHost,
    port: config.sshPort,
    user: config.sshUsername,
    keyfile: config.sshKeyfile,
    mode: config.sshMode,
  });

  const bastionHost = trimmed(config.sshBastionHost);
  const bastion: ResolvedHop | null = bastionHost
    ? resolveHop({
      host: bastionHost,
      port: config.sshBastionHostPort,
      user: config.sshBastionUsername,
      keyfile: config.sshBastionKeyfile,
      mode: config.sshBastionMode,
    })
    : null;

  const ssh: IDbConnectionServerSSHConfig = {
    host: main.host,
    port: main.port,
    user: main.user,
    password: config.sshMode === "userpass" ? (config.sshPassword || null) : null,
    privateKey: main.privateKey,
    passphrase: config.sshKeyfilePassword || null,
    bastionHost: bastion?.host ?? null,
    bastionPort: bastion?.port ?? null,
    bastionUser: bastion?.user ?? null,
    bastionPassword: bastion && config.sshBastionMode === "userpass" ? (config.sshBastionPassword || null) : null,
    bastionPrivateKey: bastion?.privateKey ?? null,
    bastionPassphrase: bastion ? (config.sshBastionKeyfilePassword || null) : null,
    bastionMode: bastion ? config.sshBastionMode : null,
    keepaliveInterval: Number(config.sshKeepaliveInterval) || undefined,
    useAgent: config.sshMode === "agent",
  };

  if (config.sshMode === "agent") {
    ssh.identityFiles = main.identityFiles;
    ssh.identitiesOnly = main.identitiesOnly;
  }

  if (bastion && config.sshBastionMode === "agent") {
    ssh.bastionIdentityFiles = bastion.identityFiles;
    ssh.bastionIdentitiesOnly = bastion.identitiesOnly;
  }

  return { ssh, warnings: [...main.warnings, ...(bastion?.warnings ?? [])] };
}

function runtimeExtensionsFor(config: IConnection, settings?: IGroupedUserSettings): string[] {
  if (config.connectionType !== "sqlite") return [];
  const value = settingValue<unknown>(settings, "sqliteExtensionFile");
  if (Array.isArray(value)) return value.filter((v) => _.isString(v) && v.length > 0);
  if (_.isString(value) && value.length > 0) return [value];
  return [];
}

export const ConnectionProvider = {
  /** Build a server for a saved/used connection. */
  for(config: IConnection, osUser?: string, settings?: IGroupedUserSettings): IDbConnectionPublicServer {
    return createServer(ConnectionProvider.convertConfig(config, osUser, settings));
  },

  /** Translate what the connection form stores into what the drivers need. */
  convertConfig(config: IConnection, osUser?: string, settings?: IGroupedUserSettings): IDbConnectionServerConfig {
    let ssh: IDbConnectionServerSSHConfig = null;
    let sshConfigWarnings: string[] = [];

    if (config.sshEnabled) {
      const built = buildSshConfig(config);
      ssh = built.ssh;
      sshConfigWarnings = _.uniq(built.warnings);
    }

    const instantClientLocation = settingValue<string>(settings, "oracleInstantClient");
    const oracleConfigLocation = settingValue<string>(settings, "oracleConfigLocation");

    const result: IDbConnectionServerConfig = {
      client: config.connectionType,
      url: config.url || undefined,
      host: trimmed(config.host) ?? undefined,
      port: _.isNil(config.port) ? null : Number(config.port),
      domain: config.domain || null,
      serviceName: config.serviceName || undefined,
      socketPath: config.socketPath || null,
      socketPathEnabled: !!config.socketPathEnabled,
      user: config.username || null,
      osUser: osUser || null,
      password: config.password || null,
      ssh,
      sslCaFile: config.sslCaFile || null,
      sslCertFile: config.sslCertFile || null,
      sslKeyFile: config.sslKeyFile || null,
      sslRejectUnauthorized: !!config.sslRejectUnauthorized,
      ssl: !!config.ssl,
      readOnlyMode: !!config.readOnlyMode,
      trustServerCertificate: config.trustServerCertificate,
      windowsAuthEnabled: config.windowsAuthEnabled,
      sqlServerOptions: config.sqlServerOptions,
      instantClientLocation: _.isString(instantClientLocation) && instantClientLocation ? instantClientLocation : undefined,
      oracleConfigLocation: _.isString(oracleConfigLocation) && oracleConfigLocation ? oracleConfigLocation : undefined,
      options: config.options,
      redshiftOptions: config.redshiftOptions,
      iamAuthOptions: config.iamAuthOptions,
      cassandraOptions: config.cassandraOptions,
      bigQueryOptions: config.bigQueryOptions,
      azureAuthOptions: config.azureAuthOptions,
      authId: config.authId,
      libsqlOptions: config.libsqlOptions,
      sqlAnywhereOptions: config.sqlAnywhereOptions,
      surrealDbOptions: config.surrealDbOptions,
      dynamoDbOptions: config.dynamoDbOptions,
      snowflakeOptions: config.snowflakeOptions,
      runtimeExtensions: runtimeExtensionsFor(config, settings),
      sshConfigWarnings,
    };

    return result;
  },
};

export default ConnectionProvider;

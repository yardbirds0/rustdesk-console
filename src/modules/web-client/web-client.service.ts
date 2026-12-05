import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { GeneralSettingsService } from '../settings/services/general-settings.service';
import {
  resolveWebClientSettings,
  WebClientSettingsService,
  type ActiveWebClientSettings,
  type ValidatedWebClientConfig,
} from './web-client-settings.service';

export type WebClientConfiguration =
  | { enabled: false }
  | {
      enabled: true;
      serverPublicKey: string;
      gatewayPath: '/api/web-client/socket';
    };

type WebClientState =
  | { kind: 'disabled' }
  | { kind: 'invalid' }
  | {
      kind: 'enabled';
      config: ValidatedWebClientConfig;
      allowedOriginsSet: ReadonlySet<string>;
    };

// Reads the persisted web client configuration into an in-memory snapshot so
// the WebSocket gateway and session service keep their synchronous contract.
// The snapshot is refreshed at startup, after every web-client settings update,
// and whenever general settings change (for site.frontendUrl origin fallback);
// a database error keeps the previous snapshot instead of degrading service.
@Injectable()
export class WebClientService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebClientService.name);
  private state: WebClientState = { kind: 'disabled' };
  private unsubscribeGeneral?: () => void;
  private inFlightRefresh?: Promise<void>;
  private refreshPending = false;

  constructor(
    private readonly settings: WebClientSettingsService,
    @Optional()
    private readonly generalSettings?: GeneralSettingsService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.unsubscribeGeneral?.();
    this.unsubscribeGeneral = this.generalSettings?.onSettingsUpdated(
      (changedKeys) => {
        if (changedKeys && !changedKeys.includes('site')) return;
        return this.refresh();
      },
    );
    await this.refresh();
  }

  onModuleDestroy(): void {
    this.unsubscribeGeneral?.();
    this.unsubscribeGeneral = undefined;
  }

  async refresh(): Promise<void> {
    if (this.inFlightRefresh) {
      this.refreshPending = true;
      return this.inFlightRefresh;
    }
    const run = (async () => {
      do {
        this.refreshPending = false;
        await this.runSingleRefresh();
      } while (this.refreshPending);
    })();
    this.inFlightRefresh = run;
    try {
      await run;
    } finally {
      if (this.inFlightRefresh === run) {
        this.inFlightRefresh = undefined;
      }
    }
  }

  private async runSingleRefresh(): Promise<void> {
    let settings: ActiveWebClientSettings;
    try {
      settings = await this.settings.getActiveConfig();
    } catch (error) {
      this.logger.warn(`Unable to load web client settings: ${String(error)}`);
      return;
    }
    if (!settings.enabled) {
      this.state = { kind: 'disabled' };
      return;
    }
    try {
      const config = resolveWebClientSettings(
        settings,
        settings.fallbackSiteFrontendUrl,
      );
      if (config) {
        this.state = {
          kind: 'enabled',
          config,
          allowedOriginsSet: new Set(config.allowedOrigins),
        };
      } else {
        this.state = { kind: 'disabled' };
      }
    } catch {
      this.state = { kind: 'invalid' };
    }
  }

  getConfiguration(): WebClientConfiguration {
    if (this.state.kind === 'invalid') return this.unavailable();
    if (this.state.kind === 'disabled') return { enabled: false };
    return {
      enabled: true,
      serverPublicKey: this.state.config.serverPublicKey,
      gatewayPath: '/api/web-client/socket',
    };
  }

  getAllowedOrigins(): ReadonlySet<string> {
    this.requireConfiguration();
    if (this.state.kind !== 'enabled') return this.unavailable();
    return this.state.allowedOriginsSet;
  }

  isOriginAllowed(origin: string | undefined): boolean {
    return (
      this.state.kind === 'enabled' &&
      typeof origin === 'string' &&
      this.state.allowedOriginsSet.has(origin)
    );
  }

  getUpstream(phase: 'rendezvous' | 'relay'): string {
    this.requireConfiguration();
    if (this.state.kind !== 'enabled') return this.unavailable();
    const { config } = this.state;
    return phase === 'rendezvous' ? config.idServerUrl : config.relayServerUrl;
  }

  requireConfiguration(): Extract<WebClientConfiguration, { enabled: true }> {
    const configuration = this.getConfiguration();
    if (!configuration.enabled) return this.unavailable();
    return configuration;
  }

  private unavailable(): never {
    throw new ServiceUnavailableException(
      'Web client configuration is unavailable',
    );
  }
}

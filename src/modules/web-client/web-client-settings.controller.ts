import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AdminGuard } from '../../common/guards/admin.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ConsoleAuditAction } from '../rbac/decorators/console-audit-action.decorator';
import {
  ProbeWebClientSettingsDto,
  UpdateWebClientSettingsDto,
} from './dto/web-client-settings.dto';
import { WebClientProbeService } from './web-client-probe.service';
import { WebClientSettingsService } from './web-client-settings.service';
import { WebClientService } from './web-client.service';

/**
 * Web client settings controller
 *
 * Number of endpoints: 3
 * - GET /api/settings/web-client - Get web client configuration
 * - PUT /api/settings/web-client - Create or update web client configuration (Upsert)
 * - POST /api/settings/web-client/probe - Probe connectivity and issue a single-use gateway WS probe ticket
 *
 * All endpoints require administrator permission
 */
@UseGuards(AdminGuard)
@Controller('settings/web-client')
export class WebClientSettingsController {
  constructor(
    private readonly settings: WebClientSettingsService,
    private readonly webClient: WebClientService,
    private readonly probeService: WebClientProbeService,
  ) {}

  /**
   * Get web client configuration
   * Returns 404 if the configuration does not exist
   */
  @Get()
  getSettings() {
    return this.settings.getSettings();
  }

  /**
   * Create or update web client configuration (Upsert semantics)
   * The merged configuration must be valid when enabled
   */
  @Put()
  @ConsoleAuditAction('settings.web_client.update')
  @HttpCode(HttpStatus.OK)
  async updateSettings(@Body() dto: UpdateWebClientSettingsDto) {
    const result = await this.settings.updateSettings(dto);
    this.webClient.applySnapshot({
      enabled: result.enabled,
      idServerUrl: result.idServerUrl || undefined,
      relayServerUrl: result.relayServerUrl || undefined,
      serverPublicKey: result.serverPublicKey || undefined,
      allowedOrigin: result.allowedOrigin || undefined,
      idUpstreamUrl: result.idUpstreamUrl || undefined,
      relayUpstreamUrl: result.relayUpstreamUrl || undefined,
      fallbackSiteFrontendUrl: result.siteFrontendOrigin || undefined,
    });
    return result;
  }

  /**
   * Probe draft or stored web client configuration connectivity.
   * Performs real WebSocket handshakes against hbbs/hbbr and issues a
   * short-lived single-use gateway probe ticket for reverse-proxy verification.
   */
  @Post('probe')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Header('Cache-Control', 'no-store')
  @ConsoleAuditAction('settings.web_client.probe', { includeBody: false })
  @HttpCode(HttpStatus.OK)
  probeSettings(
    @Body() dto: ProbeWebClientSettingsDto,
    @CurrentUser('id') actorGuid?: string,
  ) {
    return this.probeService.probe(dto, actorGuid);
  }
}

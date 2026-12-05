import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

const MAX_SETTING_FIELD_LENGTH = 2048;

/**
 * Update web client settings DTO
 * All fields are optional; only the provided fields are updated.
 * Cross-field validation (required URLs, key, and origin when enabled) is
 * performed by WebClientSettingsService.
 */
export class UpdateWebClientSettingsDto {
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  idServerUrl?: string;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  relayServerUrl?: string;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  serverPublicKey?: string;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  allowedOrigin?: string;

  /** @deprecated Legacy upstream override; use idServerUrl directly. */
  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  idUpstreamUrl?: string;

  /** @deprecated Legacy upstream override; use relayServerUrl directly. */
  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  relayUpstreamUrl?: string;
}

/**
 * Admin connectivity probe request DTO.
 * Any provided fields override the stored settings for this probe only,
 * letting administrators test draft settings before saving.
 */
export class ProbeWebClientSettingsDto {
  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  idServerUrl?: string;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  relayServerUrl?: string;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  serverPublicKey?: string;

  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  allowedOrigin?: string;

  /** @deprecated Legacy upstream override; use idServerUrl directly. */
  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  idUpstreamUrl?: string;

  /** @deprecated Legacy upstream override; use relayServerUrl directly. */
  @IsString()
  @MaxLength(MAX_SETTING_FIELD_LENGTH)
  @IsOptional()
  relayUpstreamUrl?: string;

  /** When true, also auto-detect local/co-located hbbs/hbbr and id_ed25519.pub. */
  @IsBoolean()
  @IsOptional()
  discoverLocal?: boolean;

  /** Optional Console device UUID to inspect multi-factor target readiness. */
  @IsString()
  @MaxLength(128)
  @IsOptional()
  deviceUuid?: string;
}

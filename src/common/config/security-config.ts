import * as crypto from 'crypto';
import { Logger } from '@nestjs/common';

const logger = new Logger('SecurityConfig');

const DEV_JWT_ACCESS_FALLBACK =
  'openboutik_jwt_access_super_secret_local_dev_key_2026';
const DEV_JWT_REFRESH_FALLBACK =
  'openboutik_jwt_refresh_super_secret_local_dev_key_2026';
const DEV_STORAGE_SIGNING_FALLBACK = 'openboutik-storage-secret-key-2026';

export const DEV_PAYMENT_WEBHOOK_FALLBACK = 'whsec_openboutik_dev_secret';
export const DEV_WAVE_WEBHOOK_FALLBACK = 'whsec_sample_wave_dev_secret';
export const DEV_OM_WEBHOOK_FALLBACK = 'om_webhook_sample_secret';

const KNOWN_DEV_SECRETS = new Set<string>([
  DEV_JWT_ACCESS_FALLBACK,
  DEV_JWT_REFRESH_FALLBACK,
  DEV_STORAGE_SIGNING_FALLBACK,
  DEV_PAYMENT_WEBHOOK_FALLBACK,
  DEV_WAVE_WEBHOOK_FALLBACK,
  DEV_OM_WEBHOOK_FALLBACK,
]);

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function getJwtAccessSecret(): string {
  const secret =
    process.env.JWT_ACCESS_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (secret) {
    if (isProduction() && KNOWN_DEV_SECRETS.has(secret)) {
      throw new Error(
        'FATAL SECURITY: JWT_ACCESS_SECRET utilise une clé de développement par défaut en production.',
      );
    }
    return secret;
  }
  if (isProduction()) {
    throw new Error(
      'FATAL SECURITY: Variable d’environnement JWT_ACCESS_SECRET manquante en production.',
    );
  }
  return DEV_JWT_ACCESS_FALLBACK;
}

export function getJwtRefreshSecret(): string {
  const secret = process.env.JWT_REFRESH_SECRET?.trim();
  if (secret) {
    if (isProduction() && KNOWN_DEV_SECRETS.has(secret)) {
      throw new Error(
        'FATAL SECURITY: JWT_REFRESH_SECRET utilise une clé de développement par défaut en production.',
      );
    }
    return secret;
  }
  if (isProduction()) {
    throw new Error(
      'FATAL SECURITY: Variable d’environnement JWT_REFRESH_SECRET manquante en production.',
    );
  }
  return DEV_JWT_REFRESH_FALLBACK;
}

export function getStorageSigningSecret(): string {
  const secret =
    process.env.STORAGE_SIGNING_SECRET?.trim() ||
    process.env.JWT_ACCESS_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim();
  if (secret) {
    if (isProduction() && KNOWN_DEV_SECRETS.has(secret)) {
      throw new Error(
        'FATAL SECURITY: STORAGE_SIGNING_SECRET utilise une clé de développement par défaut en production.',
      );
    }
    return secret;
  }
  if (isProduction()) {
    throw new Error(
      'FATAL SECURITY: Variable d’environnement STORAGE_SIGNING_SECRET (ou JWT_ACCESS_SECRET) manquante en production.',
    );
  }
  return DEV_STORAGE_SIGNING_FALLBACK;
}

/**
 * Retourne le secret webhook d'un opérateur.
 * En production : retourne null si absent (fail-closed) ou si clé dev détectée.
 */
export function getWebhookSecret(
  envKeys: string[],
  devFallback: string,
): string | null {
  for (const key of envKeys) {
    const val = process.env[key]?.trim();
    if (val) {
      if (isProduction() && KNOWN_DEV_SECRETS.has(val)) {
        logger.error(
          `[SECURITY] La variable ${key} utilise un secret de développement connu en production — rejet fail-closed.`,
        );
        return null;
      }
      return val;
    }
  }
  if (isProduction()) {
    return null;
  }
  return devFallback;
}

/**
 * Comparaison cryptographique en temps constant sans fuite de longueur (SHA-256 + timingSafeEqual).
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Validation Fail-Fast au démarrage de l'application en production.
 */
export function validateProductionEnvironment(): void {
  if (!isProduction()) {
    return;
  }

  const missing: string[] = [];
  if (!process.env.DATABASE_URL?.trim()) {
    missing.push('DATABASE_URL');
  }

  const accessSecret =
    process.env.JWT_ACCESS_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (!accessSecret) {
    missing.push('JWT_ACCESS_SECRET');
  }

  const refreshSecret = process.env.JWT_REFRESH_SECRET?.trim();
  if (!refreshSecret) {
    missing.push('JWT_REFRESH_SECRET');
  }

  if (missing.length > 0) {
    throw new Error(
      `FATAL SECURITY (Fail-Fast): Variables d'environnement critiques manquantes en production : ${missing.join(', ')}`,
    );
  }

  if (
    KNOWN_DEV_SECRETS.has(accessSecret!) ||
    KNOWN_DEV_SECRETS.has(refreshSecret!)
  ) {
    throw new Error(
      'FATAL SECURITY (Fail-Fast): Les secrets JWT de développement par défaut sont interdits en production.',
    );
  }

  if (accessSecret!.length < 32 || refreshSecret!.length < 32) {
    logger.warn(
      '⚠️ [SECURITY] JWT_ACCESS_SECRET ou JWT_REFRESH_SECRET fait moins de 32 caractères. Recommandation : utiliser au moins 64 caractères aléatoires.',
    );
  }

  const hasAnyWebhookSecret = Boolean(
    process.env.WAVE_WEBHOOK_SECRET?.trim() ||
      process.env.ORANGE_MONEY_WEBHOOK_SECRET?.trim() ||
      process.env.FREE_MONEY_WEBHOOK_SECRET?.trim() ||
      process.env.PAYMENT_WEBHOOK_SECRET?.trim(),
  );
  if (!hasAnyWebhookSecret) {
    logger.warn(
      '⚠️ [SECURITY] Aucun secret Webhook Mobile Money configuré en production. Les webhooks seront rejetés en mode fail-closed (401).',
    );
  }
}

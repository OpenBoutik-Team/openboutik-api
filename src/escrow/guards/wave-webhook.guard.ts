import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import * as crypto from 'crypto';
import {
  DEV_WAVE_WEBHOOK_FALLBACK,
  getWebhookSecret,
  isProduction,
  timingSafeStringEqual,
} from '../../common/config/security-config';

interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody?: Buffer;
  body: unknown;
}

@Injectable()
export class WaveWebhookGuard implements CanActivate {
  private readonly logger = new Logger(WaveWebhookGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<WebhookRequest>();
    const rawSigHeader = request.headers['x-wave-signature'];
    const signature = Array.isArray(rawSigHeader)
      ? rawSigHeader[0]
      : rawSigHeader;
    const secret = getWebhookSecret(
      ['WAVE_WEBHOOK_SECRET'],
      DEV_WAVE_WEBHOOK_FALLBACK,
    );

    if (isProduction() && !secret) {
      this.logger.error(
        'Rejet Webhook Wave en production : WAVE_WEBHOOK_SECRET non configuré (fail-closed)',
      );
      throw new UnauthorizedException(
        'Webhook Wave non configuré en production',
      );
    }

    if (!signature) {
      if (isProduction()) {
        this.logger.error(
          'Rejet Webhook Wave en production : En-tête X-Wave-Signature manquant',
        );
        throw new UnauthorizedException(
          'En-tête de signature Wave obligatoire en production',
        );
      }
      this.logger.warn(
        '⚠️ [SANDBOX/DEV] Webhook Wave reçu sans signature HMAC — accepté pour tests locaux',
      );
      return true;
    }

    try {
      const payloadBuffer =
        request.rawBody instanceof Buffer
          ? request.rawBody
          : Buffer.from(
              typeof request.body === 'string'
                ? request.body
                : JSON.stringify(request.body ?? {}),
              'utf8',
            );

      const computedSignature = crypto
        .createHmac('sha256', secret!)
        .update(payloadBuffer)
        .digest('hex');

      if (!timingSafeStringEqual(signature, computedSignature)) {
        this.logger.error('Signature Wave invalide détectée');
        throw new UnauthorizedException(
          'Signature cryptographique Wave invalide',
        );
      }

      return true;
    } catch (err: unknown) {
      if (err instanceof UnauthorizedException) {
        throw err;
      }
      this.logger.error('Erreur lors du calcul de la signature Wave', err);
      throw new UnauthorizedException(
        'Échec de vérification de la signature du webhook Wave',
      );
    }
  }
}

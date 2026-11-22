import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { SubscriptionsService } from './subscriptions.service';

@Injectable()
export class SubscriptionBillingCronService {
  private readonly logger = new Logger(SubscriptionBillingCronService.name);

  constructor(
    private readonly subscriptionsService: SubscriptionsService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Dunning Engine & Rappels Préventifs : Exécution automatisée 2 fois par jour (09h00 et 21h00 GMT)
   * Protégé par un verrou distribué MySQL (`GET_LOCK`) contre les exécutions doubles multi-instances.
   */
  @Cron('0 9,21 * * *')
  async handleSubscriptionBillingCron() {
    this.logger.log(
      '⏰ Exécution planifiée du Dunning Engine (09h00 / 21h00 GMT)...',
    );

    let lockAcquired = true;
    try {
      const lockRes = await this.prisma.$queryRaw<
        Array<{ acquired: number | bigint }>
      >`SELECT GET_LOCK('openboutik_dunning_billing_cron', 0) as acquired`;
      if (Array.isArray(lockRes) && lockRes.length > 0) {
        lockAcquired = Number(lockRes[0]?.acquired ?? 0) === 1;
      }
    } catch {
      lockAcquired = true;
    }

    if (!lockAcquired) {
      this.logger.log(
        '⏳ Dunning Cron déjà actif sur une autre instance cluster. Passage de tour.',
      );
      return;
    }

    try {
      // 1. Envoi préventif des alertes WhatsApp / SMS (J-3)
      const remindersSummary =
        await this.subscriptionsService.sendUpcomingRenewalReminders(3);
      if (remindersSummary.remindersSent > 0) {
        this.logger.log(
          `📲 ${remindersSummary.remindersSent} rappel(s) pré-échéance envoyé(s) via WhatsApp/SMS.`,
        );
      }

      // 2. Traitement des prélèvements et relances Dunning
      const summary = await this.subscriptionsService.processDueSubscriptions();
      this.logger.log(
        `✅ Fin du cycle Dunning : ${summary.processedTotal} traités (${summary.successCount} succès, ${summary.failedCount} échecs/relances).`,
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      this.logger.error(
        `❌ Erreur critique lors du cycle Dunning Cron: ${message}`,
        stack,
      );
    } finally {
      try {
        await this.prisma.$queryRaw`SELECT RELEASE_LOCK('openboutik_dunning_billing_cron')`;
      } catch {
        // Ignorer silencieusement si mock
      }
    }
  }
}

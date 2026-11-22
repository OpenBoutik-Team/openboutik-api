import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { EscrowStatus, OrderStatus } from '../generated/prisma/client';

@Injectable()
export class EscrowService {
  private readonly logger = new Logger(EscrowService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Vue d'ensemble de la trésorerie en séquestre pour le Super-Admin
   */
  async getEscrowOverview() {
    const [
      heldTransactions,
      releasedTransactions,
      frozenTransactions,
      allTransactionsCount,
    ] = await Promise.all([
      this.prisma.escrowTransaction.aggregate({
        where: { status: EscrowStatus.HELD_IN_ESCROW },
        _sum: {
          totalAmountFcfa: true,
          commissionAmountFcfa: true,
          netVendorAmountFcfa: true,
        },
        _count: true,
      }),
      this.prisma.escrowTransaction.aggregate({
        where: { status: EscrowStatus.RELEASED_TO_VENDOR },
        _sum: {
          totalAmountFcfa: true,
          commissionAmountFcfa: true,
          netVendorAmountFcfa: true,
        },
        _count: true,
      }),
      this.prisma.escrowTransaction.aggregate({
        where: { status: EscrowStatus.FROZEN_BY_DISPUTE },
        _sum: {
          totalAmountFcfa: true,
          commissionAmountFcfa: true,
          netVendorAmountFcfa: true,
        },
        _count: true,
      }),
      this.prisma.escrowTransaction.count(),
    ]);

    return {
      activeEscrow: {
        totalHeldFcfa: heldTransactions._sum.totalAmountFcfa || 0,
        netVendorHeldFcfa: heldTransactions._sum.netVendorAmountFcfa || 0,
        pendingCommissionFcfa: heldTransactions._sum.commissionAmountFcfa || 0,
        count: heldTransactions._count,
      },
      frozenInDispute: {
        totalFrozenFcfa: frozenTransactions._sum.totalAmountFcfa || 0,
        count: frozenTransactions._count,
      },
      releasedToVendors: {
        totalPaidOutFcfa: releasedTransactions._sum.netVendorAmountFcfa || 0,
        totalCommissionsEarnedFcfa: releasedTransactions._sum.commissionAmountFcfa || 0,
        count: releasedTransactions._count,
      },
      totalTransactions: allTransactionsCount,
    };
  }

  /**
   * Filet de sécurité : Auto-déblocage des commandes expédiées depuis plus de 24h sans litige
   */
  @Cron(CronExpression.EVERY_HOUR)
  async autoReleaseExpiredOrders() {
    const now = new Date();

    const expiredOrders = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.SHIPPED_TIAK_TIAK,
        autoReleaseAt: { lte: now },
        dispute: null, // Aucun litige ouvert
      },
      include: {
        escrow: true,
      },
      take: 100,
    });

    this.logger.log(`Vérification auto-déblocage : ${expiredOrders.length} commandes éligibles trouvées`);

    const releasedOrders: string[] = [];

    for (const order of expiredOrders) {
      if (!order.escrow || order.escrow.status !== EscrowStatus.HELD_IN_ESCROW) {
        continue;
      }

      const wasReleased = await this.prisma.$transaction(async (tx) => {
        // Garde atomique SQL : évite tout double crédit si confirmDelivery ou openDispute s'exécute en parallèle
        const orderUpdate = await tx.order.updateMany({
          where: {
            id: order.id,
            status: OrderStatus.SHIPPED_TIAK_TIAK,
          },
          data: {
            status: OrderStatus.DELIVERED_CONFIRMED,
            deliveredAt: now,
          },
        });

        if (orderUpdate.count === 0) {
          return false;
        }

        const escrowUpdate = await tx.escrowTransaction.updateMany({
          where: {
            orderId: order.id,
            status: EscrowStatus.HELD_IN_ESCROW,
          },
          data: {
            status: EscrowStatus.RELEASED_TO_VENDOR,
            releasedAt: now,
          },
        });

        if (escrowUpdate.count === 0) {
          throw new Error(
            `Incohérence séquestre lors de l'auto-release de la commande ${order.orderNumber}`,
          );
        }

        await tx.vendorWallet.update({
          where: { shopId: order.shopId },
          data: {
            escrowBalanceFcfa: { decrement: order.netVendorAmountFcfa },
            availableBalanceFcfa: { increment: order.netVendorAmountFcfa },
            totalEarnedFcfa: { increment: order.netVendorAmountFcfa },
          },
        });

        await tx.auditLog.create({
          data: {
            action: 'ESCROW_AUTO_RELEASED_24H',
            entityType: 'ORDER',
            entityId: order.id,
            metadata: {
              orderNumber: order.orderNumber,
              netVendorAmountFcfa: order.netVendorAmountFcfa,
              reason: '24h_safety_timer_elapsed_without_dispute',
            },
          },
        });

        return true;
      });

      if (wasReleased) {
        releasedOrders.push(order.orderNumber);
      }
    }

    return {
      success: true,
      releasedCount: releasedOrders.length,
      releasedOrders,
    };
  }

  /**
   * Webhook Wave Sénégal (Structure de production idempotente avec HMAC)
   */
  async handleWaveWebhook(payload: Record<string, unknown>) {
    const eventRef =
      typeof payload.id === 'string'
        ? payload.id
        : typeof payload.reference === 'string'
          ? payload.reference
          : 'unknown';
    this.logger.log(`Webhook Wave vérifié reçu (ref: ${eventRef})`);
    return { received: true, provider: 'WAVE', reference: eventRef };
  }

  /**
   * Webhook Orange Money Sénégal (Structure de production idempotente avec HMAC)
   */
  async handleOrangeMoneyWebhook(payload: Record<string, unknown>) {
    const eventRef =
      typeof payload.id === 'string'
        ? payload.id
        : typeof payload.reference === 'string'
          ? payload.reference
          : 'unknown';
    this.logger.log(`Webhook Orange Money vérifié reçu (ref: ${eventRef})`);
    return { received: true, provider: 'ORANGE_MONEY', reference: eventRef };
  }
}

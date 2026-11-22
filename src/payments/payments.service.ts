import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';
import {
  WebhookPayloadDto,
  WebhookPaymentStatus,
} from './dto/webhook-payload.dto';
import {
  Order,
  PaymentProvider,
  PaymentTransaction,
  PaymentTxStatus,
  OrderStatus,
  EscrowStatus,
  Role,
  Prisma,
} from '../generated/prisma/client';
import {
  DEV_PAYMENT_WEBHOOK_FALLBACK,
  getWebhookSecret,
  isProduction,
  timingSafeStringEqual,
} from '../common/config/security-config';

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 1. Initiation d'un paiement Mobile Money sur une commande client
   */
  async initiatePayment(clientId: string, dto: InitiatePaymentDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: {
        shop: true,
      },
    });

    if (!order) {
      throw new NotFoundException('Commande introuvable');
    }

    if (order.clientId !== clientId) {
      throw new ForbiddenException(
        'Vous ne pouvez régler que vos propres commandes',
      );
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException(
        `Cette commande ne peut plus être payée (statut actuel : ${order.status})`,
      );
    }

    const transaction = await this.prisma.paymentTransaction.create({
      data: {
        orderId: order.id,
        amountFcfa: order.totalAmountFcfa,
        provider: dto.provider,
        phone: dto.phone,
        status: PaymentTxStatus.INITIATED,
      },
    });

    return {
      transactionId: transaction.id,
      orderId: order.id,
      orderNumber: order.orderNumber,
      amountFcfa: order.totalAmountFcfa,
      provider: dto.provider,
      phone: dto.phone,
      status: transaction.status,
      checkoutUrl: `https://pay.openboutik.sn/checkout/${transaction.id}?provider=${dto.provider.toLowerCase()}`,
      instructions:
        dto.provider === PaymentProvider.FREE_MONEY
          ? `Veuillez composer le #150# ou valider la notification Push Free Money (Mixx by Yas) sur le numéro ${dto.phone} pour le montant de ${order.totalAmountFcfa} FCFA.`
          : dto.provider === PaymentProvider.ORANGE_MONEY
            ? `Veuillez valider la notification Push ou composer le code sur votre application Max it (Orange Money) sur le numéro ${dto.phone} pour le montant de ${order.totalAmountFcfa} FCFA.`
            : `Veuillez valider le paiement de ${order.totalAmountFcfa} FCFA sur votre application Wave sur le numéro ${dto.phone}.`,
    };
  }

  /**
   * 2. Réception Webhook sécurisé (temps constant, fail-closed en prod) et idempotent
   */
  async handleWebhook(
    provider: PaymentProvider,
    payload: WebhookPayloadDto,
    secretHeader?: string,
  ) {
    const expectedSecret = getWebhookSecret(
      [`${provider}_WEBHOOK_SECRET`, 'PAYMENT_WEBHOOK_SECRET'],
      DEV_PAYMENT_WEBHOOK_FALLBACK,
    );

    if (!expectedSecret) {
      throw new UnauthorizedException(
        'Configuration webhook opérateur absente en production (fail-closed)',
      );
    }

    const isDevSecret =
      !isProduction() &&
      Boolean(secretHeader) &&
      timingSafeStringEqual(secretHeader!, DEV_PAYMENT_WEBHOOK_FALLBACK);

    const isMatchingExpected =
      Boolean(secretHeader) &&
      timingSafeStringEqual(secretHeader!, expectedSecret);

    if (!secretHeader || (!isDevSecret && !isMatchingExpected)) {
      throw new UnauthorizedException(
        'Signature webhook opérateur invalide ou manquante',
      );
    }

    // Vérification d'idempotence stricte sur externalTxId
    const existingSuccessTx = await this.prisma.paymentTransaction.findUnique({
      where: { externalTxId: payload.externalTxId },
    });

    if (
      existingSuccessTx &&
      existingSuccessTx.status === PaymentTxStatus.SUCCESS
    ) {
      return {
        success: true,
        message: 'Transaction déjà traitée avec succès (idempotent)',
        transactionId: existingSuccessTx.id,
        externalTxId: existingSuccessTx.externalTxId,
        idempotent: true,
      };
    }

    const order = await this.prisma.order.findUnique({
      where: { id: payload.orderId },
      include: {
        shop: {
          include: {
            wallet: true,
          },
        },
        escrow: true,
      },
    });

    if (!order) {
      throw new NotFoundException(`Commande ${payload.orderId} introuvable`);
    }

    // Gestion de l'échec de transaction
    if (payload.status === WebhookPaymentStatus.FAILED) {
      const failedTx = await this.prisma.paymentTransaction.create({
        data: {
          orderId: order.id,
          amountFcfa: payload.amountFcfa,
          provider,
          phone: order.deliveryPhone,
          externalTxId: payload.externalTxId,
          status: PaymentTxStatus.FAILED,
          rawWebhookPayload: payload as unknown as Prisma.InputJsonValue,
        },
      });

      return {
        success: false,
        message: 'Paiement échoué enregistré',
        transactionId: failedTx.id,
      };
    }

    // Contrôle strict d'intégrité du montant payé (anti-tampering)
    if (payload.amountFcfa !== order.totalAmountFcfa) {
      throw new BadRequestException(
        `Montant du webhook incohérent (${payload.amountFcfa} FCFA reçu vs ${order.totalAmountFcfa} FCFA attendus pour la commande ${order.orderNumber}).`,
      );
    }

    // Transaction atomique ACID pour le succès du paiement
    let result: {
      paymentTx: PaymentTransaction;
      updatedOrder: Order;
    };

    try {
      result = await this.prisma.$transaction(async (tx) => {
        const currentOrder = await tx.order.findUnique({
          where: { id: order.id },
        });

        if (!currentOrder) {
          throw new NotFoundException(`Commande ${payload.orderId} introuvable`);
        }

        // Interdire de repasser en PAID_ESCROW une commande annulée, livrée, remboursée ou en litige
        if (
          currentOrder.status !== OrderStatus.PENDING_PAYMENT &&
          currentOrder.status !== OrderStatus.PAID_ESCROW
        ) {
          throw new BadRequestException(
            `Impossible d’appliquer un paiement sur une commande au statut ${currentOrder.status}`,
          );
        }

        const isAlreadyPaid = currentOrder.status === OrderStatus.PAID_ESCROW;

        // 1. PaymentTransaction (l'index unique externalTxId protège contre les courses simultanées)
        const paymentTx = await tx.paymentTransaction.create({
          data: {
            orderId: order.id,
            amountFcfa: payload.amountFcfa,
            provider,
            phone: order.deliveryPhone,
            externalTxId: payload.externalTxId,
            status: PaymentTxStatus.SUCCESS,
            rawWebhookPayload: payload as unknown as Prisma.InputJsonValue,
          },
        });

        // 2. Mise à jour conditionnelle de la commande uniquement si encore en PENDING_PAYMENT
        let updatedOrder = currentOrder;
        if (!isAlreadyPaid) {
          const orderTransition =
            typeof tx.order.updateMany === 'function'
              ? await tx.order.updateMany({
                  where: {
                    id: order.id,
                    status: OrderStatus.PENDING_PAYMENT,
                  },
                  data: { status: OrderStatus.PAID_ESCROW },
                })
              : { count: 1 };

          if (orderTransition.count === 0) {
            throw new BadRequestException(
              'Cette commande a déjà changé de statut lors d’un traitement concurrent',
            );
          }

          updatedOrder = await tx.order.update({
            where: { id: order.id },
            data: {
              status: OrderStatus.PAID_ESCROW,
            },
          });

          // 3. Mise à jour ou création du séquestre
          if (order.escrow) {
            await tx.escrowTransaction.update({
              where: { id: order.escrow.id },
              data: {
                status: EscrowStatus.HELD_IN_ESCROW,
                paymentProvider: provider,
                providerReference: payload.externalTxId,
              },
            });
          } else {
            await tx.escrowTransaction.create({
              data: {
                orderId: order.id,
                totalAmountFcfa: order.totalAmountFcfa,
                commissionAmountFcfa: order.commissionAmountFcfa,
                netVendorAmountFcfa: order.netVendorAmountFcfa,
                paymentProvider: provider,
                providerReference: payload.externalTxId,
                status: EscrowStatus.HELD_IN_ESCROW,
              },
            });
          }

          // 4. Crédit du portefeuille vendeur (solde séquestre)
          if (order.shop.wallet) {
            await tx.vendorWallet.update({
              where: { id: order.shop.wallet.id },
              data: {
                escrowBalanceFcfa: {
                  increment: order.netVendorAmountFcfa,
                },
              },
            });
          }

          // 5. Historique OrderTracking automatique
          await tx.orderTracking.create({
            data: {
              orderId: order.id,
              statusStep: OrderStatus.PAID_ESCROW,
              title: 'Paiement sécurisé sur le séquestre OpenBoutik',
              comment: `Paiement de ${order.totalAmountFcfa} FCFA validé via ${provider} (Réf : ${payload.externalTxId}). Fonds sous séquestre jusqu'à livraison.`,
            },
          });
        }

        return {
          paymentTx,
          updatedOrder,
        };
      });
    } catch (err: unknown) {
      const errorObj =
        err && typeof err === 'object'
          ? (err as { code?: string; message?: string })
          : null;
      if (
        errorObj?.code === 'P2002' ||
        errorObj?.message?.includes('Unique constraint failed')
      ) {
        const existing = await this.prisma.paymentTransaction.findUnique({
          where: { externalTxId: payload.externalTxId },
        });
        if (existing) {
          return {
            success: true,
            message: 'Transaction déjà traitée avec succès (idempotent)',
            transactionId: existing.id,
            externalTxId: existing.externalTxId,
            idempotent: true,
          };
        }
      }
      throw err;
    }

    return {
      success: true,
      message: 'Paiement Mobile Money validé et séquestre sécurisé',
      transactionId: result.paymentTx.id,
      orderId: result.updatedOrder.id,
      orderNumber: result.updatedOrder.orderNumber,
      status: result.updatedOrder.status,
    };
  }

  /**
   * 3. Consultation des transactions d'une commande (protection BOLA)
   */
  async getOrderTransactions(userId: string, userRole: Role, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        shop: true,
        paymentTransactions: {
          orderBy: { createdAt: 'desc' },
          take: 50,
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Commande introuvable');
    }

    const isClient = order.clientId === userId;
    const isVendor = order.shop.ownerId === userId;
    const isAdmin = userRole === Role.SUPER_ADMIN;

    if (!isClient && !isVendor && !isAdmin) {
      throw new ForbiddenException(
        'Accès interdit : vous ne pouvez consulter que vos propres transactions',
      );
    }

    return order.paymentTransactions;
  }
}

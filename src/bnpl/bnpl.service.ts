import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { InitBnplDto } from './dto/init-bnpl.dto';
import { SubmitKycDto } from './dto/submit-kyc.dto';
import { ReviewKycDto } from './dto/review-kyc.dto';
import {
  KycStatus,
  OrderStatus,
  EscrowStatus,
  InstallmentPlanStatus,
  InstallmentPaymentStatus,
  Role,
} from '../generated/prisma/client';
import { isProduction } from '../common/config/security-config';
import { normalizePagination } from '../common/dto/pagination-query.dto';

@Injectable()
export class BnplService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 1. Soumission des pièces d'identité KYC par l'acheteur
   */
  async submitBuyerKyc(userId: string, dto: SubmitKycDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Utilisateur introuvable.');
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        idCardNumber: dto.idCardNumber.trim(),
        idCardUrl: dto.idCardUrl.trim(),
        kycStatus: KycStatus.PENDING,
        kycSubmittedAt: new Date(),
        kycRejectionReason: null,
      },
      select: {
        id: true,
        fullName: true,
        phone: true,
        kycStatus: true,
        idCardNumber: true,
        kycSubmittedAt: true,
      },
    });

    return updated;
  }

  /**
   * 2. Examen et validation du KYC Acheteur par le Super-Admin
   */
  async reviewBuyerKyc(targetUserId: string, dto: ReviewKycDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!user) {
      throw new NotFoundException('Utilisateur introuvable.');
    }

    const updated = await this.prisma.user.update({
      where: { id: targetUserId },
      data: {
        kycStatus: dto.status,
        kycVerifiedAt: dto.status === KycStatus.VERIFIED ? new Date() : null,
        kycRejectionReason:
          dto.status === KycStatus.REJECTED ? dto.rejectionReason : null,
      },
      select: {
        id: true,
        fullName: true,
        phone: true,
        kycStatus: true,
        kycVerifiedAt: true,
        kycRejectionReason: true,
      },
    });

    return updated;
  }

  /**
   * 3. Initialiser un échéancier de paiement fractionné (BNPL 3x ou 4x)
   */
  async initInstallmentPlan(userId: string, dto: InitBnplDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Utilisateur introuvable.');
    }

    // Condition 1 : KYC Acheteur vérifié obligatoire
    if (user.kycStatus !== KycStatus.VERIFIED) {
      throw new ForbiddenException(
        'Vérification d’identité CNI requise pour le paiement en plusieurs fois (BNPL).',
      );
    }

    // Condition 2 : Aucun plan BNPL impayé en retard
    const overduePlan = await this.prisma.installmentPlan.findFirst({
      where: {
        userId,
        status: {
          in: [InstallmentPlanStatus.OVERDUE, InstallmentPlanStatus.DEFAULTED],
        },
      },
    });

    if (overduePlan) {
      throw new ForbiddenException(
        'Impossible de souscrire un nouveau plan : vous avez des échéances en retard de paiement.',
      );
    }

    // Condition 3 : Commande valide et éligible
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: {
        shop: { include: { wallet: true } },
      },
    });

    if (!order) {
      throw new NotFoundException('Commande introuvable.');
    }

    if (order.clientId !== userId) {
      throw new ForbiddenException(
        'Vous ne pouvez fractionner que vos propres commandes.',
      );
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException(
        `Cette commande ne peut plus faire l’objet d’un paiement fractionné (statut actuel : ${order.status}).`,
      );
    }

    // Condition 4 : Montant minimum panier (>= 20 000 FCFA)
    if (order.totalAmountFcfa < 20000) {
      throw new BadRequestException(
        `Le paiement en plusieurs fois n’est disponible qu’à partir de 20 000 FCFA d’achat (montant actuel : ${order.totalAmountFcfa} FCFA).`,
      );
    }

    // Vérifier si un plan existe déjà pour cette commande
    const existingPlan = await this.prisma.installmentPlan.findUnique({
      where: { orderId: order.id },
    });

    if (existingPlan) {
      throw new ConflictException(
        'Un plan de paiement fractionné existe déjà pour cette commande.',
      );
    }

    // Calcul arithmétique FCFA exact sans perte de centime
    const count = dto.installmentsCount;
    const baseAmount = Math.floor(order.totalAmountFcfa / count);
    const remainder = order.totalAmountFcfa % count;

    // Construction des échéances
    const installmentsData: {
      installmentNumber: number;
      amountFcfa: number;
      dueDate: Date;
    }[] = [];

    const now = Date.now();
    for (let i = 1; i <= count; i++) {
      // Le reste de la division entière est ajouté sur la 1ère échéance
      const amountFcfa = i === 1 ? baseAmount + remainder : baseAmount;
      const dueDate = new Date(now + (i - 1) * 30 * 24 * 60 * 60 * 1000);

      installmentsData.push({
        installmentNumber: i,
        amountFcfa,
        dueDate,
      });
    }

    // Création atomique du plan et de ses échéances
    const plan = await this.prisma.$transaction(async (tx) => {
      const createdPlan = await tx.installmentPlan.create({
        data: {
          orderId: order.id,
          userId,
          shopId: order.shopId,
          totalAmountFcfa: order.totalAmountFcfa,
          installmentsCount: count,
          paidAmountFcfa: 0,
          remainingAmountFcfa: order.totalAmountFcfa,
          status: InstallmentPlanStatus.ACTIVE,
          payments: {
            create: installmentsData.map((inst) => ({
              installmentNumber: inst.installmentNumber,
              amountFcfa: inst.amountFcfa,
              dueDate: inst.dueDate,
              status: InstallmentPaymentStatus.PENDING,
            })),
          },
        },
        include: {
          payments: {
            orderBy: { installmentNumber: 'asc' },
          },
          order: {
            select: {
              id: true,
              orderNumber: true,
              totalAmountFcfa: true,
            },
          },
        },
      });

      return createdPlan;
    });

    return plan;
  }

  /**
   * 4. Payer une échéance mensuelle (verrouillage production + garde atomique anti-double-paiement)
   */
  async payInstallment(userId: string, installmentId: string) {
    if (isProduction() && process.env.ALLOW_SANDBOX_BNPL_PAY !== 'true') {
      throw new ForbiddenException(
        'Le règlement direct simulé d’échéance BNPL est désactivé en production. Passez par une transaction Mobile Money vérifiée.',
      );
    }

    const installment = await this.prisma.installmentPayment.findUnique({
      where: { id: installmentId },
      include: {
        plan: {
          include: {
            order: {
              include: {
                shop: { include: { wallet: true } },
                escrow: true,
              },
            },
            payments: true,
          },
        },
      },
    });

    if (!installment) {
      throw new NotFoundException('Échéance de paiement introuvable.');
    }

    if (installment.plan.userId !== userId) {
      throw new ForbiddenException(
        'Vous ne pouvez régler que vos propres mensualités.',
      );
    }

    if (installment.status === InstallmentPaymentStatus.PAID) {
      throw new BadRequestException('Cette échéance a déjà été réglée.');
    }

    const { plan } = installment;
    const { order } = plan;
    const txRef = `BNPL_TX_${Date.now()}_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        // 1. Mettre à jour l'échéance en PAID avec garde SQL sur statut non payé
        const updatedInstallment = await tx.installmentPayment.update({
          where: {
            id: installment.id,
            status: { not: InstallmentPaymentStatus.PAID },
          },
          data: {
            status: InstallmentPaymentStatus.PAID,
            paidAt: new Date(),
            paymentTransactionId: txRef,
          },
        });

        // 2. Mettre à jour les montants du plan
        const newPaidAmount = plan.paidAmountFcfa + installment.amountFcfa;
        const newRemainingAmount = Math.max(
          0,
          plan.remainingAmountFcfa - installment.amountFcfa,
        );

        const isCompleted = newRemainingAmount <= 0;

        const updatedPlan = await tx.installmentPlan.update({
          where: { id: plan.id },
          data: {
            paidAmountFcfa: newPaidAmount,
            remainingAmountFcfa: newRemainingAmount,
            status: isCompleted
              ? InstallmentPlanStatus.COMPLETED
              : plan.status === InstallmentPlanStatus.OVERDUE
                ? InstallmentPlanStatus.ACTIVE
                : plan.status,
          },
          include: {
            payments: { orderBy: { installmentNumber: 'asc' } },
          },
        });

        // 3. Si c'est la 1ère échéance, valider la commande et bloquer les fonds en séquestre
        if (installment.installmentNumber === 1) {
          await tx.order.update({
            where: { id: order.id },
            data: { status: OrderStatus.PAID_ESCROW },
          });

          if (order.escrow) {
            await tx.escrowTransaction.update({
              where: { id: order.escrow.id },
              data: { status: EscrowStatus.HELD_IN_ESCROW },
            });
          } else {
            await tx.escrowTransaction.create({
              data: {
                orderId: order.id,
                totalAmountFcfa: order.totalAmountFcfa,
                commissionAmountFcfa: order.commissionAmountFcfa,
                netVendorAmountFcfa: order.netVendorAmountFcfa,
                paymentProvider: 'WAVE',
                status: EscrowStatus.HELD_IN_ESCROW,
              },
            });
          }

          if (order.shop.wallet) {
            await tx.vendorWallet.update({
              where: { id: order.shop.wallet.id },
              data: {
                escrowBalanceFcfa: { increment: order.netVendorAmountFcfa },
              },
            });
          }

          if (tx.orderTracking) {
            await tx.orderTracking.create({
              data: {
                orderId: order.id,
                statusStep: OrderStatus.PAID_ESCROW,
                title: 'Premier versement BNPL validé',
                comment: `Premier paiement de ${installment.amountFcfa} FCFA effectué. Commande passée en préparation et fonds séquestrés.`,
              },
            });
          }
        }

        return {
          installment: updatedInstallment,
          plan: updatedPlan,
        };
      });

      return result;
    } catch (err: unknown) {
      const prismaErr =
        err && typeof err === 'object' ? (err as { code?: string }) : null;
      if (prismaErr?.code === 'P2025') {
        throw new BadRequestException(
          'Cette échéance a déjà été réglée par une requête concurrente.',
        );
      }
      throw err;
    }
  }

  /**
   * 5. Consulter mes plans BNPL (Acheteur — paginé)
   */
  async getMyPlans(userId: string, page?: number, limit?: number) {
    const { skip, limit: safeLimit } = normalizePagination(page, limit, 50);
    return this.prisma.installmentPlan.findMany({
      where: { userId },
      skip,
      take: safeLimit,
      orderBy: { createdAt: 'desc' },
      include: {
        payments: { orderBy: { installmentNumber: 'asc' } },
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            totalAmountFcfa: true,
          },
        },
        shop: {
          select: {
            id: true,
            name: true,
            slug: true,
            logoUrl: true,
          },
        },
      },
    });
  }

  /**
   * 6. Consulter le détail d'un plan BNPL (Acheteur, Commerçant ou Admin — protection PII & OTP)
   */
  async getPlanById(userId: string, userRole: Role, planId: string) {
    const plan = await this.prisma.installmentPlan.findUnique({
      where: { id: planId },
      include: {
        payments: { orderBy: { installmentNumber: 'asc' } },
        order: true,
        shop: {
          select: {
            id: true,
            ownerId: true,
            name: true,
            slug: true,
            logoUrl: true,
            whatsappNumber: true,
            city: true,
            isVerified: true,
          },
        },
        user: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            kycStatus: true,
          },
        },
      },
    });

    if (!plan) {
      throw new NotFoundException('Plan de paiement fractionné introuvable.');
    }

    const isClient = plan.userId === userId;
    const isVendor = plan.shop.ownerId === userId;
    const isAdmin = userRole === Role.SUPER_ADMIN;

    if (!isClient && !isVendor && !isAdmin) {
      throw new ForbiddenException(
        'Accès refusé aux informations de ce plan BNPL.',
      );
    }

    if (userRole === Role.VENDOR && plan.order) {
      const { deliveryConfirmationCode: _otp, ...safeOrder } = plan.order;
      return {
        ...plan,
        order: safeOrder,
      };
    }

    return plan;
  }
}

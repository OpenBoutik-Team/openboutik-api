import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RequestPayoutDto } from './dto/request-payout.dto';
import { TopupWalletDto } from './dto/topup-wallet.dto';
import { Prisma, PayoutStatus, KycStatus } from '../generated/prisma/client';
import { isProduction } from '../common/config/security-config';
import { normalizePagination } from '../common/dto/pagination-query.dto';

@Injectable()
export class WalletsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Consultation du portefeuille de la boutique du marchand connecté
   */
  async getVendorWallet(ownerId: string) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      include: {
        wallet: {
          include: {
            payouts: {
              orderBy: { createdAt: 'desc' },
              take: 20,
            },
          },
        },
      },
    });

    if (!shop || !shop.wallet) {
      throw new NotFoundException('Portefeuille introuvable pour ce marchand');
    }

    return {
      shopId: shop.id,
      shopName: shop.name,
      wallet: shop.wallet,
    };
  }

  /**
   * Demande de retrait de fonds disponibles vers Wave ou Orange Money
   */
  async requestPayout(ownerId: string, dto: RequestPayoutDto) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      include: { wallet: true },
    });

    if (!shop || !shop.wallet) {
      throw new NotFoundException('Boutique ou portefeuille introuvable');
    }

    // Verrouillage de sécurité financière : KYC CNI obligatoire au retrait
    if (shop.kycStatus !== KycStatus.VERIFIED) {
      throw new ForbiddenException(
        "Retrait impossible : Votre compte marchand doit être certifié (KYC) avant tout décaissement de vos fonds. Veuillez soumettre votre pièce d'identité (CNI) dans votre espace vendeur.",
      );
    }

    if (!dto.amountFcfa || dto.amountFcfa <= 0) {
      throw new BadRequestException(
        'Le montant du retrait doit être un entier strictement supérieur à 0 FCFA',
      );
    }

    if (dto.amountFcfa > shop.wallet.availableBalanceFcfa) {
      throw new BadRequestException(
        `Solde insuffisant. Vous disposez de ${shop.wallet.availableBalanceFcfa} FCFA disponibles, mais vous avez demandé un retrait de ${dto.amountFcfa} FCFA.`,
      );
    }

    const randomHex = crypto.randomBytes(4).toString('hex').toUpperCase();
    const providerReference = `${dto.provider}_PAYOUT_${Date.now()}_${randomHex}`;

    const result = await this.prisma.$transaction(
      async (tx) => {
        // 1. Débiter immédiatement le solde disponible avec contrôle atomique anti-double-dépense
        const updatedWallet = await tx.vendorWallet.update({
          where: { id: shop.wallet!.id },
          data: {
            availableBalanceFcfa: { decrement: dto.amountFcfa },
          },
        });

        if (updatedWallet.availableBalanceFcfa < 0) {
          throw new BadRequestException(
            'Solde insuffisant lors du traitement de retrait concurrent. Le solde ne peut pas être négatif.',
          );
        }

        // 2. Créer l'enregistrement de décaissement (PENDING en prod jusqu'à confirmation opérateur, PROCESSED en sandbox)
        const payoutStatus = isProduction()
          ? PayoutStatus.PENDING
          : PayoutStatus.PROCESSED;

        const payout = await tx.walletPayout.create({
          data: {
            walletId: shop.wallet!.id,
            amountFcfa: dto.amountFcfa,
            provider: dto.provider,
            recipientPhone: dto.recipientPhone,
            status: payoutStatus,
            providerReference,
            processedAt: payoutStatus === PayoutStatus.PROCESSED ? new Date() : null,
          },
        });

        // 3. Journal d'audit immuable
        await tx.auditLog.create({
          data: {
            userId: ownerId,
            action:
              payoutStatus === PayoutStatus.PROCESSED
                ? 'WALLET_PAYOUT_PROCESSED'
                : 'WALLET_PAYOUT_PENDING',
            entityType: 'WALLET',
            entityId: shop.wallet!.id,
            metadata: {
              amountFcfa: dto.amountFcfa,
              provider: dto.provider,
              recipientPhone: dto.recipientPhone,
              providerReference,
            },
          },
        });

        return {
          payout,
          remainingBalanceFcfa: updatedWallet.availableBalanceFcfa,
        };
      },
      { maxWait: 20000, timeout: 30000 },
    );

    return result;
  }

  /**
   * Supervision globale de tous les retraits pour le Super-Admin (paginée et plafonnée)
   */
  async getAllPayouts(status?: PayoutStatus, page?: number, limit?: number) {
    const where: Prisma.WalletPayoutWhereInput = {};
    if (status) {
      where.status = status;
    }

    const { skip, limit: safeLimit } = normalizePagination(page, limit, 50);

    return this.prisma.walletPayout.findMany({
      where,
      skip,
      take: safeLimit,
      include: {
        wallet: {
          include: {
            shop: {
              select: { id: true, name: true, slug: true, ownerId: true },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Recharger le portefeuille marchand (Simulation sandbox uniquement — verrouillée en production)
   */
  async topupWallet(ownerId: string, dto: TopupWalletDto) {
    if (isProduction() && process.env.ALLOW_SANDBOX_TOPUP !== 'true') {
      throw new ForbiddenException(
        'La recharge directe simulée est désactivée en production. Utilisez une transaction Mobile Money vérifiée (Wave / Max it / Mixx by Yas).',
      );
    }

    const shop = await this.prisma.shop.findUnique({
      where: { ownerId },
      include: { wallet: true },
    });

    if (!shop || !shop.wallet) {
      throw new NotFoundException('Boutique ou portefeuille introuvable');
    }

    if (!dto.amountFcfa || dto.amountFcfa <= 0) {
      throw new BadRequestException(
        'Le montant doit être un entier strictement supérieur à 0 FCFA',
      );
    }

    const updatedWallet = await this.prisma.$transaction(
      async (tx) => {
        const wallet = await tx.vendorWallet.update({
          where: { id: shop.wallet!.id },
          data: {
            availableBalanceFcfa: { increment: dto.amountFcfa },
          },
        });

        await tx.auditLog.create({
          data: {
            userId: ownerId,
            action: 'WALLET_TOPUP',
            entityType: 'WALLET',
            entityId: shop.wallet!.id,
            metadata: {
              amountFcfa: dto.amountFcfa,
              provider: dto.provider,
              phone: dto.phone,
            },
          },
        });

        return wallet;
      },
      { maxWait: 20000, timeout: 30000 },
    );

    return {
      message: `Recharge de ${dto.amountFcfa} FCFA effectuée avec succès via ${dto.provider}.`,
      wallet: updatedWallet,
      newAvailableBalanceFcfa: updatedWallet.availableBalanceFcfa,
    };
  }
}

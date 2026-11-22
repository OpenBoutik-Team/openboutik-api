import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import {
  PLAN_PRICES_FCFA,
  SubscriptionsService,
} from './subscriptions.service';
import { SubscriptionNotificationService } from './subscription-notification.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  SubscriptionPlan,
  SubscriptionStatus,
} from '../generated/prisma/client';

describe('SubscriptionsService (Unit Tests)', () => {
  let service: SubscriptionsService;
  let mockPrismaService: {
    shop: { findUnique: jest.Mock; update: jest.Mock; findMany: jest.Mock };
    usedTrialRegistry: { findFirst: jest.Mock; create: jest.Mock };
    vendorWallet: { update: jest.Mock };
    subscriptionBillingLog: { create: jest.Mock };
    shopSponsor: { updateMany: jest.Mock };
    subscription: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    mockPrismaService = {
      shop: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn() },
      usedTrialRegistry: { findFirst: jest.fn(), create: jest.fn() },
      vendorWallet: { update: jest.fn() },
      subscriptionBillingLog: { create: jest.fn() },
      shopSponsor: { updateMany: jest.fn() },
      subscription: { create: jest.fn() },
      $transaction: jest.fn((cb) => cb(mockPrismaService)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionsService,
        SubscriptionNotificationService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<SubscriptionsService>(SubscriptionsService);
  });

  it('doit exposer les tarifs Phase 5 officiels (FREE 0 / 3%, PRO 5000 / 0%, PREMIUM 10000 / 0%)', () => {
    const plans = service.getAvailablePlans();
    expect(PLAN_PRICES_FCFA[SubscriptionPlan.FREE]).toBe(0);
    expect(PLAN_PRICES_FCFA[SubscriptionPlan.PRO]).toBe(5000);
    expect(PLAN_PRICES_FCFA[SubscriptionPlan.PREMIUM]).toBe(10000);
    expect(plans.find((p) => p.plan === SubscriptionPlan.PREMIUM)?.priceFcfa).toBe(
      10000,
    );
  });

  it('doit bloquer un second essai gratuit via UsedTrialRegistry (anti-fraude 403)', async () => {
    mockPrismaService.shop.findUnique.mockResolvedValue({
      id: 'shop-2',
      hasUsedFreeTrial: false,
      whatsappNumber: '+221771234567',
      wallet: { id: 'w-2' },
    });
    mockPrismaService.usedTrialRegistry.findFirst.mockResolvedValue({
      id: 'trial-1',
    });

    await expect(
      service.startFreeTrial('owner-2', SubscriptionPlan.PRO),
    ).rejects.toThrow(ForbiddenException);
  });

  it('reactivateSubscription doit annuler la transaction si un débit concurrent rend le Wallet négatif', async () => {
    mockPrismaService.shop.findUnique.mockResolvedValue({
      id: 'shop-1',
      slug: 'dakar-chic',
      wallet: { id: 'w-1', availableBalanceFcfa: 10000 },
    });
    // Simule un retrait concurrent ayant déjà vidé le Wallet
    mockPrismaService.vendorWallet.update.mockResolvedValue({
      id: 'w-1',
      availableBalanceFcfa: -5000,
    });

    await expect(
      service.reactivateSubscription('owner-1', SubscriptionPlan.PREMIUM),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrismaService.shop.update).not.toHaveBeenCalled();
  });

  it('attemptSubscriptionCharge doit rétrograder en FREE à la 6ème tentative échouée', async () => {
    mockPrismaService.shop.findUnique.mockResolvedValue({
      id: 'shop-1',
      name: 'Boutique Test',
      slug: 'boutique-test',
      customDomain: null,
      subscriptionPlan: SubscriptionPlan.PREMIUM,
      subscriptionStatus: SubscriptionStatus.PAST_DUE,
      billingRetryCount: 5,
      whatsappNumber: '+221771234567',
      wallet: { id: 'w-1', availableBalanceFcfa: 1000 },
      owner: { phone: '+221771234567' },
    });
    mockPrismaService.subscriptionBillingLog.create.mockResolvedValue({});
    mockPrismaService.shop.update.mockResolvedValue({
      id: 'shop-1',
      slug: 'boutique-test',
      customDomain: null,
      subscriptionPlan: SubscriptionPlan.FREE,
      subscriptionStatus: SubscriptionStatus.CANCELED_DOWNGRADED,
    });
    mockPrismaService.shopSponsor.updateMany.mockResolvedValue({ count: 2 });

    const res = await service.attemptSubscriptionCharge('shop-1');

    expect(res.success).toBe(false);
    expect(mockPrismaService.shop.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subscriptionPlan: SubscriptionPlan.FREE,
          commissionRate: 3.0,
          subdomainEnabled: false,
        }),
      }),
    );
  });
});

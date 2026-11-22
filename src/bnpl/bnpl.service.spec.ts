import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { BnplService } from './bnpl.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  InstallmentPaymentStatus,
  InstallmentPlanStatus,
  KycStatus,
  OrderStatus,
  Role,
} from '../generated/prisma/client';

describe('BnplService (Unit Tests)', () => {
  let service: BnplService;
  let mockPrismaService: {
    user: { findUnique: jest.Mock; update: jest.Mock };
    order: { findUnique: jest.Mock; update: jest.Mock };
    installmentPlan: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    installmentPayment: { findUnique: jest.Mock; update: jest.Mock };
    escrowTransaction: { create: jest.Mock; update: jest.Mock };
    vendorWallet: { update: jest.Mock };
    orderTracking: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv, NODE_ENV: 'test' };
    mockPrismaService = {
      user: { findUnique: jest.fn(), update: jest.fn() },
      order: { findUnique: jest.fn(), update: jest.fn() },
      installmentPlan: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      installmentPayment: { findUnique: jest.fn(), update: jest.fn() },
      escrowTransaction: { create: jest.fn(), update: jest.fn() },
      vendorWallet: { update: jest.fn() },
      orderTracking: { create: jest.fn() },
      $transaction: jest.fn((cb) => cb(mockPrismaService)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BnplService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<BnplService>(BnplService);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('doit bloquer initInstallmentPlan si le KYC acheteur n’est pas VERIFIED', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue({
      id: 'u-1',
      kycStatus: KycStatus.NONE,
    });

    await expect(
      service.initInstallmentPlan('u-1', {
        orderId: 'ord-1',
        installmentsCount: 3,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('doit répartir le reliquat FCFA exact sur la 1ère échéance (100001 / 4 = 25001 + 3x25000)', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue({
      id: 'u-1',
      kycStatus: KycStatus.VERIFIED,
    });
    mockPrismaService.installmentPlan.findFirst.mockResolvedValue(null);
    mockPrismaService.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      clientId: 'u-1',
      shopId: 'shop-1',
      status: OrderStatus.PENDING_PAYMENT,
      totalAmountFcfa: 100001,
    });
    mockPrismaService.installmentPlan.findUnique.mockResolvedValue(null);
    mockPrismaService.installmentPlan.create.mockImplementation(
      async ({ data }) => data,
    );

    const plan = await service.initInstallmentPlan('u-1', {
      orderId: 'ord-1',
      installmentsCount: 4,
    });

    const payments = (plan as unknown as { payments: { create: Array<{ amountFcfa: number }> } }).payments.create;
    expect(payments.map((p) => p.amountFcfa)).toEqual([25001, 25000, 25000, 25000]);
  });

  it('doit bloquer payInstallment direct en production (anti-paiement simulé)', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_SANDBOX_BNPL_PAY;

    await expect(
      service.payInstallment('u-1', 'inst-1'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('doit rejeter un paiement concurrent P2025 sur payInstallment', async () => {
    mockPrismaService.installmentPayment.findUnique.mockResolvedValue({
      id: 'inst-1',
      installmentNumber: 1,
      amountFcfa: 25001,
      status: InstallmentPaymentStatus.PENDING,
      plan: {
        id: 'plan-1',
        userId: 'u-1',
        paidAmountFcfa: 0,
        remainingAmountFcfa: 100001,
        status: InstallmentPlanStatus.ACTIVE,
        order: { id: 'ord-1', shop: { wallet: { id: 'w-1' } }, escrow: null },
      },
    });
    mockPrismaService.installmentPayment.update.mockRejectedValue({
      code: 'P2025',
    });

    await expect(
      service.payInstallment('u-1', 'inst-1'),
    ).rejects.toThrow(BadRequestException);
  });

  it('getPlanById doit masquer deliveryConfirmationCode pour le vendeur', async () => {
    mockPrismaService.installmentPlan.findUnique.mockResolvedValue({
      id: 'plan-1',
      userId: 'buyer-1',
      shop: { id: 'shop-1', ownerId: 'vendor-1' },
      order: { id: 'ord-1', deliveryConfirmationCode: '123456' },
      payments: [],
    });

    const vendorPlan = await service.getPlanById('vendor-1', Role.VENDOR, 'plan-1');
    expect(
      (vendorPlan.order as Record<string, unknown>).deliveryConfirmationCode,
    ).toBeUndefined();
  });
});

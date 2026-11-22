import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  OrderStatus,
  PaymentProvider,
  PaymentTxStatus,
  Role,
} from '../generated/prisma/client';
import { WebhookPaymentStatus } from './dto/webhook-payload.dto';
import { DEV_PAYMENT_WEBHOOK_FALLBACK } from '../common/config/security-config';

describe('PaymentsService (Unit Tests — FinTech Security)', () => {
  let service: PaymentsService;
  let mockPrismaService: {
    order: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    paymentTransaction: { findUnique: jest.Mock; create: jest.Mock };
    escrowTransaction: { create: jest.Mock; update: jest.Mock };
    vendorWallet: { update: jest.Mock };
    orderTracking: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv, NODE_ENV: 'test' };
    mockPrismaService = {
      order: {
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentTransaction: {
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      escrowTransaction: {
        create: jest.fn(),
        update: jest.fn(),
      },
      vendorWallet: {
        update: jest.fn(),
      },
      orderTracking: {
        create: jest.fn(),
      },
      $transaction: jest.fn((cb) => cb(mockPrismaService)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('doit rejeter un webhook sans secret ou avec mauvais secret (401)', async () => {
    await expect(
      service.handleWebhook(
        PaymentProvider.WAVE,
        {
          externalTxId: 'tx-1',
          orderId: 'ord-1',
          amountFcfa: 25000,
          status: WebhookPaymentStatus.SUCCESS,
        },
        'mauvais_secret',
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('doit échouer en mode fail-closed en production si le secret webhook est absent', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.WAVE_WEBHOOK_SECRET;
    delete process.env.PAYMENT_WEBHOOK_SECRET;

    await expect(
      service.handleWebhook(
        PaymentProvider.WAVE,
        {
          externalTxId: 'tx-1',
          orderId: 'ord-1',
          amountFcfa: 25000,
          status: WebhookPaymentStatus.SUCCESS,
        },
        DEV_PAYMENT_WEBHOOK_FALLBACK,
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('doit rejeter un webhook dont amountFcfa ne correspond pas au totalAmountFcfa de la commande', async () => {
    mockPrismaService.paymentTransaction.findUnique.mockResolvedValue(null);
    mockPrismaService.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      orderNumber: 'OB-2026-TEST',
      totalAmountFcfa: 50000,
      netVendorAmountFcfa: 48500,
      commissionAmountFcfa: 1500,
      deliveryPhone: '+221771234567',
      status: OrderStatus.PENDING_PAYMENT,
      shop: { wallet: { id: 'w-1' } },
      escrow: null,
    });

    await expect(
      service.handleWebhook(
        PaymentProvider.WAVE,
        {
          externalTxId: 'tx-tampered',
          orderId: 'ord-1',
          amountFcfa: 1, // Tentative de paiement falsifié à 1 FCFA
          status: WebhookPaymentStatus.SUCCESS,
        },
        DEV_PAYMENT_WEBHOOK_FALLBACK,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('doit refuser de repasser en PAID_ESCROW une commande déjà livrée ou remboursée', async () => {
    mockPrismaService.paymentTransaction.findUnique.mockResolvedValue(null);
    mockPrismaService.order.findUnique
      .mockResolvedValueOnce({
        id: 'ord-1',
        orderNumber: 'OB-2026-TEST',
        totalAmountFcfa: 50000,
        netVendorAmountFcfa: 48500,
        commissionAmountFcfa: 1500,
        deliveryPhone: '+221771234567',
        status: OrderStatus.DELIVERED_CONFIRMED,
        shop: { wallet: { id: 'w-1' } },
        escrow: null,
      })
      .mockResolvedValueOnce({
        id: 'ord-1',
        status: OrderStatus.DELIVERED_CONFIRMED,
      });

    await expect(
      service.handleWebhook(
        PaymentProvider.WAVE,
        {
          externalTxId: 'tx-replay-new-id',
          orderId: 'ord-1',
          amountFcfa: 50000,
          status: WebhookPaymentStatus.SUCCESS,
        },
        DEV_PAYMENT_WEBHOOK_FALLBACK,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrismaService.vendorWallet.update).not.toHaveBeenCalled();
  });

  it('doit retourner idempotent=true si externalTxId est déjà SUCCESS', async () => {
    mockPrismaService.paymentTransaction.findUnique.mockResolvedValue({
      id: 'ptx-1',
      externalTxId: 'tx-dup',
      status: PaymentTxStatus.SUCCESS,
    });

    const res = await service.handleWebhook(
      PaymentProvider.FREE_MONEY,
      {
        externalTxId: 'tx-dup',
        orderId: 'ord-1',
        amountFcfa: 25000,
        status: WebhookPaymentStatus.SUCCESS,
      },
      DEV_PAYMENT_WEBHOOK_FALLBACK,
    );

    expect(res.idempotent).toBe(true);
    expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
  });

  it('doit appliquer BOLA strict sur getOrderTransactions', async () => {
    mockPrismaService.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      clientId: 'client-legit',
      shop: { ownerId: 'vendor-legit' },
      paymentTransactions: [],
    });

    await expect(
      service.getOrderTransactions('pirate-user', Role.CLIENT, 'ord-1'),
    ).rejects.toThrow(ForbiddenException);
  });
});

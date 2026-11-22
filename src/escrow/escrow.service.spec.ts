import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import { EscrowService } from './escrow.service';
import { PrismaService } from '../prisma/prisma.service';
import { EscrowStatus, OrderStatus } from '../generated/prisma/client';
import { WaveWebhookGuard } from './guards/wave-webhook.guard';
import { OrangeMoneyWebhookGuard } from './guards/orange-money-webhook.guard';

describe('EscrowService & Webhook Guards (Unit Tests)', () => {
  let service: EscrowService;
  let mockPrismaService: {
    order: { findMany: jest.Mock; updateMany: jest.Mock };
    escrowTransaction: {
      aggregate: jest.Mock;
      count: jest.Mock;
      updateMany: jest.Mock;
    };
    vendorWallet: { update: jest.Mock };
    auditLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv, NODE_ENV: 'test' };
    mockPrismaService = {
      order: { findMany: jest.fn(), updateMany: jest.fn() },
      escrowTransaction: {
        aggregate: jest.fn(),
        count: jest.fn(),
        updateMany: jest.fn(),
      },
      vendorWallet: { update: jest.fn() },
      auditLog: { create: jest.fn() },
      $transaction: jest.fn((cb) => cb(mockPrismaService)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EscrowService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<EscrowService>(EscrowService);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('autoReleaseExpiredOrders ne doit PAS double-créditer si une livraison concurrente a déjà changé le statut', async () => {
    mockPrismaService.order.findMany.mockResolvedValue([
      {
        id: 'ord-race',
        orderNumber: 'OB-2026-RACE',
        shopId: 'shop-1',
        netVendorAmountFcfa: 20000,
        escrow: { id: 'esc-1', status: EscrowStatus.HELD_IN_ESCROW },
      },
    ]);
    // Simule un statut déjà changé par confirmDelivery concurrent
    mockPrismaService.order.updateMany.mockResolvedValue({ count: 0 });

    const res = await service.autoReleaseExpiredOrders();

    expect(res.releasedCount).toBe(0);
    expect(mockPrismaService.vendorWallet.update).not.toHaveBeenCalled();
  });

  it('autoReleaseExpiredOrders doit libérer les fonds atomiquement lorsque la garde SQL réussit', async () => {
    mockPrismaService.order.findMany.mockResolvedValue([
      {
        id: 'ord-1',
        orderNumber: 'OB-2026-0001',
        shopId: 'shop-1',
        netVendorAmountFcfa: 20000,
        escrow: { id: 'esc-1', status: EscrowStatus.HELD_IN_ESCROW },
      },
    ]);
    mockPrismaService.order.updateMany.mockResolvedValue({ count: 1 });
    mockPrismaService.escrowTransaction.updateMany.mockResolvedValue({
      count: 1,
    });
    mockPrismaService.vendorWallet.update.mockResolvedValue({});
    mockPrismaService.auditLog.create.mockResolvedValue({});

    const res = await service.autoReleaseExpiredOrders();

    expect(res.releasedCount).toBe(1);
    expect(res.releasedOrders).toEqual(['OB-2026-0001']);
    expect(mockPrismaService.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ord-1', status: OrderStatus.SHIPPED_TIAK_TIAK },
      }),
    );
    expect(mockPrismaService.vendorWallet.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shopId: 'shop-1' },
        data: {
          escrowBalanceFcfa: { decrement: 20000 },
          availableBalanceFcfa: { increment: 20000 },
          totalEarnedFcfa: { increment: 20000 },
        },
      }),
    );
  });

  it('WaveWebhookGuard doit valider un HMAC SHA-256 valide et rejeter en fail-closed en production sans secret', () => {
    const guard = new WaveWebhookGuard();
    process.env.NODE_ENV = 'production';
    process.env.WAVE_WEBHOOK_SECRET = 'super_prod_wave_secret_value_64chars';

    const rawBody = Buffer.from('{"id":"ev_1","amount":10000}', 'utf8');
    const validSig = crypto
      .createHmac('sha256', process.env.WAVE_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('hex');

    const makeCtx = (sig?: string): ExecutionContext =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: sig ? { 'x-wave-signature': sig } : {},
            rawBody,
            body: { id: 'ev_1', amount: 10000 },
          }),
        }),
      }) as unknown as ExecutionContext;

    expect(guard.canActivate(makeCtx(validSig))).toBe(true);
    expect(() => guard.canActivate(makeCtx('invalid_sig'))).toThrow(
      UnauthorizedException,
    );

    delete process.env.WAVE_WEBHOOK_SECRET;
    expect(() => guard.canActivate(makeCtx(validSig))).toThrow(
      UnauthorizedException,
    );
  });

  it('OrangeMoneyWebhookGuard doit rejeter un secret absent en production', () => {
    const guard = new OrangeMoneyWebhookGuard();
    process.env.NODE_ENV = 'production';
    delete process.env.ORANGE_MONEY_WEBHOOK_SECRET;

    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { 'x-orange-signature': 'any' },
          body: {},
        }),
      }),
    } as unknown as ExecutionContext;

    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });
});

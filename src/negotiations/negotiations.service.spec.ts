import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { NegotiationsService } from './negotiations.service';
import { PrismaService } from '../prisma/prisma.service';
import { NegotiationStatus } from '../generated/prisma/client';
import { NegotiationResponseAction } from './dto/respond-negotiation.dto';

describe('NegotiationsService (Unit Tests — Wakhale)', () => {
  let service: NegotiationsService;
  let mockPrismaService: {
    product: { findUnique: jest.Mock };
    priceNegotiation: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    coupon: { create: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    mockPrismaService = {
      product: { findUnique: jest.fn() },
      priceNegotiation: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      coupon: { create: jest.fn() },
      $transaction: jest.fn((cb) => cb(mockPrismaService)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NegotiationsService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<NegotiationsService>(NegotiationsService);
  });

  it('doit rejeter une offre Wakhale inférieure à 50 % du prix catalogue', async () => {
    mockPrismaService.product.findUnique.mockResolvedValue({
      id: 'prod-1',
      priceFcfa: 40000,
      isPublished: true,
      shopId: 'shop-1',
      shop: { ownerId: 'vendor-1' },
    });

    await expect(
      service.createNegotiation('buyer-1', {
        productId: 'prod-1',
        proposedPriceFcfa: 15000,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('doit rejeter une négociation par un vendeur non propriétaire (BOLA 403)', async () => {
    mockPrismaService.priceNegotiation.findUnique.mockResolvedValue({
      id: 'neg-1',
      status: NegotiationStatus.PENDING,
      expiresAt: new Date(Date.now() + 3600000),
      shop: { ownerId: 'vendor-legit' },
    });

    await expect(
      service.respondNegotiation('vendor-pirate', 'neg-1', {
        action: NegotiationResponseAction.ACCEPT,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('doit rejeter un double-accept concurrent (P2025) lors de la génération du coupon', async () => {
    mockPrismaService.priceNegotiation.findUnique.mockResolvedValue({
      id: 'neg-1',
      shopId: 'shop-1',
      originalPriceFcfa: 50000,
      proposedPriceFcfa: 40000,
      status: NegotiationStatus.PENDING,
      expiresAt: new Date(Date.now() + 3600000),
      shop: { ownerId: 'vendor-1' },
    });
    mockPrismaService.coupon.create.mockResolvedValue({ id: 'cpn-1' });
    mockPrismaService.priceNegotiation.update.mockRejectedValue({
      code: 'P2025',
    });

    await expect(
      service.respondNegotiation('vendor-1', 'neg-1', {
        action: NegotiationResponseAction.ACCEPT,
      }),
    ).rejects.toThrow(BadRequestException);
  });
});

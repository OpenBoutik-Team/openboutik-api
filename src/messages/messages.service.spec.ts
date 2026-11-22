import { Test, TestingModule } from '@nestjs/testing';
import { MessagesService } from './messages.service';
import { PrismaService } from '../prisma/prisma.service';
import { ChatGateway } from './chat.gateway';
import { OrderStatus } from '../generated/prisma/client';

describe('MessagesService (Unit Tests — Anti-Leak Séquestre)', () => {
  let service: MessagesService;
  let mockPrismaService: {
    user: { findUnique: jest.Mock };
    order: { findUnique: jest.Mock };
    message: {
      create: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
  };
  let mockChatGateway: {
    emitNewMessage: jest.Mock;
    emitMessageRead: jest.Mock;
  };

  beforeEach(async () => {
    mockPrismaService = {
      user: { findUnique: jest.fn() },
      order: { findUnique: jest.fn() },
      message: {
        create: jest.fn(({ data }) => Promise.resolve({ id: 'm-1', ...data })),
        findMany: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    mockChatGateway = {
      emitNewMessage: jest.fn(),
      emitMessageRead: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessagesService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ChatGateway, useValue: mockChatGateway },
      ],
    }).compile();

    service = module.get<MessagesService>(MessagesService);
  });

  it('doit masquer les numéros sénégalais sans commande payée', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue({ id: 'vendor-1' });

    const msg = await service.sendMessage('buyer-1', {
      receiverId: 'vendor-1',
      content: 'Appelle moi sur +221 77 123 45 67 hors site',
    });

    expect(msg.content).toContain('[Numéro masqué');
    expect(msg.content).not.toContain('77 123 45 67');
  });

  it('doit bloquer le bypass anti-fuite via un orderId payé appartenant à une autre paire', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue({ id: 'vendor-target' });
    mockPrismaService.order.findUnique.mockResolvedValue({
      id: 'ord-other',
      clientId: 'buyer-1',
      status: OrderStatus.PAID_ESCROW,
      shop: { ownerId: 'other-vendor-99' },
    });

    const msg = await service.sendMessage('buyer-1', {
      receiverId: 'vendor-target',
      orderId: 'ord-other',
      content: 'Mon numero est 771234567',
    });

    expect(msg.content).toContain('[Numéro masqué');
    expect(msg.content).not.toContain('771234567');
  });

  it('doit autoriser le numéro uniquement si expéditeur et destinataire sont les acteurs de la commande payée', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue({ id: 'vendor-1' });
    mockPrismaService.order.findUnique.mockResolvedValue({
      id: 'ord-legit',
      clientId: 'buyer-1',
      status: OrderStatus.PAID_ESCROW,
      shop: { ownerId: 'vendor-1' },
    });

    const msg = await service.sendMessage('buyer-1', {
      receiverId: 'vendor-1',
      orderId: 'ord-legit',
      content: 'Livreur peut appeler le 771234567',
    });

    expect(msg.content).toContain('771234567');
  });
});

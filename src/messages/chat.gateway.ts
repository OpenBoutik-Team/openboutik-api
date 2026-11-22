import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { SendMessageDto } from './dto/send-message.dto';
import { createCorsOriginValidator } from '../common/config/cors.config';
import { getJwtAccessSecret } from '../common/config/security-config';

interface ChatMessagesServiceContract {
  sendMessage(senderId: string, dto: SendMessageDto): Promise<unknown>;
  markAsRead(
    readerId: string,
    otherUserId: string,
  ): Promise<{ readCount: number }>;
}

@WebSocketGateway({
  cors: {
    origin: createCorsOriginValidator('ChatGatewayCORS'),
    credentials: true,
  },
  namespace: '/chat',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(ChatGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * Authentification et connexion du socket
   */
  async handleConnection(client: Socket) {
    try {
      const token =
        (typeof client.handshake.auth?.token === 'string'
          ? client.handshake.auth.token
          : undefined) ||
        client.handshake.headers?.authorization?.replace('Bearer ', '');

      if (!token) {
        this.logger.warn(`Client déconnecté (absence de token) : ${client.id}`);
        client.disconnect();
        return;
      }

      const secret = getJwtAccessSecret();
      const payload = this.jwtService.verify<{ sub?: string }>(token, {
        secret,
      });

      if (!payload || !payload.sub) {
        client.disconnect();
        return;
      }

      // Attachement de l'ID utilisateur au socket et adhésion à sa room personnelle
      client.data.userId = payload.sub;
      const room = `user_${payload.sub}`;
      await client.join(room);

      this.logger.log(
        `Utilisateur ${payload.sub} connecté sur le socket ${client.id} (room: ${room})`,
      );
    } catch {
      this.logger.warn(
        `Échec d'authentification WebSocket pour le socket ${client.id}`,
      );
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Socket déconnecté : ${client.id}`);
  }

  /**
   * Émission temps réel vers le destinataire
   */
  emitNewMessage(receiverId: string, message: unknown) {
    if (this.server) {
      this.server.to(`user_${receiverId}`).emit('new_message', message);
    }
  }

  /**
   * Émission temps réel lors de la lecture d'un message
   */
  emitMessageRead(senderId: string, payload: unknown) {
    if (this.server) {
      this.server.to(`user_${senderId}`).emit('message_read', payload);
    }
  }

  /**
   * Réception d'un message direct via WebSocket avec validation stricte des champs
   */
  @SubscribeMessage('send_message')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: SendMessageDto,
  ) {
    const senderId =
      typeof client.data.userId === 'string' ? client.data.userId : null;
    if (!senderId) {
      return { error: 'Non authentifié' };
    }

    if (
      !dto ||
      typeof dto.receiverId !== 'string' ||
      dto.receiverId.trim().length === 0 ||
      typeof dto.content !== 'string' ||
      dto.content.trim().length === 0 ||
      dto.content.length > 4000
    ) {
      return {
        error: 'Payload invalide (receiverId et content de 1 à 4000 caractères requis).',
      };
    }

    const messagesService = this.moduleRef.get<ChatMessagesServiceContract>(
      'MESSAGES_SERVICE',
      { strict: false },
    );
    const message = await messagesService.sendMessage(senderId, {
      receiverId: dto.receiverId.trim(),
      content: dto.content.trim(),
      shopId: typeof dto.shopId === 'string' ? dto.shopId : undefined,
      productId: typeof dto.productId === 'string' ? dto.productId : undefined,
      orderId: typeof dto.orderId === 'string' ? dto.orderId : undefined,
    });
    return { success: true, message };
  }

  /**
   * Accusé de lecture envoyé par WebSocket
   */
  @SubscribeMessage('mark_as_read')
  async handleMarkAsRead(
    @ConnectedSocket() client: Socket,
    @MessageBody('otherUserId') otherUserId: string,
  ) {
    const readerId =
      typeof client.data.userId === 'string' ? client.data.userId : null;
    if (!readerId) {
      return { error: 'Non authentifié' };
    }

    if (typeof otherUserId !== 'string' || otherUserId.trim().length === 0) {
      return { error: 'otherUserId invalide' };
    }

    const messagesService = this.moduleRef.get<ChatMessagesServiceContract>(
      'MESSAGES_SERVICE',
      { strict: false },
    );
    const result = await messagesService.markAsRead(
      readerId,
      otherUserId.trim(),
    );
    return { success: true, ...result };
  }
}

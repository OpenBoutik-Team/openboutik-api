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
import { createCorsOriginValidator } from '../common/config/cors.config';
import { getJwtAccessSecret } from '../common/config/security-config';

const MAX_STREAM_CHAT_LENGTH = 500;
const MIN_CHAT_INTERVAL_MS = 1000;
const RESERVED_SENDER_NAMES = /admin|openboutik|support|officiel|mod[eé]rateur/i;

@WebSocketGateway({
  cors: {
    origin: createCorsOriginValidator('StreamsGatewayCORS'),
    credentials: true,
  },
  namespace: '/streams',
})
export class StreamsGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(StreamsGateway.name);

  constructor(private readonly jwtService: JwtService) {}

  async handleConnection(client: Socket) {
    try {
      const token =
        (typeof client.handshake.auth?.token === 'string'
          ? client.handshake.auth.token
          : undefined) ||
        client.handshake.headers?.authorization?.replace('Bearer ', '');

      if (token) {
        const secret = getJwtAccessSecret();
        const payload = this.jwtService.verify<{ sub?: string; role?: string }>(
          token,
          { secret },
        );
        if (payload && payload.sub) {
          client.data.userId = payload.sub;
          client.data.role = payload.role;
        }
      }
      this.logger.log(`Spectateur connecté au flux : ${client.id}`);
    } catch {
      // Les spectateurs anonymes peuvent regarder le live, mais avec privilèges restreints
      this.logger.log(`Spectateur anonyme connecté : ${client.id}`);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Spectateur déconnecté : ${client.id}`);
  }

  /**
   * Rejoindre la room d'un Live Shopping
   */
  @SubscribeMessage('join_stream')
  async handleJoinStream(
    @ConnectedSocket() client: Socket,
    @MessageBody('streamId') streamId: string,
  ) {
    if (
      typeof streamId !== 'string' ||
      streamId.trim().length === 0 ||
      streamId.length > 64
    ) {
      return { error: 'streamId invalide' };
    }
    const room = `stream_${streamId.trim()}`;
    await client.join(room);
    this.logger.log(`Client ${client.id} a rejoint la room ${room}`);
    return { success: true, room };
  }

  /**
   * Quitter la room d'un Live Shopping
   */
  @SubscribeMessage('leave_stream')
  async handleLeaveStream(
    @ConnectedSocket() client: Socket,
    @MessageBody('streamId') streamId: string,
  ) {
    if (typeof streamId !== 'string' || streamId.trim().length === 0) {
      return { error: 'streamId requis' };
    }
    const room = `stream_${streamId.trim()}`;
    await client.leave(room);
    this.logger.log(`Client ${client.id} a quitté la room ${room}`);
    return { success: true, room };
  }

  /**
   * Diffuser un message dans le chat du direct (anti-flood, anti-usurpation, taille bornée)
   */
  @SubscribeMessage('stream_chat_message')
  async handleStreamChatMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: { streamId?: string; message?: string; senderName?: string },
  ) {
    if (
      !payload ||
      typeof payload.streamId !== 'string' ||
      payload.streamId.trim().length === 0 ||
      typeof payload.message !== 'string' ||
      payload.message.trim().length === 0
    ) {
      return { error: 'streamId et message sont obligatoires.' };
    }

    const trimmedMessage = payload.message.trim();
    if (trimmedMessage.length > MAX_STREAM_CHAT_LENGTH) {
      return {
        error: `Le message ne peut dépasser ${MAX_STREAM_CHAT_LENGTH} caractères.`,
      };
    }

    // Anti-spam / rate-limit par socket (1 message / seconde)
    const now = Date.now();
    const lastSentAt =
      typeof client.data.lastChatAt === 'number' ? client.data.lastChatAt : 0;
    if (now - lastSentAt < MIN_CHAT_INTERVAL_MS) {
      return { error: 'Veuillez patienter avant d’envoyer un nouveau message.' };
    }
    client.data.lastChatAt = now;

    const isAuthenticated = typeof client.data.userId === 'string';
    const rawSenderName =
      typeof payload.senderName === 'string'
        ? payload.senderName.trim().slice(0, 40)
        : '';

    // Empêcher l'usurpation d'identité Admin/OpenBoutik par un spectateur non autorisé
    const isAdmin = client.data.role === 'SUPER_ADMIN';
    const safeSenderName =
      !rawSenderName ||
      (!isAdmin && RESERVED_SENDER_NAMES.test(rawSenderName))
        ? isAuthenticated
          ? 'Membre'
          : 'Spectateur'
        : rawSenderName;

    const room = `stream_${payload.streamId.trim()}`;
    const chatData = {
      streamId: payload.streamId.trim(),
      message: trimmedMessage,
      senderId: isAuthenticated ? (client.data.userId as string) : null,
      senderName: safeSenderName,
      timestamp: new Date(),
    };

    if (this.server) {
      this.server.to(room).emit('stream_new_chat_message', chatData);
    }

    return { success: true, chatData };
  }

  /**
   * Émission temps réel quand le vendeur épingle un produit en direct
   */
  broadcastProductPopup(streamId: string, product: unknown) {
    if (this.server) {
      this.server.to(`stream_${streamId}`).emit('live_product_popup', {
        streamId,
        product,
        timestamp: new Date(),
      });
    }
  }
}

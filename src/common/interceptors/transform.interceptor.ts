import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

export interface ResponseEnvelope<T> {
  success: boolean;
  data: T;
  meta?: Record<string, unknown>;
  message: string;
  timestamp: string;
}

@Injectable()
export class TransformInterceptor<T>
  implements NestInterceptor<T, ResponseEnvelope<T>>
{
  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<ResponseEnvelope<T>> {
    return next.handle().pipe(
      map((res: unknown) => {
        // Si le contrôleur a déjà retourné une structure spécifique avec message ou meta
        const isObject =
          res !== null && typeof res === 'object' && !Array.isArray(res);
        const obj = isObject ? (res as Record<string, unknown>) : null;
        const hasCustomData = obj !== null && 'data' in obj;
        const message =
          obj !== null && typeof obj.message === 'string'
            ? obj.message
            : 'Opération effectuée avec succès';
        const meta =
          obj !== null &&
          typeof obj.meta === 'object' &&
          obj.meta !== null &&
          !Array.isArray(obj.meta)
            ? (obj.meta as Record<string, unknown>)
            : undefined;
        const data = (hasCustomData ? obj.data : res) as T;

        return {
          success: true,
          data,
          ...(meta !== undefined && { meta }),
          message,
          timestamp: new Date().toISOString(),
        };
      }),
    );
  }
}

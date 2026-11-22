import { Logger } from '@nestjs/common';

const WILDCARD_ORIGIN_PATTERNS: readonly RegExp[] = [
  /^http:\/\/([a-z0-9-]+\.)?localhost(:\d+)?$/i,
  /^https:\/\/([a-z0-9-]+\.)?openboutik\.(sn|com)$/i,
  /^https:\/\/([a-z0-9-]+\.)?vercel\.app$/i,
];

function getExplicitOrigins(): string[] {
  return (
    process.env.CORS_ORIGINS ||
    process.env.FRONTEND_URL ||
    'http://localhost:3000,http://localhost:3001'
  )
    .split(',')
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  // Appels directs sans Origin (SSR Next.js, apps mobiles, cURL, Webhooks)
  if (!origin) {
    return true;
  }

  const lowerOrigin = origin.toLowerCase();

  if (getExplicitOrigins().includes(lowerOrigin)) {
    return true;
  }

  return WILDCARD_ORIGIN_PATTERNS.some((pattern) => pattern.test(lowerOrigin));
}

export function createCorsOriginValidator(context: string) {
  const logger = new Logger(context);
  return (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }

    logger.warn(`Requête CORS bloquée pour l'origine : ${origin}`);
    return callback(
      new Error(`CORS non autorisé pour l'origine : ${origin}`),
      false,
    );
  };
}

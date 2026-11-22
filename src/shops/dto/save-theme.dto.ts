import { BadRequestException } from '@nestjs/common';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_THEME_BYTES = 32 * 1024; // 32 Ko max
const MAX_DEPTH = 4;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export type ThemeJsonPrimitive = string | number | boolean | null;
export type ThemeJsonValue =
  | ThemeJsonPrimitive
  | ThemeJsonObject
  | ThemeJsonValue[];
export interface ThemeJsonObject {
  [key: string]: ThemeJsonValue;
}

function sanitizeNode(value: unknown, depth: number): ThemeJsonValue {
  if (depth > MAX_DEPTH) {
    throw new BadRequestException(
      'Configuration de thème trop imbriquée (profondeur maximale dépassée).',
    );
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    if (typeof value === 'string' && value.length > 2000) {
      throw new BadRequestException(
        'Une valeur texte du thème dépasse la limite autorisée (2000 caractères).',
      );
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new BadRequestException('Valeur numérique invalide dans le thème.');
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 50) {
      throw new BadRequestException(
        'Un tableau de configuration du thème dépasse 50 éléments.',
      );
    }
    return value.map((item) => sanitizeNode(item, depth + 1));
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 60) {
      throw new BadRequestException(
        'La configuration du thème contient trop de clés (max 60).',
      );
    }
    const clean: ThemeJsonObject = {};
    for (const [key, val] of entries) {
      if (FORBIDDEN_KEYS.has(key) || key.length > 64) {
        throw new BadRequestException(`Clé de thème non autorisée : "${key}"`);
      }
      if (val !== undefined) {
        clean[key] = sanitizeNode(val, depth + 1);
      }
    }
    return clean;
  }
  throw new BadRequestException('Type de valeur non supporté dans le thème.');
}

export function sanitizeThemeConfig(raw: unknown): ThemeJsonObject {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException(
      'Le payload de configuration de thème doit être un objet JSON valide.',
    );
  }

  const serializedSize = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (serializedSize > MAX_THEME_BYTES) {
    throw new BadRequestException(
      'La configuration de thème dépasse la taille maximale autorisée (32 Ko).',
    );
  }

  const sanitized = sanitizeNode(raw, 0) as ThemeJsonObject;

  if (
    typeof sanitized.primaryColor === 'string' &&
    !HEX_COLOR_REGEX.test(sanitized.primaryColor)
  ) {
    throw new BadRequestException(
      'primaryColor doit être un code hexadécimal valide (ex: #10B981).',
    );
  }

  if (
    typeof sanitized.secondaryColor === 'string' &&
    !HEX_COLOR_REGEX.test(sanitized.secondaryColor)
  ) {
    throw new BadRequestException(
      'secondaryColor doit être un code hexadécimal valide (ex: #059669).',
    );
  }

  return sanitized;
}

# RAPPORT D'AUDIT QUALITÉ, SÉCURITÉ & CONFORMITÉ FINTECH — `openboutik-api`

> **Projet :** `openboutik-api` (NestJS v12, Prisma v7, MySQL 8 InnoDB, Socket.io)  
> **Branche :** `develop`  
> **Dernière mise à jour :** 22 Novembre 2026  
> **Périmètre :** `src/`, `prisma/`, `test/`, Render Cloud, Clever Cloud & Cloudinary  

---

## 1. SYNTHÈSE EXÉCUTIVE & REMÉDIATIONS APPLIQUÉES

### Failles P0 (Critiques) Détectées & Colmatées

| # | Vulnérabilité Identifiée | Fichiers Corrigés | Remédiation Appliquée |
| :-: | :--- | :--- | :--- |
| **P0-1** | **Fuite du code OTP client au vendeur** (`deliveryConfirmationCode` exposé sur `GET /orders/vendor/me` & `GET /orders/:id`) | `src/orders/orders.service.ts`, `src/disputes/disputes.service.ts`, `src/bnpl/bnpl.service.ts` | Exclusion systématique de `deliveryConfirmationCode` sur toutes les vues `VENDOR` + génération cryptographique `crypto.randomInt(100000, 1000000)`. |
| **P0-2** | **Fuite publique PII / CNI marchands** (`GET /shops/:slug` sans `select`, relations `shop: true`) | `src/shops/shops.service.ts`, `src/orders/orders.service.ts`, `src/disputes/disputes.service.ts`, `src/bnpl/bnpl.service.ts`, `src/negotiations/negotiations.service.ts` | Projection `select` stricte sur toutes les vitrines publiques et relations `shop` (exclusion de `idCardNumber`, `idCardUrl`, `waveNumber`, `omNumber`, `freeMoneyNumber`, `payoutHolderName`). |
| **P0-3** | **Crédit Wallet simulé exposé en production** (`POST /wallets/me/topup`) | `src/wallets/wallets.service.ts` | Verrouillage fail-closed en production (`403 Forbidden`) sauf flag sandbox explicite ; `PayoutStatus.PENDING` en production ; référence `crypto.randomBytes`. |
| **P0-4** | **Auto-attribution gratuite du forfait PREMIUM via onboarding** (`PATCH /shops/me/onboarding/step/5`) | `src/shops/shops.service.ts` | Blocage `403 Forbidden` pour tout passage `PRO`/`PREMIUM` hors `/subscriptions/start-trial` ou `/subscriptions/upgrade`. |
| **P0-5** | **Règlement BNPL simulé exposé en production** (`POST /bnpl/installments/:id/pay`) | `src/bnpl/bnpl.service.ts`, `src/bnpl/bnpl.controller.ts`, `src/bnpl/dto/init-bnpl.dto.ts` | Verrouillage fail-closed en production (`403 Forbidden`), garde SQL atomique anti-double-paiement, DTO `InitBnplBodyDto` validé (`@IsIn([3, 4])`). |
| **P0-6** | **Escalade de privilèges RBAC sur crons SaaS** (`Role.VENDOR` autorisé sur `/subscriptions/run-*`) | `src/subscriptions/subscriptions.controller.ts` | Restriction stricte à `@Roles(Role.SUPER_ADMIN)` uniquement. |
| **P0-7** | **Secrets hardcodés en fallback en production + Zéro Fail-Fast `.env`** | `src/common/config/security-config.ts`, `src/main.ts`, `src/auth/*`, `src/storage/*`, `src/payments/*`, `src/escrow/guards/*` | Validation fail-fast au démarrage (`validateProductionEnvironment()`), interdiction des secrets de dev en production, comparaisons en temps constant `SHA-256 + crypto.timingSafeEqual`, `rawBody: true` pour HMAC. |

---

### Durcissements P1 / P2 / P3 Appliqués

* **Intégrité Financière & Concurrence ACID :**
  * `PaymentsService.handleWebhook` : contrôle exact `payload.amountFcfa === order.totalAmountFcfa`, interdiction de repasser en `PAID_ESCROW` une commande déjà livrée/remboursée/annulée, comparaison timing-safe.
  * `DisputesService.arbitrateDispute` : verrouillage conditionnel SQL `status IN ('OPEN', 'UNDER_REVIEW')` intra-transaction (interception `P2025`).
  * `EscrowService.autoReleaseExpiredOrders` : ajout du `@Cron(CronExpression.EVERY_HOUR)` + gardes atomiques `updateMany` sur `order` et `escrowTransaction` (immunité contre la course avec `confirmDelivery`).
  * `SubscriptionsService.reactivateSubscription` & `SubscriptionBillingCronService` : contrôle atomique anti-solde-négatif Wallet + verrou distribué MySQL `GET_LOCK` via `$queryRaw`.
  * `NegotiationsService` : génération cryptographique `WAKHALE-*` (`crypto.randomBytes`) + garde atomique anti-double-coupon.
* **Rate Limiting, Validation & WebSockets :**
  * `@Throttle` strict sur `/auth/login`, `/auth/register*`, `/auth/refresh` (10-15 req/min) et `/orders/:id/confirm-delivery` (5 req/min anti-brute-force OTP).
  * CORS unifié (`src/common/config/cors.config.ts`) appliqué à HTTP + Gateways `/chat` et `/streams` (suppression de `origin: '*'`).
  * Validation stricte des messages WS, anti-flood et anti-usurpation d'identité dans `StreamsGateway`, validation & protection anti-prototype-pollution (`sanitizeThemeConfig`, max 32 Ko) sur `PUT /shops/me/theme`.
  * Fix du bypass anti-fuite téléphone dans `MessagesService.sendMessage` : vérification que l'expéditeur et le destinataire sont réellement les acteurs de `orderId`.
* **Scalabilité, Bugs Métier & Qualité TypeScript :**
  * Plafonds de pagination (`@Max(100)`, `normalizePagination`) sur les endpoints de listes (`shops`, `orders`, `disputes`, `wallets/admin/payouts`, `messages`, `negotiations`, `bnpl`, `reviews`, `coupons`, `wishlist`, `products`, `streams`).
  * Fix panier multi-variantes d'un même produit (`uniqueProductIds`), numéros de commande sans collision (`OB-YYYY-<8hex>`), support `salesChannel` dans `CheckoutDto`, fix `SUPER_ADMIN` sur `POST /orders/:id/notes`, fix booléens query string (`?inStockOnly=false`), remplacement `$queryRawUnsafe` + N+1 dans `BnplCronService`.
  * **Zéro `any` dans `src/`** avec réactivation de `"@typescript-eslint/no-explicit-any": "error"` dans `oxlint.json`.

---

## 2. RÈGLES COMMERCIALES PHASE 5 EN VIGUEUR

| Forfait | Tarif Mensuel | Commission Plateforme | Frais Passerelle | Avantages Clés |
| :--- | :---: | :---: | :---: | :--- |
| **FREE** | **0 FCFA** | **3 %** | 1 % | Marketplace centrale, Séquestre Wave / Max it / Mixx by Yas, Tiak-Tiak |
| **PRO** | **5 000 FCFA** | **0 %** | 1 % | Essai 30j anti-fraude, sous-domaine dédié, Store Builder, 5 sponsors, Wakhale, Live Shopping |
| **PREMIUM** | **10 000 FCFA** | **0 %** | 1 % | Tout PRO + BNPL 3x/4x, Badge Vérifié Or, Sponsors illimités, Mise en avant VIP & Conciergerie |

---

## 3. BILAN DE VALIDATION AUTOMATISÉE

* **Prisma Schema :** `npx prisma validate` — Valide (4/4 migrations synchronisées sur Clever Cloud).
* **TypeScript Strict :** `npx tsc --noEmit` — 0 erreur.
* **Linter Oxlint (strict `no-explicit-any: error`) :** `npm run lint` — 0 warning, 0 erreur.
* **Tests Unitaires Jest & Couverture :** `npm run test:cov` — 18 suites, 121 tests (100 % PASS ; couverture globale **31.91 % statements / 31.99 % lines** hors `src/generated/**`, avec 6 nouvelles suites critiques ajoutées : `payments`, `escrow`, `bnpl`, `subscriptions`, `messages`, `negotiations`).
* **Tests E2E Jest :** `npm run test:e2e` — 6 suites, 108 tests (100 % PASS).
* **Build Production :** `npm run build` — Prisma Client + Nest build OK.

---

## 4. CHANTIER BDD OPTIONNEL (FENÊTRE DE MAINTENANCE PHASE 6)

Non appliqué automatiquement pour préserver la synchronisation à chaud avec la base MySQL Clever Cloud en production :
1. Migrer `Shop.commissionRate` et `Shop.gatewayFeeRate` de `Float` vers `Decimal(5,2)`.
2. Passer `onDelete: Cascade` en `Restrict` sur les tables financières (`WalletPayout`, `PaymentTransaction`, `InstallmentPlan`, `Subscription`, `SubscriptionBillingLog`).
3. Ajouter les index composites : `Order(shopId, status)`, `Order(shopId, createdAt)`, `Order(clientId, createdAt)`, `Shop(isActive, isVerified)`, `Shop(subscriptionStatus, nextBillingRetryAt)`, `WalletPayout(status, createdAt)`, `Dispute(status, createdAt)`.

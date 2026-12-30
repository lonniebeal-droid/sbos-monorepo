import 'reflect-metadata';
import { type INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuditService } from '../audit/audit.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Role } from '../common/enums/role.enum';
import type { AppConfig } from '../config/configuration';
import { JwtStrategy } from '../modules/auth/strategies/jwt.strategy';
import { BillingController } from '../modules/billing/billing.controller';
import { BillingReferenceService } from '../modules/billing/billing-reference.service';
import { ClaimsService } from '../modules/billing/claims.service';
import { InvoicesService } from '../modules/billing/invoices.service';
import { PaymentsService } from '../modules/billing/payments.service';
import { SuperbillsService } from '../modules/billing/superbills.service';
import { PaymentMethodDto, RecordPaymentDto } from '../modules/billing/dto/invoice.dto';
import type { UsersService } from '../modules/users/users.service';
import { ManualPaymentProvider } from '../payments/manual-payment.provider';
import { PAYMENT_PROVIDER } from '../payments/payment-provider.interface';
import { PaymentsModule } from '../payments/payments.module';
import { PrismaService } from '../prisma/prisma.service';

const secret = 'synthetic-fixture-only-no-production-key';
const jwt = new JwtService({ secret });
const route = '/api/v1/billing/payments';
const org = 'synthetic-org';
const client = 'synthetic-client';
const invoice = 'synthetic-invoice';
const actor = 'synthetic-billing-user';
const frontDesk = 'synthetic-front-desk-user';
const dto = { clientId: client, invoiceId: invoice, amount: 40, reference: 'synthetic-receipt' };

const prisma = {
  client: {
    findFirst: vi.fn(async ({ where }: { where: { id: string; organizationId: string } }) =>
      where.id === client && where.organizationId === org ? { id: client } : null),
  },
  invoice: {
    findFirst: vi.fn(async ({ where }: { where: { id: string; organizationId: string } }) =>
      where.id === invoice && where.organizationId === org
        ? { id: invoice, amountPaid: 0, total: 100, status: 'OPEN' }
        : null),
    update: vi.fn(async () => ({})),
  },
  claim: { findFirst: vi.fn(async () => null) },
  payment: {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) =>
      ({ id: 'synthetic-payment', ...data })),
  },
};
const audit = { record: vi.fn(async () => ({})) };
const externalProvider = {
  provider: 'synthetic-stripe',
  charge: vi.fn(async () => ({
    processorRef: 'pi_synthetic_only', status: 'PENDING' as const, provider: 'synthetic-stripe',
  })),
  refund: vi.fn(async () => { throw new Error('Refunds prohibited in this fixture'); }),
};
const users = {
  findActiveById: vi.fn(async (id: string) => {
    if (id !== actor && id !== frontDesk) throw new Error('Synthetic user not active');
    return {
      id, email: 'synthetic@example.invalid', name: 'Synthetic test identity',
      role: id === actor ? Role.BILLING : Role.FRONT_DESK, organizationId: org, passwordVersion: 1,
    };
  }),
};

function bearer(id = actor, claimedRole = Role.BILLING, passwordVersion = 1) {
  return 'Bearer ' + jwt.sign({
    sub: id, email: 'synthetic@example.invalid', name: 'Synthetic fixture',
    role: claimedRole, organizationId: 'stale-claim-org', type: 'access', passwordVersion,
  }, { expiresIn: '5m' });
}

describe('Synthetic authenticated payment HTTP acceptance (no real provider/database)', () => {
  let app: INestApplication;
  let manualCharge: unknown;

  beforeAll(async () => {
    // Vitest's esbuild transform does not emit TS decorator type metadata.
    // Supply the same explicit types as the production TS compiler for this test harness.
    Reflect.defineMetadata('design:paramtypes', [
      BillingReferenceService, ClaimsService, InvoicesService, PaymentsService, SuperbillsService,
    ], BillingController);
    Reflect.defineMetadata('design:paramtypes', [
      PrismaService, AuditService, Object, ManualPaymentProvider,
    ], PaymentsService);
    Reflect.defineMetadata('design:paramtypes', [Object, RecordPaymentDto],
      BillingController.prototype, 'recordPayment');

    const module = await Test.createTestingModule({
      imports: [PaymentsModule],
      controllers: [BillingController],
      providers: [
        PaymentsService,
        { provide: BillingReferenceService, useValue: {} },
        { provide: ClaimsService, useValue: {} },
        { provide: InvoicesService, useValue: {} },
        { provide: SuperbillsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
      ],
    }).overrideProvider(PAYMENT_PROVIDER).useValue(externalProvider).compile();

    // Register the actual Passport JWT strategy with a fixture-only secret and user resolver.
    new JwtStrategy({
      get: () => ({ accessSecret: secret }),
    } as unknown as ConfigService<AppConfig, true>, users as unknown as UsersService);

    manualCharge = vi.spyOn(module.get(ManualPaymentProvider), 'charge');
    app = module.createNestApplication();
    const reflector = app.get(Reflector);
    app.useGlobalGuards(new JwtAuthGuard(reflector), new RolesGuard(reflector));
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new ValidationPipe({
      whitelist: true, forbidNonWhitelisted: true, transform: true,
      transformOptions: { enableImplicitConversion: true },
    }));
    await app.init();
  });

  beforeEach(() => { vi.clearAllMocks(); });
  afterAll(async () => { if (app) await app.close(); });

  function assertNoSideEffects() {
    expect(externalProvider.charge).not.toHaveBeenCalled();
    expect(manualCharge).not.toHaveBeenCalled();
    expect(prisma.payment.create).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  }

  it.each([PaymentMethodDto.CASH, PaymentMethodDto.CHECK, PaymentMethodDto.ADJUSTMENT])(
    'records %s through manual provider, not configured external provider',
    async (method) => {
      const res = await request(app.getHttpServer()).post(route)
        .set('Authorization', bearer()).send({ ...dto, method }).expect(201);
      expect(res.body).toMatchObject({
        method, status: 'SUCCEEDED', processorRef: dto.reference, organizationId: org,
      });
      expect(manualCharge).toHaveBeenCalledOnce();
      expect(externalProvider.charge).not.toHaveBeenCalled();
      expect(prisma.invoice.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ balanceDue: 60, status: 'PARTIALLY_PAID' }),
      }));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ organizationId: org, actorId: actor }));
    },
  );

  it.each([PaymentMethodDto.CARD, PaymentMethodDto.ACH])(
    'records %s pending, without invoice settlement',
    async (method) => {
      const res = await request(app.getHttpServer()).post(route)
        .set('Authorization', bearer()).send({ ...dto, method }).expect(201);
      expect(res.body).toMatchObject({ method, status: 'PENDING', processorRef: 'pi_synthetic_only' });
      expect(externalProvider.charge).toHaveBeenCalledOnce();
      expect(manualCharge).not.toHaveBeenCalled();
      expect(prisma.invoice.update).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledOnce();
    },
  );

  it('rejects missing JWT before any payment side effect', async () => {
    await request(app.getHttpServer()).post(route).send({ ...dto, method: 'CASH' }).expect(401);
    assertNoSideEffects();
  });

  it('rejects stale password version before any side effect', async () => {
    await request(app.getHttpServer()).post(route)
      .set('Authorization', bearer(actor, Role.BILLING, 0)).send({ ...dto, method: 'CARD' }).expect(401);
    assertNoSideEffects();
  });

  it('rejects a front-desk user even when their signed token claims BILLING', async () => {
    await request(app.getHttpServer()).post(route)
      .set('Authorization', bearer(frontDesk, Role.BILLING)).send({ ...dto, method: 'CASH' }).expect(403);
    assertNoSideEffects();
  });

  it('rejects a foreign client before any side effect', async () => {
    await request(app.getHttpServer()).post(route).set('Authorization', bearer())
      .send({ ...dto, clientId: 'synthetic-foreign-client', method: 'CARD' }).expect(404);
    assertNoSideEffects();
  });

  it('rejects a foreign invoice before any side effect', async () => {
    await request(app.getHttpServer()).post(route).set('Authorization', bearer())
      .send({ ...dto, invoiceId: 'synthetic-foreign-invoice', method: 'CASH' }).expect(404);
    assertNoSideEffects();
  });

  it('rejects a negative amount before any side effect', async () => {
    await request(app.getHttpServer()).post(route).set('Authorization', bearer())
      .send({ ...dto, amount: -1, method: 'CARD' }).expect(400);
    assertNoSideEffects();
  });
});

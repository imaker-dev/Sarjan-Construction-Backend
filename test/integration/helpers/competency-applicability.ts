import type { PrismaClient } from '@prisma/client';

/**
 * Test fixture helper — seeds a reviewed, APPROVED machine-competency
 * applicability exactly the way the production lifecycle would leave it:
 * an explicit binding of employee + competency + machine scope + backing
 * verified document, with a distinct reviewer and an evaluation reason.
 * Fixtures use this to represent genuinely qualified inspectors; tests of
 * the failure modes construct incomplete/missing/expired variants directly.
 */
export async function approveApplicability(
  prisma: PrismaClient,
  args: {
    companyId: string;
    employeeId: string;
    competency:
      | 'OPERATOR'
      | 'MACHINE_SUPERVISOR'
      | 'TRAINED_INSPECTOR'
      | 'COMPETENT_PERSON'
      | 'COMPETENT_PERSON_EXTERNAL'
      | 'MANUFACTURER_TECHNICIAN';
    employeeDocumentId: string;
    categoryId?: string | null;
    machineTypeKey?: string | null;
    manufacturerKey?: string | null;
    modelKey?: string | null;
    submittedByPrincipalId: string;
    reviewedByPrincipalId: string;
    validFrom?: Date;
    validUntil?: Date | null;
  },
): Promise<string> {
  const row = await prisma.machineCompetencyApplicability.create({
    data: {
      companyId: args.companyId,
      employeeId: args.employeeId,
      competency: args.competency,
      categoryId: args.categoryId ?? null,
      machineTypeKey: args.machineTypeKey ?? null,
      manufacturerKey: args.manufacturerKey ?? null,
      modelKey: args.modelKey ?? null,
      employeeDocumentId: args.employeeDocumentId,
      status: 'APPROVED',
      submittedByPrincipalId: args.submittedByPrincipalId,
      reviewedByPrincipalId: args.reviewedByPrincipalId,
      reviewedAt: new Date(),
      evaluationOutcome: 'APPROVED',
      evaluationReason:
        'fixture: the reviewer determined this qualification supports this competency for this machine scope',
      validFrom: args.validFrom ?? new Date(Date.now() - 30 * 24 * 3600 * 1000),
      validUntil:
        args.validUntil === undefined
          ? new Date(Date.now() + 365 * 24 * 3600 * 1000)
          : args.validUntil,
    },
  });
  return row.id;
}

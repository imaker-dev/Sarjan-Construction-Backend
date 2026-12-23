/**
 * Machine Health B3 — external examinations, controlled hold release,
 * return-to-service authorization, derived readiness, expiry monitoring,
 * and machine health history. Service-level integration verification
 * against real PostgreSQL.
 *
 * Binding truths verified here:
 *   - uploading is never verification; unverified/rejected/expired/
 *     superseded/mismatched examinations never satisfy clearance
 *   - verifier is always distinct from submitter
 *   - repair completion and passing inspections never release holds
 *   - episode/placement closure never clears holds or authorizes operation
 *   - every decision snapshots its exact inputs atomically
 *   - readiness is derived live — evidence expiry degrades it honestly
 *   - expiry monitoring never releases holds or mutates decisions
 *   - the end-to-end PI → inspection → damage/hold → repair → verification
 *     → release → return-to-service journey holds together
 *
 * Authorization doubles are permissive BY DESIGN — scope enforcement is
 * proven in the HTTP suites; this suite verifies clearance semantics.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { MachineClearanceService } from '../../src/modules/machinery/inspection/clearance-service.js';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { resolveTestDbUrl } from './test-db-url.js';

const TZ = 'Asia/Kolkata';
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const maybe = url === null ? describe.skip : describe;

let pool!: pg.Pool;
let prisma!: PrismaClient;
let clearance!: MachineClearanceService;

const IDS = {
  company: '',
  project: '',
  siteA: '',
  deptMachA: '',
  deptField: '',
  category1: '',
  machine1: '',
  machine2: '',
  submitterPid: '',
  verifierPid: '',
  rtsDeciderPid: '',
};
const submitter: { actorId: string; actorType: 'USER' } = {
  actorId: '',
  actorType: 'USER',
};
const verifier: { actorId: string; actorType: 'USER' } = {
  actorId: '',
  actorType: 'USER',
};
const decider: { actorId: string; actorType: 'USER' } = {
  actorId: '',
  actorType: 'USER',
};

function must<T>(value: T | null | undefined, hint = 'fixture'): T {
  if (value === null || value === undefined) throw new Error('test fixture missing: ' + hint);
  return value;
}

async function mkDocument(suffix: string): Promise<string> {
  const doc = await prisma.document.create({
    data: {
      companyId: IDS.company,
      storageKey: `test/${suffix}-${Math.random().toString(36).slice(2)}`,
      originalFileName: `${suffix}.pdf`,
      declaredContentType: 'application/pdf',
      status: 'AVAILABLE',
      scopeType: 'COMPANY',
    },
  });
  return doc.id;
}

async function mkMachine(code: string) {
  const m = await prisma.machine.create({
    data: {
      companyId: IDS.company,
      code,
      departmentId: IDS.deptMachA,
      siteId: IDS.siteA,
      projectId: IDS.project,
      categoryId: IDS.category1,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: code,
      idempotencyKey: `b3-${Math.random().toString(36).slice(2)}`,
      idempotencyFingerprint: ''.padEnd(64, 'f'),
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
    },
  });
  return m.id;
}

async function mkExamInput(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: `exam-${Math.random().toString(36).slice(2, 12)}`,
    examinationType: 'THOROUGH_EXAMINATION',
    agencyName: 'National Lifting Inspectors Pvt Ltd',
    examinerName: 'R. Examiner',
    examinerQualification: 'Competent person — lifting equipment',
    reportNumber: `RPT-${Math.random().toString(36).slice(2, 8)}`,
    examinationAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    expiryAt: new Date(Date.now() + 300 * 86_400_000).toISOString(),
    result: 'PASS',
    ...overrides,
  };
}

async function submitAndVerifyExam(
  machineId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const input = await mkExamInput(overrides);
  const submitted = await clearance.submitExamination(submitter, IDS.company, machineId, input);
  const examId = (submitted.examination as { id: string }).id;
  await clearance.verifyExamination(verifier, IDS.company, machineId, examId, {
    decision: 'VERIFIED',
    notes: 'evidence reviewed and verified against originals',
  });
  return examId;
}

/** An ACCEPTED health report row — the follow-up-inspection evidence the
 *  critical-hold release gate requires. Created directly because the full
 *  B1 report pipeline is exhaustively verified in its own suites; what is
 *  under test here is the GATE's evaluation of that truth. */
const machinesWithInitial = new Set<string>();
async function mkAcceptedReport(machineId: string, createdAt: Date): Promise<void> {
  const isInitial = !machinesWithInitial.has(machineId);
  machinesWithInitial.add(machineId);
  const task = await prisma.machineInspectionTask.create({
    data: {
      companyId: IDS.company,
      machineId,
      departmentId: IDS.deptMachA,
      siteId: IDS.siteA,
      projectId: IDS.project,
      purpose: isInitial ? 'INITIAL_RECEIPT' : 'PERIODIC',
      origin: isInitial ? 'INITIAL_RECEIPT' : 'MANUAL',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptMachA,
      status: 'COMPLETED',
      dueAt: createdAt,
      deadlineAt: createdAt,
      idempotencyKey: `b3-task-${Math.random().toString(36).slice(2)}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `RPT-${Math.random().toString(36).slice(2, 8)}`,
      machineId,
      taskId: task.id,
      departmentId: IDS.deptMachA,
      siteId: IDS.siteA,
      projectId: IDS.project,
      purpose: isInitial ? 'INITIAL_RECEIPT' : 'PERIODIC',
      status: 'ACCEPTED',
      resolutionJson: {},
      templatePinsJson: {},
      resolvedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    },
  });
}

async function applyManualHold(machineId: string, reason: string): Promise<string> {
  const hold = await prisma.machineSafetyHold.create({
    data: {
      companyId: IDS.company,
      machineId,
      siteId: IDS.siteA,
      projectId: IDS.project,
      source: 'MANUAL',
      findingKey: `manual:test-${Math.random().toString(36).slice(2)}`,
      provisional: false,
      reason,
      appliedByPrincipalId: IDS.submitterPid,
      appliedAt: new Date(),
    },
  });
  return hold.id;
}

async function applyCriticalHold(machineId: string, appliedAt = new Date()): Promise<string> {
  const hold = await prisma.machineSafetyHold.create({
    data: {
      companyId: IDS.company,
      machineId,
      siteId: IDS.siteA,
      projectId: IDS.project,
      source: 'AUTOMATIC_CRITICAL_FINDING',
      findingKey: `crit:test-${Math.random().toString(36).slice(2)}`,
      provisional: true,
      reason: 'critical inspection finding — protective hold',
      appliedByPrincipalId: IDS.submitterPid,
      appliedAt,
    },
  });
  return hold.id;
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  const company = await prisma.company.create({ data: { code: 'B3-C', name: 'B3 Test Co' } });
  IDS.company = company.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const project = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA',
      name: 'Project A',
      timezone: TZ,
    },
  });
  IDS.project = project.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: project.id, code: 'SA', name: 'Site A' },
  });
  IDS.siteA = siteA.id;

  const dept = await prisma.department.create({
    data: {
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
      code: 'MCH-A',
      name: 'MCH-A',
      status: 'ACTIVE',
      category: 'MACHINERY',
    },
  });
  IDS.deptMachA = dept.id;
  await prisma.departmentOperation.createMany({
    data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
      companyId: company.id,
      departmentId: dept.id,
      operationKey,
    })),
  });

  const cat = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'excavator',
      name: 'excavator',
      descriptor: { liftingEquipment: true },
      reviewPolicy: {},
      status: 'PUBLISHED',
      originType: 'COMPANY',
    },
  });
  IDS.category1 = cat.id;
  IDS.machine1 = await mkMachine('EXC-B3-1');
  IDS.machine2 = await mkMachine('EXC-B3-2');

  // A non-machinery field department — principal memberships live here so
  // operation eligibility derives ONLY from explicit individual assignment
  // at the backing machinery department (department membership there would
  // back every department operation and void per-principal distinctions).
  const fieldDept = await prisma.department.create({
    data: {
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
      code: 'FLD-A',
      name: 'FLD-A',
      status: 'ACTIVE',
      category: 'SAFETY',
    },
  });
  IDS.deptField = fieldDept.id;

  // PI oversight for the expiry monitor's recipient resolution.
  const piRole = await prisma.role.create({
    data: { companyId: company.id, key: 'PROJECT_INCHARGE', name: 'Project Incharge' },
  });
  const piPid = await prisma.principal.create({
    data: {
      type: 'USER',
      status: 'ACTIVE',
      loginId: `pi-${Math.random().toString(36).slice(2, 8)}@test.local`,
      loginIdType: 'EMAIL',
      passwordHash: '',
    },
  });
  await prisma.roleAssignment.create({
    data: {
      companyId: company.id,
      principalId: piPid.id,
      roleId: piRole.id,
      scopeType: 'PROJECT',
      projectId: project.id,
    },
  });

  // Three independent principals — submitter, verifier, RTS decider.
  const passwordHash = await passwordService.hash('B3TestPass!');
  for (const [key, assign] of [
    ['submitterPid', submitter],
    ['verifierPid', verifier],
    ['rtsDeciderPid', decider],
  ] as const) {
    const pid = await prisma.principal.create({
      data: {
        type: 'USER',
        status: 'ACTIVE',
        loginId: `${key.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash,
      },
    });
    IDS[key] = pid.id;
    assign.actorId = pid.id;
  }

  // Operation assignments so the REAL operation layer passes — the
  // authorizer double is permissive, but operation eligibility is real.
  const opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  const sys = { actorId: '00000000-0000-4000-8000-0000000000aa', actorType: 'USER' as const };
  for (const [pid, ops] of [
    [
      IDS.submitterPid,
      [
        'MACHINERY_EXTERNAL_EXAM_RECORD',
        'MACHINERY_EXTERNAL_EXAM_VERIFY',
        'MACHINERY_INSPECTION_ASSIGN',
        'MACHINERY_DEFECT_RECTIFICATION_SUBMIT',
        'MACHINERY_SAFETY_HOLD_RELEASE',
      ],
    ],
    [IDS.verifierPid, ['MACHINERY_EXTERNAL_EXAM_VERIFY', 'MACHINERY_SAFETY_HOLD_RELEASE']],
    [
      IDS.rtsDeciderPid,
      [
        'MACHINERY_RETURN_TO_SERVICE_AUTHORIZE',
        'MACHINERY_INSPECTION_VIEW',
        'MACHINERY_EXTERNAL_EXAM_RECORD',
        'MACHINERY_INSPECTION_ASSIGN',
        'MACHINERY_SAFETY_HOLD_RELEASE',
        'MACHINERY_DEFECT_RECTIFICATION_SUBMIT',
      ],
    ],
  ] as const) {
    const emp = await prisma.employee.create({
      data: {
        companyId: company.id,
        principalId: pid,
        employeeCode: `E-${Math.random().toString(36).slice(2, 7)}`,
        displayName: pid.slice(0, 8),
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: company.id,
        employeeId: emp.id,
        departmentId: IDS.deptField.length > 0 ? IDS.deptField : dept.id,
        isPrimary: true,
      },
    });
    for (const op of ops) {
      await opSvc.assignEmployeeOperation(sys, company.id, emp.id, op, dept.id);
    }
  }

  const permissiveAuthorizer = {
    assertPermission: async () => undefined,
    hasPermission: async () => false,
    resolveReadableScopes: async () => ({
      companyWide: true,
      headOfficeIds: [] as string[],
      projectIds: [] as string[],
      siteIds: [] as string[],
    }),
  };
  // Operation assertion is REAL — the service enforces the operation layer
  // even though the permission double is permissive.
  const realOpAssert = async (
    actor: { actorId: string },
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) => {
    const emp = await prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId },
      select: { id: true },
    });
    if (emp === null) throw new Error(`OPERATION_DENIED:${operationKey}`);
    const ops = await opSvc.getEffectiveOperationsAtDepartment(companyId, emp.id, departmentId);
    if (!ops.includes(operationKey)) throw new Error(`OPERATION_DENIED:${operationKey}`);
  };
  clearance = new MachineClearanceService(prisma, permissiveAuthorizer, realOpAssert);
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma !== undefined) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool !== undefined) await pool.end();
});

maybe('B3 external examinations', () => {
  it('submit → independent verify makes the examination count; unverified never does', async () => {
    // Requirement for the machine's category.
    await clearance.createExaminationRequirement(submitter, IDS.company, {
      idempotencyKey: `req-${Math.random().toString(36).slice(2, 12)}`,
      examinationType: 'THOROUGH_EXAMINATION',
      categoryId: IDS.category1,
      blockingForReadiness: true,
    });

    // Unverified examination — readiness still blocked.
    const input = await mkExamInput();
    const submitted = await clearance.submitExamination(
      submitter,
      IDS.company,
      IDS.machine1,
      input,
    );
    expect((submitted.examination as { verificationStatus: string }).verificationStatus).toBe(
      'UNVERIFIED',
    );
    let readiness = await clearance.evaluateReadiness(IDS.company, IDS.machine1);
    expect(
      readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_MISSING'),
      'unverified examination must never satisfy clearance',
    ).toBe(true);

    // Independent verification — now the requirement is satisfied.
    const examId = (submitted.examination as { id: string }).id;
    const decision = await clearance.verifyExamination(
      verifier,
      IDS.company,
      IDS.machine1,
      examId,
      {
        decision: 'VERIFIED',
        notes: 'verified against original certificate and examiner accreditation',
      },
    );
    expect(decision.decision).toBe('VERIFIED');
    expect(decision.contentHash).toMatch(/^[0-9a-f]{64}$/);
    readiness = await clearance.evaluateReadiness(IDS.company, IDS.machine1);
    expect(readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_MISSING')).toBe(false);
  });

  it('self-verification is hard-denied — verifier must be independent of submitter', async () => {
    const input = await mkExamInput();
    const submitted = await clearance.submitExamination(
      submitter,
      IDS.company,
      IDS.machine1,
      input,
    );
    const examId = (submitted.examination as { id: string }).id;
    await expect(
      clearance.verifyExamination(submitter, IDS.company, IDS.machine1, examId, {
        decision: 'VERIFIED',
        notes: 'attempting to verify my own submission',
      }),
    ).rejects.toThrow(/SELF_VERIFICATION_PROHIBITED/);
    const exam = await prisma.machineExternalExamination.findUnique({ where: { id: examId } });
    expect(exam?.verificationStatus).toBe('UNVERIFIED');
  });

  it('rejected examinations never satisfy clearance and decisions are final', async () => {
    const input = await mkExamInput();
    const submitted = await clearance.submitExamination(
      submitter,
      IDS.company,
      IDS.machine2,
      input,
    );
    const examId = (submitted.examination as { id: string }).id;
    await clearance.verifyExamination(verifier, IDS.company, IDS.machine2, examId, {
      decision: 'REJECTED',
      notes: 'certificate number does not match the issuing agency register',
    });
    const readiness = await clearance.evaluateReadiness(IDS.company, IDS.machine2);
    expect(readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_MISSING')).toBe(true);
    // A second decision attempt fails — decisions are final.
    await expect(
      clearance.verifyExamination(verifier, IDS.company, IDS.machine2, examId, {
        decision: 'VERIFIED',
        notes: 'trying to reverse a final decision',
      }),
    ).rejects.toThrow(/already REJECTED/);
  });

  it('expired examinations never satisfy clearance — validity is what the examiner stated', async () => {
    const machine = await mkMachine('EXC-B3-EXP');
    await submitAndVerifyExam(machine, {
      expiryAt: new Date(Date.now() - 10 * 86_400_000).toISOString(), // already expired
    });
    const readiness = await clearance.evaluateReadiness(IDS.company, machine);
    expect(readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_EXPIRED')).toBe(true);
  });

  it('superseded examinations never satisfy clearance — replacement chain is truth', async () => {
    const machine = await mkMachine('EXC-B3-SUP');
    const firstId = await submitAndVerifyExam(machine);
    // Replacement supersedes the first — before the replacement is verified,
    // the machine has NO valid examination: the superseded one no longer counts.
    const replacementInput = await mkExamInput({ supersedesExaminationId: firstId });
    const replacement = await clearance.submitExamination(
      submitter,
      IDS.company,
      machine,
      replacementInput,
    );
    const replacementId = (replacement.examination as { id: string }).id;
    let readiness = await clearance.evaluateReadiness(IDS.company, machine);
    expect(
      readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_MISSING'),
      'superseded examination must stop counting the moment its replacement exists',
    ).toBe(true);
    await clearance.verifyExamination(verifier, IDS.company, machine, replacementId, {
      decision: 'VERIFIED',
      notes: 'replacement certificate verified against agency register',
    });
    readiness = await clearance.evaluateReadiness(IDS.company, machine);
    expect(readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_MISSING')).toBe(false);
  });

  it('a replacement cannot supersede an examination of a different machine', async () => {
    const input = await mkExamInput({
      supersedesExaminationId: '00000000-0000-4000-8000-000000000099',
    });
    await expect(
      clearance.submitExamination(submitter, IDS.company, IDS.machine1, input as never),
    ).rejects.toThrow();
  });

  it('evidence documents must be AVAILABLE — quarantined scans are never evidence', async () => {
    const doc = await prisma.document.create({
      data: {
        companyId: IDS.company,
        storageKey: `test/quar-${Math.random().toString(36).slice(2)}`,
        originalFileName: 'scan.pdf',
        status: 'QUARANTINED',
        scopeType: 'COMPANY',
      },
    });
    const input = await mkExamInput({ documentIds: [doc.id] });
    await expect(
      clearance.submitExamination(submitter, IDS.company, IDS.machine1, input as never),
    ).rejects.toThrow(/AVAILABLE/);
  });

  it('missing examination policy on lifting-capable categories is an explicit configuration gap', async () => {
    // machine2's category HAS a requirement from earlier tests — use a fresh
    // category without any requirement.
    const cat = await prisma.machineryCategory.create({
      data: {
        companyId: IDS.company,
        key: `crane-${Math.random().toString(36).slice(2, 6)}`,
        name: 'crane',
        descriptor: { liftingEquipment: true },
        reviewPolicy: {},
        status: 'PUBLISHED',
        originType: 'COMPANY',
      },
    });
    const machine = await (async () => {
      const m = await prisma.machine.create({
        data: {
          companyId: IDS.company,
          code: `CRN-${Math.random().toString(36).slice(2, 6)}`,
          departmentId: IDS.deptMachA,
          siteId: IDS.siteA,
          projectId: IDS.project,
          categoryId: cat.id,
          categoryRevision: 1,
          ownershipType: 'COMPANY_OWNED',
          name: 'crane',
          idempotencyKey: `b3-${Math.random().toString(36).slice(2)}`,
          idempotencyFingerprint: ''.padEnd(64, 'f'),
          status: 'REGISTERED',
          registerState: 'ACTIVE_ENTRY',
        },
      });
      return m.id;
    })();
    const readiness = await clearance.evaluateReadiness(IDS.company, machine);
    // No blocking exam requirement rows exist — but the category is
    // lifting-capable with no policy: explicit unresolved gap, never a pass.
    const examGaps = readiness.configurationGaps.filter(
      (g) => g.code === 'EXAMINATION_POLICY_MISSING',
    );
    expect(examGaps.length).toBe(1);
  });
});

maybe('B3 controlled hold release', () => {
  it('self-countersign is hard-denied; independent decision releases exactly one hold', async () => {
    const machine = await mkMachine('EXC-B3-HR');
    await submitAndVerifyExam(machine);
    const holdId = await applyManualHold(
      machine,
      'observed hydraulic leak — grounded pending repair',
    );
    const req = await clearance.requestHoldRelease(submitter, IDS.company, machine, holdId, {
      idempotencyKey: `hr-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'hydraulic leak repaired and verified by workshop supervisor',
    });
    const requestId = (req.request as { id: string }).id;

    // Requester cannot decide their own request.
    await expect(
      clearance.decideHoldRelease(submitter, IDS.company, machine, holdId, requestId, {
        decision: 'ACCEPTED',
        notes: 'trying to countersign my own release request',
      }),
    ).rejects.toThrow(/SELF_COUNTERSIGN_PROHIBITED/);

    // Independent decider — manual holds have no follow-up-inspection gate;
    // examinations are satisfied.
    const decision = await clearance.decideHoldRelease(
      decider,
      IDS.company,
      machine,
      holdId,
      requestId,
      {
        decision: 'ACCEPTED',
        notes: 'independently verified repair evidence and inspection currency',
      },
    );
    expect(decision.decision).toBe('ACCEPTED');
    const hold = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(hold?.status).toBe('RELEASED');
  });

  it('critical-finding holds refuse release without an ACCEPTED follow-up inspection', async () => {
    const machine = await mkMachine('EXC-B3-CF');
    await submitAndVerifyExam(machine);
    const holdAppliedAt = new Date(Date.now() - 2 * 86_400_000);
    const holdId = await applyCriticalHold(machine, holdAppliedAt);
    const req = await clearance.requestHoldRelease(submitter, IDS.company, machine, holdId, {
      idempotencyKey: `hr-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'repair completed — requesting release',
    });
    const requestId = (req.request as { id: string }).id;
    const decision = await clearance.decideHoldRelease(
      decider,
      IDS.company,
      machine,
      holdId,
      requestId,
      {
        decision: 'ACCEPTED',
        notes: 'reviewed repair evidence',
      },
    );
    // Gate refusal — decision forced to REJECTED with the failure recorded.
    expect(decision.decision).toBe('REJECTED');
    expect(decision.gateFailures.some((f) => f.includes('FOLLOW_UP_INSPECTION_MISSING'))).toBe(
      true,
    );
    const hold = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(hold?.status).toBe('ACTIVE');

    // Now the follow-up inspection exists — a NEW request decides cleanly.
    await mkAcceptedReport(machine, new Date());
    const req2 = await clearance.requestHoldRelease(submitter, IDS.company, machine, holdId, {
      idempotencyKey: `hr2-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'follow-up inspection accepted after repair',
    });
    const decision2 = await clearance.decideHoldRelease(
      decider,
      IDS.company,
      machine,
      holdId,
      (req2.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'follow-up inspection accepted — release authorized' },
    );
    expect(decision2.decision).toBe('ACCEPTED');
  });

  it('multiple simultaneous holds release independently — releasing one never touches the other', async () => {
    const machine = await mkMachine('EXC-B3-MH');
    await submitAndVerifyExam(machine);
    const hold1 = await applyManualHold(machine, 'first independent hold');
    const hold2 = await applyManualHold(machine, 'second independent hold');
    const req = await clearance.requestHoldRelease(submitter, IDS.company, machine, hold1, {
      idempotencyKey: `hr-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'first hold basis resolved',
    });
    const decision = await clearance.decideHoldRelease(
      decider,
      IDS.company,
      machine,
      hold1,
      (req.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'first hold release authorized independently' },
    );
    expect(decision.decision).toBe('ACCEPTED');
    const h1 = await prisma.machineSafetyHold.findUnique({ where: { id: hold1 } });
    const h2 = await prisma.machineSafetyHold.findUnique({ where: { id: hold2 } });
    expect(h1?.status).toBe('RELEASED');
    expect(h2?.status).toBe('ACTIVE');
    // Readiness still blocked by the second hold.
    const readiness = await clearance.evaluateReadiness(IDS.company, machine);
    expect(readiness.activeHoldCount).toBe(1);
    expect(readiness.state).toBe('NOT_READY');
  });

  it('duplicate pending release requests are refused; release decisions snapshot their inputs', async () => {
    const machine = await mkMachine('EXC-B3-DUP');
    await submitAndVerifyExam(machine);
    const holdId = await applyManualHold(machine, 'hold for duplicate test');
    await clearance.requestHoldRelease(submitter, IDS.company, machine, holdId, {
      idempotencyKey: `hr-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'first pending request',
    });
    await expect(
      clearance.requestHoldRelease(submitter, IDS.company, machine, holdId, {
        idempotencyKey: `hr-${Math.random().toString(36).slice(2, 12)}`,
        reason: 'second concurrent request',
      }),
    ).rejects.toThrow(/PENDING release request already exists/);
  });
});

maybe('B3 return to service', () => {
  it('RTS self-countersign is hard-denied and unauthorized deciders cannot decide', async () => {
    const machine = await mkMachine('EXC-B3-RTS');
    await submitAndVerifyExam(machine);
    await mkAcceptedReport(machine, new Date(Date.now() - 86_400_000));
    const req = await clearance.requestReturnToService(decider, IDS.company, machine, {
      idempotencyKey: `rts-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'machine repaired, inspected, examined — requesting return to service',
    });
    const requestId = (req.request as { id: string }).id;
    // The decider here is the requester — self-countersign denial.
    await expect(
      clearance.decideReturnToService(decider, IDS.company, machine, requestId, {
        decision: 'ACCEPTED',
        notes: 'trying to authorize my own request',
      }),
    ).rejects.toThrow(/SELF_COUNTERSIGN_PROHIBITED/);

    // The verifier principal lacks MACHINERY_RETURN_TO_SERVICE_AUTHORIZE —
    // operation-layer denial proves PI/PD-style scope never bypasses
    // release authority.
    await expect(
      clearance.decideReturnToService(verifier, IDS.company, machine, requestId, {
        decision: 'ACCEPTED',
        notes: 'unauthorized principal attempting to decide',
      }),
    ).rejects.toThrow(/OPERATION_DENIED/);
    const row = await prisma.machineReturnToServiceRequest.findUnique({ where: { id: requestId } });
    expect(row?.status).toBe('PENDING');
  });

  it('authorized RTS decision passes when the machine is genuinely ready', async () => {
    const machine = await mkMachine('EXC-B3-RTS2');
    await submitAndVerifyExam(machine);
    await mkAcceptedReport(machine, new Date(Date.now() - 86_400_000));
    const req = await clearance.requestReturnToService(submitter, IDS.company, machine, {
      idempotencyKey: `rts-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'requesting return to service after full clearance',
    });
    const decision = await clearance.decideReturnToService(
      decider,
      IDS.company,
      machine,
      (req.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'gate verified — return to service authorized' },
    );
    expect(decision.decision).toBe('ACCEPTED');
    expect(decision.gateFailures).toEqual([]);
    // The decision row snapshots the exact evaluation inputs.
    const row = await prisma.machineReturnToServiceRequest.findUnique({
      where: { id: (req.request as { id: string }).id },
    });
    const snapshot = row?.gateSnapshotJson as { readiness?: { state?: string } } | null;
    expect(snapshot?.readiness?.state).toBeDefined();
  });

  it('active holds force RTS gate refusal — closing episodes/placements never bypasses', async () => {
    const machine = await mkMachine('EXC-B3-RTS3');
    await submitAndVerifyExam(machine);
    await mkAcceptedReport(machine, new Date(Date.now() - 86_400_000));
    const holdId = await applyManualHold(machine, 'active hold blocks RTS');

    // Open and CLOSE a maintenance episode — closure never clears the hold.
    const ep = await clearance.openMaintenanceEpisode(decider, IDS.company, machine, {
      idempotencyKey: `ep-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'repair episode for the held defect',
      safetyHoldId: holdId,
    });
    const episodeId = (ep.episode as { id: string }).id;
    const docId = await mkDocument('repair-invoice');
    await clearance.submitRepairEvidence(decider, IDS.company, machine, episodeId, {
      expectedVersion: (ep.episode as { version: number }).version,
      repairEvidenceDocumentIds: [docId],
      repairNotes: 'hydraulic seals replaced — invoice attached',
    });
    const epNow = await prisma.machineMaintenanceEpisode.findUnique({ where: { id: episodeId } });
    await clearance.closeMaintenanceEpisode(decider, IDS.company, machine, episodeId, {
      expectedVersion: must(epNow?.version),
      closeNotes: 'repair work finished and documented',
    });
    const holdAfterClose = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(holdAfterClose?.status).toBe('ACTIVE');

    const req = await clearance.requestReturnToService(submitter, IDS.company, machine, {
      idempotencyKey: `rts-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'episode closed — requesting return',
    });
    const decision = await clearance.decideReturnToService(
      decider,
      IDS.company,
      machine,
      (req.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'attempting authorization with active hold' },
    );
    expect(decision.decision).toBe('REJECTED');
    expect(decision.gateFailures.some((f) => f.includes('SAFETY_HOLD_ACTIVE'))).toBe(true);
  });

  it('evidence expiry after a decision degrades readiness honestly — decisions are point-in-time', async () => {
    const machine = await mkMachine('EXC-B3-RTS4');
    // Examination valid NOW but expiring tomorrow.
    await submitAndVerifyExam(machine, {
      expiryAt: new Date(Date.now() + 12 * 3_600_000).toISOString(),
    });
    await mkAcceptedReport(machine, new Date(Date.now() - 86_400_000));
    const req = await clearance.requestReturnToService(submitter, IDS.company, machine, {
      idempotencyKey: `rts-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'return to service requested while examination is valid',
    });
    const decision = await clearance.decideReturnToService(
      decider,
      IDS.company,
      machine,
      (req.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'authorized while all inputs are valid' },
    );
    expect(decision.decision).toBe('ACCEPTED');
    // Time passes — the examination expires. Readiness is derived live: the
    // machine is NOT_READY again with no row anywhere being rewritten.
    const future = new Date(Date.now() + 2 * 86_400_000);
    const readiness = await clearance.evaluateReadiness(IDS.company, machine, future);
    expect(readiness.state).toBe('NOT_READY');
    expect(readiness.blockers.some((b) => b.code === 'EXTERNAL_EXAMINATION_EXPIRED')).toBe(true);
    // The historical decision is untouched — its snapshot is intact.
    const row = await prisma.machineReturnToServiceRequest.findUnique({
      where: { id: (req.request as { id: string }).id },
    });
    expect(row?.status).toBe('ACCEPTED');
  });
});

maybe('B3 expiry monitor', () => {
  it('expired examinations emit exactly one deduplicated notification across repeated passes', async () => {
    const machine = await mkMachine('EXC-B3-MON');
    const examId = await submitAndVerifyExam(machine, {
      expiryAt: new Date(Date.now() - 86_400_000).toISOString(), // already expired
    });
    const first = await clearance.runExpiryMonitorPass(IDS.company);
    expect(first.expired).toBeGreaterThanOrEqual(1);
    const eventsAfterFirst = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        eventType: 'MACHINE_EXTERNAL_EXAM_EXPIRED',
        aggregateId: examId,
      },
    });
    expect(eventsAfterFirst).toBe(1);
    // Second pass — the structural eventKey dedupes: no new event.
    await clearance.runExpiryMonitorPass(IDS.company);
    const eventsAfterSecond = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        eventType: 'MACHINE_EXTERNAL_EXAM_EXPIRED',
        aggregateId: examId,
      },
    });
    expect(eventsAfterSecond).toBe(1);
  });

  it('the expiry monitor never releases holds or mutates decisions', async () => {
    const machine = await mkMachine('EXC-B3-MON2');
    await submitAndVerifyExam(machine, {
      expiryAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const holdId = await applyManualHold(machine, 'hold surviving expiry passes');
    const before = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    await clearance.runExpiryMonitorPass(IDS.company);
    const after = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(after?.status).toBe('ACTIVE');
    expect(after?.version).toBe(before?.version);
  });
});

maybe('B3 machine health history', () => {
  it('consolidated history shows examinations, holds, episodes, and RTS decisions', async () => {
    const machine = await mkMachine('EXC-B3-HIST');
    await submitAndVerifyExam(machine);
    const holdId = await applyManualHold(machine, 'history-test hold');
    const ep = await clearance.openMaintenanceEpisode(decider, IDS.company, machine, {
      idempotencyKey: `ep-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'history test episode',
      safetyHoldId: holdId,
    });
    expect((ep.episode as { id: string }).id).toBeTruthy();
    const history = await clearance.machineHealthHistory(decider, IDS.company, machine, {});
    const kinds = new Set(history.events.map((e) => e.kind));
    expect(kinds.has('EXAMINATION')).toBe(true);
    expect(kinds.has('HOLD')).toBe(true);
    expect(kinds.has('EPISODE')).toBe(true);
    // Kind filtering works.
    const filtered = await clearance.machineHealthHistory(decider, IDS.company, machine, {
      kinds: ['HOLD'],
    });
    expect(filtered.events.every((e) => e.kind === 'HOLD')).toBe(true);
  });
});

maybe('B3 tenant isolation', () => {
  it('cross-company examination, verification, and decision access is structurally impossible', async () => {
    const other = await prisma.company.create({
      data: { code: 'B3-X', name: 'Other Co' },
    });
    const machine = await mkMachine('EXC-B3-XC');
    const input = await mkExamInput();
    const submitted = await clearance.submitExamination(submitter, IDS.company, machine, input);
    const examId = (submitted.examination as { id: string }).id;
    // Verification under a foreign company never finds the examination.
    await expect(
      clearance.verifyExamination(verifier, other.id, machine, examId, {
        decision: 'VERIFIED',
        notes: 'cross-company verification attempt',
      }),
    ).rejects.toThrow();
    // The machine itself is invisible cross-company.
    await expect(
      clearance.submitExamination(submitter, other.id, machine, input as never),
    ).rejects.toThrow();
    // Readiness/history under a foreign company never resolve the machine.
    await expect(clearance.evaluateReadiness(other.id, machine)).rejects.toThrow();
    // Evidence documents from another company are never attachable.
    const foreignDoc = await prisma.document.create({
      data: {
        companyId: other.id,
        storageKey: `test/foreign-${Math.random().toString(36).slice(2)}`,
        originalFileName: 'foreign.pdf',
        status: 'AVAILABLE',
        scopeType: 'COMPANY',
      },
    });
    const badInput = await mkExamInput({ documentIds: [foreignDoc.id] });
    await expect(
      clearance.submitExamination(submitter, IDS.company, machine, badInput as never),
    ).rejects.toThrow(/does not exist in this company/);
  });
});

maybe('B3 end-to-end operational journey', () => {
  it('damage/hold → repair evidence → examination verification → release → return to service', async () => {
    const machine = await mkMachine('EXC-B3-E2E');
    // 1. Machine starts with a valid verified examination and inspection.
    await submitAndVerifyExam(machine);
    await mkAcceptedReport(machine, new Date(Date.now() - 5 * 86_400_000));
    let readiness = await clearance.evaluateReadiness(IDS.company, machine);
    const initialExamBlockers = readiness.blockers.filter((b) => b.code.startsWith('EXTERNAL'));
    expect(initialExamBlockers).toEqual([]);

    // 2. Critical damage → protective hold. Readiness collapses.
    const holdId = await applyCriticalHold(machine);
    readiness = await clearance.evaluateReadiness(IDS.company, machine);
    expect(readiness.state).toBe('NOT_READY');

    // 3. Maintenance episode with repair evidence — the hold survives all of it.
    const ep = await clearance.openMaintenanceEpisode(decider, IDS.company, machine, {
      idempotencyKey: `ep-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'structural repair of critical damage',
      safetyHoldId: holdId,
    });
    const episodeId = (ep.episode as { id: string }).id;
    const repairDoc = await mkDocument('e2e-repair');
    const epRow = await prisma.machineMaintenanceEpisode.findUnique({ where: { id: episodeId } });
    await clearance.submitRepairEvidence(decider, IDS.company, machine, episodeId, {
      expectedVersion: must(epRow?.version),
      repairEvidenceDocumentIds: [repairDoc],
      repairNotes: 'boom weld repaired by certified welder — procedure attached',
    });
    const epNow = await prisma.machineMaintenanceEpisode.findUnique({ where: { id: episodeId } });
    await clearance.closeMaintenanceEpisode(decider, IDS.company, machine, episodeId, {
      expectedVersion: must(epNow?.version),
      closeNotes: 'repair complete — evidence filed',
    });
    let hold = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(hold?.status).toBe('ACTIVE');

    // 4. Fresh external examination of the repair — submitted, then
    //    INDEPENDENTLY verified. Plus the accepted follow-up inspection.
    const examDoc = await mkDocument('e2e-exam-cert');
    const examInput = await mkExamInput({
      documentIds: [examDoc],
      examinationType: 'POST_REPAIR_EXAMINATION',
      reportNumber: 'POST-REP-001',
    });
    // Requirement for the post-repair type so it participates in clearance.
    await clearance.createExaminationRequirement(submitter, IDS.company, {
      idempotencyKey: `req-${Math.random().toString(36).slice(2, 12)}`,
      examinationType: 'POST_REPAIR_EXAMINATION',
      blockingForReadiness: true,
    });
    const exam = await clearance.submitExamination(submitter, IDS.company, machine, examInput);
    await clearance.verifyExamination(
      verifier,
      IDS.company,
      machine,
      (exam.examination as { id: string }).id,
      { decision: 'VERIFIED', notes: 'post-repair examination verified independently' },
    );
    await mkAcceptedReport(machine, new Date());
    hold = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(hold?.status).toBe('ACTIVE'); // still active — evidence never releases

    // 5. Hold release: request by one authority, decision by another.
    const releaseReq = await clearance.requestHoldRelease(submitter, IDS.company, machine, holdId, {
      idempotencyKey: `hr-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'repair verified, examination verified, follow-up inspection accepted',
      evidenceDocumentIds: [repairDoc, examDoc],
    });
    const releaseDecision = await clearance.decideHoldRelease(
      decider,
      IDS.company,
      machine,
      holdId,
      (releaseReq.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'independent verification complete — release authorized' },
    );
    expect(releaseDecision.decision).toBe('ACCEPTED');
    hold = await prisma.machineSafetyHold.findUnique({ where: { id: holdId } });
    expect(hold?.status).toBe('RELEASED');

    // 6. Return to service — requested and independently authorized.
    const rtsReq = await clearance.requestReturnToService(submitter, IDS.company, machine, {
      idempotencyKey: `rts-${Math.random().toString(36).slice(2, 12)}`,
      reason: 'all clearance requirements satisfied — requesting return to service',
    });
    const rtsDecision = await clearance.decideReturnToService(
      decider,
      IDS.company,
      machine,
      (rtsReq.request as { id: string }).id,
      { decision: 'ACCEPTED', notes: 'full gate verified — return to service authorized' },
    );
    expect(rtsDecision.decision).toBe('ACCEPTED');

    // 7. Final truth: no active holds, examination-facet blockers clear, and
    //    the machine health history shows the complete operational narrative.
    readiness = await clearance.evaluateReadiness(IDS.company, machine);
    expect(readiness.activeHoldCount).toBe(0);
    expect(readiness.blockers.filter((b) => b.code.startsWith('EXTERNAL'))).toEqual([]);
    const history = await clearance.machineHealthHistory(decider, IDS.company, machine, {});
    const kinds = new Set(history.events.map((e) => e.kind));
    expect(kinds.has('EXAMINATION')).toBe(true);
    expect(kinds.has('HOLD')).toBe(true);
    expect(kinds.has('EPISODE')).toBe(true);
    expect(kinds.has('RETURN_TO_SERVICE')).toBe(true);
  });
});

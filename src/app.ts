import Fastify, { type FastifyInstance } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import rateLimit from '@fastify/rate-limit';
import { ForbiddenError } from './common/errors/app-error.js';
import configPlugin from './plugins/config.js';
import requestContextPlugin from './plugins/request-context.js';
import errorHandlerPlugin from './plugins/error-handler.js';
import prismaPlugin from './plugins/prisma.js';
import redisPlugin from './plugins/redis.js';
import authenticationPlugin from './plugins/authentication.js';
import authorizationPlugin from './plugins/authorization.js';
import healthRoutes from './modules/health/routes.js';
import authRoutes from './modules/auth/routes.js';
import cors from '@fastify/cors';
import { RedisUserProfileCache, InMemoryUserProfileCache } from './modules/auth/cache.js';
import websocketPlugin from '@fastify/websocket';
import { PrismaNotificationUnitOfWork } from './modules/notification/repository.js';
import { NotificationService } from './modules/notification/service.js';
import { NotificationWorker } from './modules/notification/worker.js';
import { NotificationGateway } from './modules/notification/ws-gateway.js';
import {
  RedisNotificationPublisher,
  RedisTicketStore,
} from './modules/notification/redis-adapters.js';
import { notificationRoutes } from './modules/notification/routes.js';
import notificationWorkerPlugin from './plugins/notification-worker.js';
import getCachePlugin from './modules/cache/plugin.js';
import { ResponseCacheService } from './modules/cache/service.js';
import {
  CacheInvalidationWorker,
  bindInvalidationRuntime,
} from './modules/cache/invalidation.js';
import { OrganizationService } from './modules/organization/service.js';
import { DelegationService } from './modules/organization/delegation.js';
import { delegationRoutes } from './modules/organization/delegation-routes.js';
import { DepartmentService } from './modules/department/service.js';
import { organizationRoutes } from './modules/organization/routes.js';
import { departmentRoutes } from './modules/department/routes.js';
import { PrismaOrgUnitOfWork } from './modules/organization/repository.js';
import { PrismaDepartmentUnitOfWork } from './modules/department/repository.js';
import { PrismaEmployeeUnitOfWork } from './modules/employee/repository.js';
import { EmployeeService } from './modules/employee/service.js';
import { employeeRoutes } from './modules/employee/routes.js';
import { EmployeeAccessService } from './modules/employee/access.js';
import { PrismaEmployeeDocumentRepository } from './modules/employee/document-repository.js';
import { EmployeeDocumentService } from './modules/employee/document-service.js';
import { DocumentService } from './modules/document/service.js';
import { PrismaDocumentUnitOfWork } from './modules/document/repository.js';
import { LocalDiskStorage } from './modules/document/storage.js';
import multipartPlugin from './plugins/multipart.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformService } from './modules/platform/service.js';
import { platformRoutes } from './modules/platform/routes.js';
import { PrismaPlatformUnitOfWork } from './modules/platform/repository.js';
import type { ScopeTarget } from './modules/access-control/service.js';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { ComplianceService } from './modules/compliance/service.js';
import { complianceRoutes } from './modules/compliance/routes.js';
import { operationAssignmentRoutes } from './modules/operation/routes.js';
import { OperationAssignmentService } from './modules/operation/assignment.js';
import { FormService } from './modules/form/service.js';
import { formRoutes } from './modules/form/routes.js';
import { PrismaFormUnitOfWork } from './modules/form/repository.js';
import { AttendanceService } from './modules/attendance/service.js';
import { ClockInReminderService } from './modules/attendance/clock-in-reminder.js';
import { attendanceRoutes } from './modules/attendance/routes.js';
import { MonthlyAttendanceReportService } from './modules/attendance/monthly-report.js';
import { DashboardService } from './modules/dashboard/service.js';
import { dashboardRoutes } from './modules/dashboard/routes.js';
import { PrismaAttendanceUnitOfWork } from './modules/attendance/repository.js';
import { AttendanceWorker } from './modules/attendance/worker.js';
import {
  TvtReminderService,
  PrismaTvtReminderUnitOfWork,
} from './modules/attendance/tvt-reminder.js';
import { tvtReminderRoutes } from './modules/attendance/tvt-reminder-routes.js';
import attendanceWorkerPlugin from './plugins/attendance-worker.js';
import machineInspectionWorkerPlugin from './plugins/machine-inspection-worker.js';
import { MachineInspectionWorker } from './modules/machinery/inspection/worker.js';
import { LeaveService } from './modules/leave/service.js';
import { leaveRoutes } from './modules/leave/routes.js';
import { PrismaLeaveUnitOfWork } from './modules/leave/repository.js';
import { ScheduleService } from './modules/schedule/service.js';
import { scheduleRoutes } from './modules/schedule/routes.js';
import { PrismaScheduleUnitOfWork } from './modules/schedule/repository.js';
import { AuditService } from './modules/audit/service.js';
import { auditRoutes } from './modules/audit/routes.js';
import { approvalRoutes } from './modules/approval/routes.js';
import { ApprovalService } from './modules/approval/service.js';
import { PrismaApprovalUnitOfWork } from './modules/approval/repository.js';
import { financeRoutes } from './modules/finance/routes.js';
import { FinanceService } from './modules/finance/service.js';
import { PrismaFinanceUnitOfWork } from './modules/finance/repository.js';
import { walletRoutes } from './modules/wallet/routes.js';
import { WalletService } from './modules/wallet/service.js';
import { PrismaWalletUnitOfWork } from './modules/wallet/repository.js';
import { safetyRoutes } from './modules/safety/routes.js';
import { safetyRecordRoutes } from './modules/safety/records/routes.js';
import { safetyDashboardRoutes } from './modules/safety/dashboard/routes.js';
import { SafetyDashboardService } from './modules/safety/dashboard/service.js';
import { SafetyRecordService } from './modules/safety/records/service.js';
import { SafetyService } from './modules/safety/service.js';
import { mediaRoutes } from './modules/document/media-routes.js';
import { machineryRoutes } from './modules/machinery/routes.js';
import { MachinerySetupService } from './modules/machinery/setup-service.js';
import { MachineService } from './modules/machinery/machine-service.js';
import { PrismaMachineryUnitOfWork } from './modules/machinery/repository.js';
import { makeMachineryDownloadGuard } from './modules/machinery/download-guard.js';
import { makePrivilegedAdminProbe } from './modules/machinery/privileged-admin.js';
import { MachineHealthService } from './modules/machinery/health/service.js';
import { MachineLibraryProvisioningService } from './modules/machinery/health/provisioning.js';
import { MachineryScopedCategoryService } from './modules/machinery/scoped-category-service.js';
import { MachineHealthResolution } from './modules/machinery/health/resolution.js';
import { machineHealthRoutes } from './modules/machinery/health/routes.js';
import { machineCompetencyRoutes } from './modules/machinery/competency-routes.js';
import { MachineCompetencyService } from './modules/machinery/competency-service.js';
import { machineOperatorRoutes } from './modules/machinery/operator-routes.js';
import { MachineOperatorService } from './modules/machinery/operator-service.js';
import { machineWorkReportRoutes } from './modules/machinery/work-report-routes.js';
import { MachineWorkReportService } from './modules/machinery/work-report-service.js';
import { machineCompletionReviewRoutes } from './modules/machinery/completion-review-routes.js';
import { MachineCompletionReviewService } from './modules/machinery/completion-review-service.js';
import { MachineInspectionService } from './modules/machinery/inspection/service.js';
import { machineInspectionRoutes } from './modules/machinery/inspection/routes.js';
import { MachineInspectionPlanService } from './modules/machinery/inspection/plan-service.js';
import { MachineInspectionMaterializationService } from './modules/machinery/inspection/plan-materialization.js';
import { MachineInspectionReminderService } from './modules/machinery/inspection/plan-reminders.js';
import { MachineClearanceService } from './modules/machinery/inspection/clearance-service.js';
import { machineClearanceRoutes } from './modules/machinery/inspection/clearance-routes.js';
import { MachineAvailabilityService } from './modules/machinery/availability-service.js';
import { machineAvailabilityRoutes } from './modules/machinery/availability-routes.js';
import { MachineOversightService } from './modules/machinery/oversight-service.js';
import { machineOversightRoutes } from './modules/machinery/oversight-routes.js';
import { MachineDashboardService } from './modules/machinery/dashboard/service.js';
import { machineDashboardRoutes } from './modules/machinery/dashboard/routes.js';
import { SelfApprovalPolicyService } from './modules/policy/self-approval-service.js';
import { selfApprovalPolicyRoutes } from './modules/policy/self-approval-routes.js';
import { MachineScheduleGridService } from './modules/machinery/schedule-grid-service.js';
import { machineScheduleGridRoutes } from './modules/machinery/schedule-grid-routes.js';
import { MachineRequestService } from './modules/machinery/request-service.js';
import { machineRequestRoutes } from './modules/machinery/request-routes.js';
import { MachineAllocationService } from './modules/machinery/allocation-service.js';
import { machineAllocationRoutes } from './modules/machinery/allocation-routes.js';
import { MachineBookingMonitoringService } from './modules/machinery/monitoring-service.js';
import { machineBookingMonitoringRoutes } from './modules/machinery/monitoring-routes.js';
import { MachineBookingMonitorWorker } from './modules/machinery/monitoring-worker.js';
import { MachineFuelService } from './modules/machinery/fuel/service.js';
import { MachineFuelConsumptionService } from './modules/machinery/fuel/consumption-service.js';
import { MachineFuelReconciliationService } from './modules/machinery/fuel/reconciliation-service.js';
import { machineFuelRoutes } from './modules/machinery/fuel/routes.js';
import { machineFuelConsumptionRoutes } from './modules/machinery/fuel/consumption-routes.js';
import { MachineFuelAlertWorker } from './modules/machinery/fuel/worker.js';
import { MachineFuelRecomputeWorker } from './modules/machinery/fuel/recompute-worker.js';
import machineBookingMonitorWorkerPlugin from './plugins/machine-booking-monitor-worker.js';
import { machineInspectionPlanRoutes } from './modules/machinery/inspection/plan-routes.js';
import { PrismaSafetyUnitOfWork } from './modules/safety/repository.js';
import { sequenceRoutes } from './modules/sequence/routes.js';
import { SequenceService } from './modules/sequence/service.js';
import { PrismaSequenceUnitOfWork } from './modules/sequence/repository.js';
import { tvtRoutes } from './modules/tvt/routes.js';
import { TvtService } from './modules/tvt/service.js';
import { PrismaTvtUnitOfWork } from './modules/tvt/repository.js';
import { labourRoutes } from './modules/labour/routes.js';
import { LabourService } from './modules/labour/service.js';
import { PrismaLabourUnitOfWork } from './modules/labour/repository.js';
import {
  buildSignedLabourDocumentUrl,
  buildSignedLabourPhotoUrl,
  verifySignedLabourPhotoUrl,
} from './modules/labour/photo-url.js';
import {
  OnboardingReminderWorker,
  onboardingReminderWorkerPlugin,
} from './modules/labour/onboarding-reminder-worker.js';
import { walletFundingDecisionHook } from './modules/wallet/decision-hook.js';
import { MailService } from './modules/mail/service.js';
import { mailRoutes } from './modules/mail/routes.js';
import { AuthService } from './modules/auth/service.js';
import { MfaService, type MfaTokenPayload } from './modules/auth/mfa.js';
import { makeAuthRepos, PrismaAuthUnitOfWork } from './modules/auth/repository.js';
import { AccessControlService } from './modules/access-control/service.js';
import { makeAccessRepository } from './modules/access-control/repository.js';
import type { PrincipalContext } from './plugins/authentication.js';

// Per-operation documentation — keyed "METHOD /path" (api prefix stripped).
// Summaries/descriptions document real behavior; permission is appended to
// the description so the doc stays truthful without a parallel contract.
const OPERATION_DOCS: Record<
  string,
  { summary: string; description?: string; permission?: string }
> = {
  'GET /health': { summary: 'Liveness probe (unauthenticated)' },
  'GET /ready': { summary: 'Readiness probe (unauthenticated)' },
  'POST /auth/login': {
    summary: 'Password login — issues access + refresh tokens',
    description: 'Unauthenticated; rate-limited per loginId+IP.',
  },
  'POST /auth/refresh': { summary: 'Rotate refresh token' },
  'POST /auth/logout': { summary: 'Invalidate the current session', permission: 'authenticated' },
  'POST /auth/mfa/verify': {
    summary: 'Verify 2FA OTP code and complete login',
    description: 'Unauthenticated; completes login using challenge mfaToken and 6-digit OTP code.',
  },
  'POST /auth/mfa/send-otp': {
    summary: 'Resend 2FA verification code',
    description: 'Unauthenticated; rate-limited. Generates and sends a new OTP for the challenge.',
  },
  'GET /auth/mfa/status': {
    summary: 'Get 2FA status for authenticated user',
    permission: 'authenticated',
  },
  'POST /auth/mfa/setup': {
    summary: 'Request 2FA registration setup (sends OTP code to registered email)',
    permission: 'authenticated',
  },
  'POST /auth/mfa/enable': {
    summary: 'Enable or confirm 2FA (Email OTP) for authenticated user',
    permission: 'authenticated',
  },
  'POST /auth/mfa/disable': {
    summary: 'Disable 2FA for authenticated user',
    permission: 'authenticated',
  },
  'POST /auth/change-password': {
    summary: 'Change password for authenticated user',
    permission: 'authenticated',
  },
  'GET /auth/me': {
    summary:
      'Get current authenticated user profile, roles, permissions, and scope assignments (cached)',
    permission: 'authenticated',
  },
  'GET /profile': {
    summary:
      'Get aggregated profile of authenticated user including employee, attendance, and leave details',
    permission: 'authenticated',
  },
  'POST /auth/claim': {
    summary: 'Consume a one-time claim code and set password',
  },
  'GET /auth/claim/verify': {
    summary: 'Verify claim code validity and return company info',
    description: 'Unauthenticated; rate-limited.',
  },
  'POST /auth/claim/onboard': {
    summary: 'Onboard Company',
    description:
      'Unauthenticated; rate-limited. Sets password, updates company, and creates HeadOffice. ' +
      'The Head Office body shares the POST /org/head-offices structured-address contract; ' +
      'isPrimary is NOT client-controlled — the first head office is always the company primary.',
  },
  'GET /org/company': { summary: 'Read own company profile', permission: 'ORG_COMPANY_READ' },
  // Diesel/Fuel F1 — storage, stock accounting, transfers, low-stock alerts.
  'POST /machinery/fuel/storages': {
    summary: 'Create diesel storage at an authorized site',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STORAGE_MANAGE',
  },
  'GET /machinery/fuel/storages': {
    summary: 'List fuel storages visible to the caller (scoped + operation-filtered)',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/storages/{storageId}': {
    summary: 'Fuel storage detail',
    permission: 'MACHINERY_FUEL_READ',
  },
  'PATCH /machinery/fuel/storages/{storageId}': {
    summary: 'Update storage configuration incl. low-stock thresholds (re-evaluates alert state)',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STORAGE_MANAGE',
  },
  'POST /machinery/fuel/storages/{storageId}/deactivate': {
    summary:
      'Deactivate storage — blocked by nonzero balance, pending decisions, or unresolved transfers',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STORAGE_MANAGE',
  },
  'POST /machinery/fuel/storages/{storageId}/reactivate': {
    summary: 'Reactivate a deactivated storage',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STORAGE_MANAGE',
  },
  'POST /machinery/fuel/storages/{storageId}/opening-balance': {
    summary: 'Count-backed opening initialization (exactly once; zero is a valid explicit opening)',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_RECEIVE',
  },
  'GET /machinery/fuel/storages/{storageId}/position': {
    summary: 'Stock position — current, asPosted(seq/time) and asObserved(physical-time) flavours',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/storages/{storageId}/ledger': {
    summary: 'Immutable stock ledger, newest-first cursor pagination',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/storages/{storageId}/summary': {
    summary: 'Bounded period summary aggregated by entry type',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/ledger-entries/{entryId}': {
    summary: 'Single ledger entry with reversal linkage',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'POST /machinery/fuel/storages/{storageId}/receipts': {
    summary: 'Create supplier receipt draft (actual quantity separate from supplier-stated)',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_RECEIVE',
  },
  'GET /machinery/fuel/storages/{storageId}/receipts': {
    summary: 'List receipts for a storage',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/receipts/{receiptId}': {
    summary: 'Receipt detail',
    permission: 'MACHINERY_FUEL_READ',
  },
  'PATCH /machinery/fuel/receipts/{receiptId}': {
    summary: 'Edit receipt draft — full replacement of editable fields',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_RECEIVE',
  },
  'POST /machinery/fuel/receipts/{receiptId}/post': {
    summary: 'Post receipt — stock increases by exactly the actual quantity, atomically',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_RECEIVE',
  },
  'POST /machinery/fuel/receipts/{receiptId}/discard': {
    summary: 'Discard a receipt draft — never affects stock',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_RECEIVE',
  },
  'POST /machinery/fuel/storages/{storageId}/counts': {
    summary: 'Record a physical stock count pinned to the current ledger version',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_ADJUST',
  },
  'GET /machinery/fuel/storages/{storageId}/counts': {
    summary: 'List stock counts for a storage',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/counts/{countId}': {
    summary: 'Count detail incl. movements-after-pin staleness exposure',
    permission: 'MACHINERY_FUEL_READ',
  },
  'POST /machinery/fuel/counts/{countId}/review': {
    summary: 'Accept or reject a count — never the counter themselves',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_VARIANCE_REVIEW',
  },
  'POST /machinery/fuel/storages/{storageId}/adjustments': {
    summary: 'Propose a gain/loss adjustment with reason and evidence — never moves stock',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_ADJUST',
  },
  'GET /machinery/fuel/storages/{storageId}/adjustments': {
    summary: 'List adjustment proposals for a storage',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/adjustments/{adjustmentId}': {
    summary: 'Adjustment detail',
    permission: 'MACHINERY_FUEL_READ',
  },
  'POST /machinery/fuel/adjustments/{adjustmentId}/decide': {
    summary:
      'Approve/reject an adjustment — independent reviewer only; approval posts exactly one movement',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_VARIANCE_REVIEW',
  },
  'POST /machinery/fuel/storages/{storageId}/reversals': {
    summary: 'Propose a compensating reversal of an erroneous ledger entry',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSACTION_REVERSAL_REQUEST',
  },
  'GET /machinery/fuel/storages/{storageId}/reversals': {
    summary: 'List reversal proposals for a storage',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/reversals/{reversalId}': {
    summary: 'Reversal detail',
    permission: 'MACHINERY_FUEL_READ',
  },
  'POST /machinery/fuel/reversals/{reversalId}/decide': {
    summary: 'Approve/reject a reversal — machinery membership required, proposer excluded',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE',
  },
  'POST /machinery/fuel/transfers': {
    summary: 'Create a storage-to-storage transfer draft',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSFER_RECORD',
  },
  'GET /machinery/fuel/transfers': {
    summary: 'List transfers touching caller-visible storages',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/transfers/{transferId}': {
    summary: 'Transfer detail with received/returned/loss conservation fields',
    permission: 'MACHINERY_FUEL_READ',
  },
  'POST /machinery/fuel/transfers/{transferId}/dispatch': {
    summary: 'Dispatch — source stock decreases now, transfer goes in-transit',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSFER_RECORD',
  },
  'POST /machinery/fuel/transfers/{transferId}/receive': {
    summary: 'Record destination receipt — destination stock increases by actual quantity only',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_STOCK_RECEIVE',
  },
  'POST /machinery/fuel/transfers/{transferId}/return-to-source': {
    summary: 'Record dispatched fuel physically returning to the source storage',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSFER_RECORD',
  },
  'POST /machinery/fuel/transfers/{transferId}/close': {
    summary:
      'Close a transfer — every litre must be received, returned, or accepted as documented loss',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSFER_RECORD',
  },
  'POST /machinery/fuel/transfers/{transferId}/cancel': {
    summary: 'Cancel a transfer draft before dispatch',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_TRANSFER_RECORD',
  },
  'GET /machinery/fuel/alerts': {
    summary: 'List low-stock alert episodes (one durable OPEN episode per storage)',
    permission: 'MACHINERY_FUEL_READ',
  },
  'POST /machinery/fuel/alerts/{episodeId}/acknowledge': {
    summary: 'Acknowledge a low-stock episode — recorded, not a resolution',
    permission: 'MACHINERY_FUEL_READ',
  },
  'GET /machinery/fuel/settings': {
    summary: 'Read company fuel settings',
    permission: 'MACHINERY_FUEL_READ',
  },
  'PUT /machinery/fuel/settings': {
    summary:
      'Update company fuel settings (direct-issue policy, totalizer tolerance, auto-approval threshold, email opt-in)',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_RULES_CONFIGURE',
  },
  // Diesel/Fuel F2 — machine requests, dispensing, acknowledgement, returns, disputes.
  'POST /machinery/fuel/requests': {
    summary:
      'Create a machine diesel request (draft or submitted); machine mandatory and diesel-compatible',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_REQUEST_CREATE',
  },
  'GET /machinery/fuel/requests': {
    summary: 'List fuel requests — requester view (mine), reviewer inbox, or scoped filters',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_REQUEST_VIEW',
  },
  'GET /machinery/fuel/requests/{requestId}': {
    summary: 'Fuel request detail incl. issue history and remaining issuable balance',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_REQUEST_VIEW (or requester)',
  },
  'PATCH /machinery/fuel/requests/{requestId}': {
    summary: 'Edit a DRAFT request — requester only',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_REQUEST_UPDATE (requester)',
  },
  'POST /machinery/fuel/requests/{requestId}/submit': {
    summary: 'Submit a DRAFT request for review — requester only',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_REQUEST_SUBMIT (requester)',
  },
  'POST /machinery/fuel/requests/{requestId}/decide': {
    summary: 'Approve / partially approve / reject a submitted request — never the requester',
    permission: 'MACHINERY_FUEL_MANAGE + decision-specific op (APPROVE|PARTIALLY_APPROVE|REJECT)',
  },
  'POST /machinery/fuel/requests/{requestId}/cancel': {
    summary: 'Cancel a request before any issue has posted — requester only',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_REQUEST_CANCEL (requester)',
  },
  'POST /machinery/fuel/requests/{requestId}/close-remainder': {
    summary: 'Relinquish the unissued approved remainder — posted issues stay posted',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_REQUEST_CANCEL (requester)',
  },
  'POST /machinery/fuel/issues': {
    summary:
      'Post a dispense — stock debit + issue + machine fill + request total, one transaction',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_ISSUE_RECORD',
  },
  'GET /machinery/fuel/issues/{issueId}': {
    summary: 'Issue detail with fill evidence and dispute linkage',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/issues/{issueId}/voucher': {
    summary: 'Printable voucher payload assembled server-side',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_VOUCHER_PRINT',
  },
  'POST /machinery/fuel/issues/{issueId}/acknowledge': {
    summary: 'Recipient/operator confirms or disputes physical receipt — never a stock movement',
    permission:
      'authenticated recipient/operator, or MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_RECEIPT_CONFIRM (witnessed)',
  },
  'GET /machinery/fuel/storages/{storageId}/issues': {
    summary: 'Storage dispensing history',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/machines/{machineId}/fills': {
    summary: 'Machine fill and level-observation history',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'POST /machinery/fuel/returns': {
    summary: 'Record a measured physical return — machine-to-store or storage-to-supplier',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_RETURN_RECORD',
  },
  'GET /machinery/fuel/storages/{storageId}/returns': {
    summary: 'List physical returns for a storage',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/returns/{returnId}': {
    summary: 'Return detail with ledger linkage',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/disputes': {
    summary: 'List acknowledgement disputes (raiser or ledger-view authority)',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/disputes/{disputeId}': {
    summary: 'Dispute detail with issue linkage',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW (or raiser)',
  },
  'POST /machinery/fuel/disputes/{disputeId}/resolve': {
    summary:
      'Resolve a dispute — link an approved adjustment/reversal, a posted return, or a documented no-movement acceptance',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_VARIANCE_REVIEW',
  },
  // Diesel/Fuel F3 — observations, external fills, consumption cycles.
  'POST /machinery/fuel/machines/{machineId}/level-observations': {
    summary: 'Record an independent measured/estimated fuel-level observation with evidence',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_LEVEL_RECORD',
  },
  'GET /machinery/fuel/machines/{machineId}/level-observations': {
    summary: 'Machine level-observation history (cursor-paginated)',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'POST /machinery/fuel/machines/{machineId}/external-fills': {
    summary: 'Record an external/vendor fill — never debits site stock, no ledger movement',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_ISSUE_RECORD',
  },
  'POST /machinery/fuel/machines/{machineId}/consumption-cycles': {
    summary: 'Compute a consumption cycle — immutable revision in a supersession chain',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_CONSUMPTION_RECORD',
  },
  'GET /machinery/fuel/machines/{machineId}/consumption-cycles': {
    summary: 'List consumption cycles for a machine (currentOnly filter, cursor)',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/consumption-cycles/{cycleId}': {
    summary: 'Consumption cycle detail with full inputsJson provenance + revision chain',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'POST /machinery/fuel/consumption-cycles/{cycleId}/review': {
    summary:
      'Review a cycle — REVIEWED or VARIANCE_FLAGGED (an investigation trigger, never an accusation)',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_CONSUMPTION_REVIEW',
  },
  'GET /machinery/fuel/machines/{machineId}/consumption-summary': {
    summary:
      'Aggregate consumption — total litres / total qualifying hours over non-overlapping current cycles',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_CONSUMPTION_REPORT_VIEW',
  },
  // Diesel/Fuel F4 — offline reconciliation cases.
  'POST /machinery/fuel/reconciliation-cases': {
    summary: 'Capture physically dispensed fuel whose posting failed — durable evidence case',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_ISSUE_RECORD',
  },
  'GET /machinery/fuel/reconciliation-cases': {
    summary: 'List reconciliation cases (status/storage/machine filters, cursor)',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'GET /machinery/fuel/reconciliation-cases/{caseId}': {
    summary: 'Reconciliation case detail with declared payload + retry history',
    permission: 'MACHINERY_FUEL_READ + MACHINERY_FUEL_LEDGER_VIEW',
  },
  'POST /machinery/fuel/reconciliation-cases/{caseId}/retry': {
    summary: 'Re-execute the exact declared posting — stock is never invented to permit a retry',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_ISSUE_RECORD',
  },
  'POST /machinery/fuel/reconciliation-cases/{caseId}/resolve': {
    summary:
      'Resolve a case — link an approved adjustment or document why posting is no longer required (creator cannot resolve)',
    permission: 'MACHINERY_FUEL_MANAGE + MACHINERY_FUEL_VARIANCE_REVIEW',
  },
  'GET /sequences': {
    summary: 'List company code sequences and next formatted previews',
    permission: 'COMPANY_OWNER | HO_ADMIN',
  },
  'PATCH /sequences/:entityKey': {
    summary: 'Update a company code sequence format, padding, nextNumber, or reset policy',
    permission: 'COMPANY_OWNER | HO_ADMIN',
  },
  'POST /sequences/:entityKey/preview': {
    summary: 'Preview a formatted code for a sequence configuration',
    permission: 'COMPANY_OWNER | HO_ADMIN',
  },
  'POST /media/upload': {
    summary: 'Upload any image and receive a direct signed URL + reusable documentId',
    permission: 'authenticated (company member)',
  },
  'GET /media/:id': {
    summary: 'Stream an uploaded image via signed URL or Bearer token',
    permission: 'signed URL or authenticated company member',
  },
  'GET /org/company/delegations': {
    summary: 'Read company delegation switches',
    description:
      'Delegation switches are all OFF by default and only ever amplify ' +
      'holders of the matching SCOPED permission inside their assigned ' +
      'project/site — they never grant company-wide or sibling access.',
    permission: 'ORG_COMPANY_READ',
  },
  'PATCH /org/company/delegations': {
    summary: 'Update company delegation switches',
    description:
      'siteCreate/siteUpdate delegate site administration; deptManage ' +
      'delegates project- and site-scoped department administration ' +
      '(company/HO departments are never delegated). expectedVersion guards ' +
      'optimistic concurrency (409 on stale).',
    permission: 'ORG_COMPANY_UPDATE',
  },
  'PATCH /org/company': {
    summary: 'Update company profile (optimistic version)',
    permission: 'ORG_COMPANY_UPDATE',
  },
  'POST /org/company/status': {
    summary: 'Transition company status',
    permission: 'ORG_COMPANY_STATUS',
  },
  'GET /org/head-offices': {
    summary: 'List head offices (cursor-paginated)',
    description: 'Deterministic cursor pagination on (createdAt,id); pass `cursor`.',
    permission: 'ORG_HEAD_OFFICE_READ',
  },
  'POST /org/head-offices': {
    summary: 'Create head office',
    description:
      'Structured operational address + contact fields; isPrimary=true promotes by replacement ' +
      'under the one-primary-per-company invariant.',
    permission: 'ORG_HEAD_OFFICE_CREATE',
  },
  'PATCH /org/head-offices/:id': {
    summary: 'Update head office',
    permission: 'ORG_HEAD_OFFICE_UPDATE',
  },
  'POST /org/head-offices/:id/status': {
    summary: 'Transition head office status',
    permission: 'ORG_HEAD_OFFICE_STATUS',
  },
  'GET /org/projects': {
    summary: 'List projects (cursor-paginated)',
    permission: 'ORG_PROJECT_READ',
  },
  'POST /org/projects': {
    summary: 'Create project',
    description:
      'headOfficeId is derived server-side from the active primary Head Office — ' +
      'never accepted from the body. Requires an active primary HO and company-wide ' +
      'FINANCE and ADMINISTRATION departments to already exist (422 otherwise). ' +
      'Supports the extended construction profile (client/contract, location, land, ' +
      'programme) plus optional nested landParcels, document links, external ' +
      'approvals, and an initialBudget — the latter requires FINANCE_BUDGET_MANAGE ' +
      'plus budget create/revise operations and produces a DRAFT revision in the ' +
      'same transaction (total computed server-side).',
    permission: 'ORG_PROJECT_CREATE',
  },
  'GET /org/projects/:id': {
    summary: 'Get project profile + registers',
    description:
      'Project row plus its landParcels, document register entries, and external ' +
      'approval records.',
    permission: 'ORG_PROJECT_READ',
  },
  'PATCH /org/projects/:id': {
    summary: 'Update project',
    description:
      'Patch semantics: absent keys untouched, explicit null clears the field. ' +
      'expectedVersion guards optimistic concurrency (409 on stale).',
    permission: 'ORG_PROJECT_UPDATE',
  },
  'POST /org/projects/:id/status': {
    summary: 'Transition project status',
    permission: 'ORG_PROJECT_STATUS',
  },
  'POST /org/projects/:id/parcels': {
    summary: 'Add land parcel to project',
    permission: 'ORG_PROJECT_UPDATE',
  },
  'GET /org/projects/:id/parcels': {
    summary: 'List project land parcels',
    permission: 'ORG_PROJECT_READ',
  },
  'POST /org/projects/:id/documents': {
    summary: 'Link an existing document to the project register',
    description:
      'documentId must reference an AVAILABLE Document in this company whose ' +
      'upload scope contains the project (COMPANY or the project itself). ' +
      'Carries drawing-register metadata: type, title, number, discipline, ' +
      'revision, issue date, link status.',
    permission: 'DOCUMENT_LINK',
  },
  'POST /org/projects/:id/documents/upload': {
    summary: 'Upload a file to the project register (multipart)',
    description:
      'multipart/form-data file field plus optional metadata fields ' +
      '(documentType, title, documentNumber, discipline, revision, issueDate, ' +
      'linkStatus). The Document is stored at PROJECT scope and linked in the ' +
      'project document register.',
    permission: 'DOCUMENT_UPLOAD',
  },
  'GET /org/projects/:id/documents': {
    summary: 'List project document register',
    permission: 'DOCUMENT_READ',
  },
  'PATCH /org/projects/:id/documents/:linkId': {
    summary: 'Update project document register metadata',
    permission: 'DOCUMENT_LINK',
  },
  'POST /org/projects/:id/approvals': {
    summary: 'Record external authority approval/registration',
    description:
      'Statutory/authority record (RERA, fire NOC, environmental clearance …) — ' +
      'distinct from internal workflow approvals. approvalType OTHER requires ' +
      'customType. No approval type is universally required.',
    permission: 'ORG_PROJECT_UPDATE',
  },
  'GET /org/projects/:id/approvals': {
    summary: 'List project external approvals',
    permission: 'ORG_PROJECT_READ',
  },
  'PATCH /org/projects/:id/approvals/:approvalId': {
    summary: 'Update external approval record',
    permission: 'ORG_PROJECT_UPDATE',
  },
  'GET /org/sites': { summary: 'List sites (cursor-paginated)', permission: 'ORG_SITE_READ' },
  'POST /org/sites': {
    summary: 'Create site',
    description:
      'Structured address fields (addressLine1/2, locality, city, district, state, pinCode, country). ' +
      'geoLatitude/geoLongitude form a required pair with range validation; geoFenceRadiusM (10-5000m) ' +
      'requires coordinates. Omitted timezone inherits the parent project timezone. ' +
      'Optional siteType, land/parcel, facilities, contact, and sensitive ' +
      'access/emergency fields (the latter two are written here but only ' +
      'readable with ORG_SITE_SENSITIVE_READ). landParcelId must reference a ' +
      'parcel of the same project. Authorization evaluates at the body ' +
      'projectId: a company-scope grant covers any project; a project-scoped ' +
      'grant additionally requires the company siteCreate delegation switch.',
    permission: 'ORG_SITE_CREATE',
  },
  'GET /org/sites/:id': {
    summary: 'Get site profile + document register',
    description:
      'accessInstructions and emergencyDetails are included only for holders ' +
      'of ORG_SITE_SENSITIVE_READ; omitted otherwise.',
    permission: 'ORG_SITE_READ',
  },
  'GET /org/projects/:id/effective-operations': {
    summary: 'Inspect effective operations within a project',
    description:
      'Lists which employees can perform which catalogue operations inside the ' +
      'project (and its sites), with source attribution: DEPARTMENT (inherited ' +
      'from an active dept enablement), DIRECT (explicit per-employee grant ' +
      'backed by dept enablement), or ROLE (PD/PI leadership coverage of ' +
      'leadership-inheritable ops). Keyset-paginated via cursor; only safe ' +
      'employee identity fields are returned.',
    permission: 'ORG_PROJECT_READ',
  },
  'GET /org/sites/:id/effective-operations': {
    summary: 'Inspect effective operations within a site',
    description:
      'Same shape as the project inspection endpoint, scoped to departments ' +
      'of the site plus leadership coverage inherited from the parent ' +
      "project's active PD/PI assignments.",
    permission: 'ORG_SITE_READ',
  },
  'GET /org/projects/:id/activity': {
    summary: 'Project activity feed (includes child sites)',
    description:
      'Audit events whose project scope is proven from server-side entity ' +
      'data — caller metadata never establishes scope, and events with ' +
      'unresolvable or security-sensitive entities are excluded. Keyset ' +
      'cursor on (occurredAt, id); sensitive changedFields values are ' +
      'redacted and audit metadata is never returned.',
    permission: 'ORG_PROJECT_READ',
  },
  'GET /org/sites/:id/activity': {
    summary: 'Site activity feed',
    description:
      'Same shape as the project activity feed, restricted to events ' +
      'provably scoped to this site.',
    permission: 'ORG_SITE_READ',
  },
  'POST /org/sites/:id/workforce/:employeeId/suspend': {
    summary: 'Suspend site workforce member',
    description:
      'Ends all ACTIVE memberships in departments scoped to THIS site ' +
      '(server-controlled endedAt, endReason=SUSPENDED). A project-only ' +
      'membership is not in scope. Body: reason (required, 1-500 chars, ' +
      'audit-only), expectedReturnDate (optional ISO date -> suspendUntil). ' +
      'Employee.status/Principal.status are never changed. Scoped callers ' +
      'need EMPLOYEE_MEMBER_MANAGE at this site plus the memberSuspend ' +
      'delegation switch; company-wide EMPLOYEE_MANAGE/' +
      'EMPLOYEE_MEMBER_MANAGE bypasses the switch. 409 WORKFORCE_NOT_ACTIVE ' +
      'when no active in-scope memberships; 409 AMBIGUOUS_PRIMARY when the ' +
      'remaining effective set would lack a primary.',
    permission: 'EMPLOYEE_MEMBER_MANAGE (scoped + memberSuspend) or company-wide',
  },
  'POST /org/sites/:id/workforce/:employeeId/exit': {
    summary: 'Permanently exit site workforce member',
    description:
      'Ends ACTIVE in-scope memberships with endReason=EXITED and appends a ' +
      'SiteWorkforceExit marker that blocks reinstatement of this episode. ' +
      'Rows already SUSPENDED keep their reason — history is never rewritten. ' +
      'Body: reason (required, 1-500 chars). Requires memberExit delegation ' +
      'switch (or company-wide EMPLOYEE_MANAGE/EMPLOYEE_MEMBER_MANAGE). ' +
      '409 ALREADY_EXITED on repeat exit; 404 when no in-scope rows exist.',
    permission: 'EMPLOYEE_MEMBER_MANAGE (scoped + memberExit) or company-wide',
  },
  'POST /org/sites/:id/workforce/:employeeId/reinstate': {
    summary: 'Reinstate suspended site workforce member',
    description:
      'Creates NEW membership rows for the whole eligible SUSPENDED set ' +
      '(ended rows are never reopened; supersededBy links them). ' +
      'All-or-nothing: any inactive, exit-marked, or out-of-scope department ' +
      'aborts the restore. Body: note (optional, <=500 chars). Requires the ' +
      'memberSuspend switch or company-wide admin. 409 NOTHING_TO_REINSTATE, ' +
      'ALREADY_EXITED, or AMBIGUOUS_PRIMARY as applicable.',
    permission: 'EMPLOYEE_MEMBER_MANAGE (scoped + memberSuspend) or company-wide',
  },
  'POST /org/projects/:id/workforce/:employeeId/suspend': {
    summary: 'Suspend project workforce member',
    description:
      'Same contract as the site suspend route; the affected set covers ' +
      'departments pinned to this project AND its child-site departments.',
    permission: 'EMPLOYEE_MEMBER_MANAGE (scoped + memberSuspend) or company-wide',
  },
  'POST /org/projects/:id/workforce/:employeeId/exit': {
    summary: 'Permanently exit project workforce member',
    description:
      'Same contract as the site exit route; the marker covers the whole ' +
      'project including child sites.',
    permission: 'EMPLOYEE_MEMBER_MANAGE (scoped + memberExit) or company-wide',
  },
  'POST /org/projects/:id/workforce/:employeeId/reinstate': {
    summary: 'Reinstate suspended project workforce member',
    description:
      'Same contract as the site reinstate route; restorable rows are those ' +
      'in project departments or child-site departments not covered by an ' +
      'exit marker.',
    permission: 'EMPLOYEE_MEMBER_MANAGE (scoped + memberSuspend) or company-wide',
  },
  'PATCH /org/sites/:id': {
    summary: 'Update site',
    description:
      'Patch semantics: absent keys untouched, explicit null clears the field. ' +
      'expectedVersion guards optimistic concurrency (409 on stale). A ' +
      'project/site-scoped ORG_SITE_UPDATE grant additionally requires the ' +
      'company siteUpdate delegation switch; company-scope grants are ' +
      'unaffected.',
    permission: 'ORG_SITE_UPDATE',
  },
  'POST /org/sites/:id/documents': {
    summary: 'Link an existing document to the site register',
    description:
      'documentId must reference an AVAILABLE Document whose scope contains ' +
      'the site (COMPANY, the parent project, or the site itself).',
    permission: 'DOCUMENT_LINK',
  },
  'POST /org/sites/:id/documents/upload': {
    summary: 'Upload a file to the site register (multipart)',
    description:
      'multipart/form-data file field plus optional register metadata fields. ' +
      'The Document is stored at SITE scope.',
    permission: 'DOCUMENT_UPLOAD',
  },
  'GET /org/sites/:id/documents': {
    summary: 'List site document register',
    permission: 'DOCUMENT_READ',
  },
  'PATCH /org/sites/:id/documents/:linkId': {
    summary: 'Update site document register metadata',
    permission: 'DOCUMENT_LINK',
  },
  'POST /org/sites/:id/status': {
    summary: 'Transition site status',
    permission: 'ORG_SITE_STATUS',
  },
  'GET /departments': { summary: 'List departments', permission: 'DEPARTMENT_READ' },
  'POST /departments': {
    summary: 'Create department',
    description:
      'category is a controlled construction-department enum (FINANCE, ADMINISTRATION, HR, ' +
      'PROCUREMENT, STORE, MACHINERY, SAFETY, QUALITY, SITE_ENGINEERING, KITCHEN, OPERATIONS, CUSTOM); ' +
      'categoryLabel is required when category=CUSTOM. scopeId is required for PROJECT/SITE scopes ' +
      'and omitted for COMPANY. baseHeadOfficeId is physical location only — never a permission scope. ' +
      'capabilityKey is an internal routing identifier. Authorization evaluates at the declared ' +
      'scopeType/scopeId: project/site-scoped mutations by non-company holders also require the ' +
      'company deptManage delegation switch; company departments keep the company-scope check.',
    permission: 'DEPARTMENT_CONFIGURE',
  },
  'GET /departments/:id': {
    summary: 'Get department detail (includes embedded base head office)',
    permission: 'DEPARTMENT_READ',
  },
  'PATCH /departments/:id': { summary: 'Update department', permission: 'DEPARTMENT_CONFIGURE' },
  'POST /departments/:id/status': {
    summary: 'Transition department status',
    permission: 'DEPARTMENT_CONFIGURE',
  },
  'GET /employees': {
    summary: 'List employees (cursor-paginated)',
    permission: 'EMPLOYEE_READ',
  },
  'POST /employees': { summary: 'Create employee profile', permission: 'EMPLOYEE_MANAGE' },
  'GET /employees/:id': { summary: 'Get employee profile', permission: 'EMPLOYEE_READ' },
  'PATCH /employees/:id': {
    summary: 'Update employee profile',
    description: 'Operational fields only; nullable-union fields clear the stored value.',
    permission: 'EMPLOYEE_MANAGE',
  },
  'GET /operations': {
    summary: 'Operation catalogue',
    description:
      'Global master list of work types an admin can enable on departments ' +
      '(finance payroll, billing, quotation, wallet, reports). Read-only rows ' +
      'seeded by migration — not per-company.',
    permission: 'OPERATION_READ',
  },
  'GET /departments/:id/operations': {
    summary: 'List enabled department operations',
    permission: 'DEPARTMENT_READ',
  },
  'POST /departments/:id/operations': {
    summary: 'Enable operation on a department',
    description:
      'operationKey must exist in the global catalogue and the department must be ACTIVE. ' +
      'Duplicate enablement conflicts (409).',
    permission: 'OPERATION_CONFIGURE',
  },
  'DELETE /departments/:id/operations/:operationKey': {
    summary: 'Disable operation on a department',
    permission: 'OPERATION_CONFIGURE',
  },
  'GET /employees/:id/operations': {
    summary: 'List employee assigned operations',
    permission: 'EMPLOYEE_READ',
  },
  'POST /employees/:id/operations': {
    summary: 'Assign operation to employee',
    description:
      'Strict subset rule: the operation must be enabled on at least one ACTIVE ' +
      'department the employee is a member of — membership is the work boundary.',
    permission: 'OPERATION_EMPLOYEE_ASSIGN',
  },
  'DELETE /employees/:id/operations/:operationKey': {
    summary: 'Revoke operation from employee',
    permission: 'OPERATION_EMPLOYEE_ASSIGN',
  },
  'GET /employees/:id/memberships': {
    summary: 'List department memberships (active + history)',
    description: 'Placement records only — membership never grants API permission.',
    permission: 'EMPLOYEE_READ',
  },
  'POST /employees/:id/memberships': {
    summary: 'Add department membership',
    description:
      'Targets an ACTIVE COMPANY/PROJECT/SITE department in the same company. ' +
      'isPrimary=true demotes the prior active primary in the same transaction.',
    permission: 'EMPLOYEE_MANAGE',
  },
  'PATCH /employees/:id/memberships/:membershipId': {
    summary: 'Set membership primary flag',
    permission: 'EMPLOYEE_MANAGE',
  },
  'POST /employees/:id/memberships/:membershipId/end': {
    summary: 'End membership (server timestamp)',
    permission: 'EMPLOYEE_MANAGE',
  },
  'POST /employees/:id/status': {
    summary: 'Activate/deactivate employee (atomic offboarding)',
    permission: 'EMPLOYEE_MANAGE',
  },
  'POST /employees/:id/invite': {
    summary: 'Invite profile-only employee — creates suspended account + one-time claim code',
    description:
      'Code returned once, never logged/stored raw; the employee claims via /auth/claim.',
    permission: 'EMPLOYEE_INVITE',
  },
  'POST /employees/:id/invite/resend': {
    summary: 'Reissue employee claim code (invalidates prior)',
    permission: 'EMPLOYEE_INVITE',
  },
  'GET /employees/:id/assignments': {
    summary: 'List active role assignments of an employee',
    permission: 'ROLE_ASSIGNMENT_READ',
  },
  'POST /employees/:id/assignments': {
    summary:
      'Grant a whitelisted tenant role (COMPANY_OWNER@COMPANY, HO_ADMIN@HEAD_OFFICE primary, PROJECT_DIRECTOR|PROJECT_INCHARGE@PROJECT — one active holder per project, covers project-scoped department operations across its sites)',
    permission: 'ACCESS_ROLE_ASSIGN',
  },
  'DELETE /employees/:id/assignments/:assignmentId': {
    summary: 'Revoke a role assignment',
    permission: 'ACCESS_ROLE_REVOKE',
  },
  'GET /employees/documents/expiring': {
    summary: 'List expiring employee documents',
    description: 'Lists employee certificates and licenses expiring within threshold days.',
    permission: 'EMPLOYEE_READ',
  },
  'POST /employees/:id/documents/upload': {
    summary: 'Upload and attach employee document (multipart)',
    description: 'Direct multipart file upload with metadata attachment.',
  },
  'POST /employees/:id/documents': {
    summary: 'Attach document to employee',
    description: 'Attach an existing documentId or base64 file to employee profile.',
  },
  'GET /employees/:id/documents': {
    summary: 'List employee documents',
    description: 'Lists all documents for an employee with optional type/status filters.',
  },
  'GET /employees/:id/documents/:docId': {
    summary: 'Get employee document details',
    description: 'Retrieves metadata for a specific employee document.',
  },
  'GET /employees/:id/documents/:docId/download': {
    summary: 'Download employee document',
    description: 'Streams the original document file with proper content-type.',
  },
  'PATCH /employees/:id/documents/:docId': {
    summary: 'Update employee document metadata',
    description: 'Updates document title, number, authority, or expiry date.',
    permission: 'EMPLOYEE_MANAGE',
  },
  'POST /employees/:id/documents/:docId/verify': {
    summary: 'Verify or reject employee document',
    description: 'Admin/supervisor verification or rejection of an employee document.',
    permission: 'EMPLOYEE_MANAGE',
  },
  'DELETE /employees/:id/documents/:docId': {
    summary: 'Delete employee document',
    description: 'Removes the document attachment from the employee profile.',
    permission: 'EMPLOYEE_MANAGE',
  },
  'GET /me/documents': {
    summary: 'List current user documents',
    description: 'Self-service endpoint listing documents for the authenticated user.',
  },
  'POST /me/documents/upload': {
    summary: 'Upload document for current user',
    description: 'Self-service multipart upload for the authenticated user.',
  },
  'GET /me/documents/:docId/download': {
    summary: 'Download current user document',
    description: 'Self-service download of a document belonging to the authenticated user.',
  },
  'GET /roles': {
    summary: 'List assignable tenant role templates and their required scope shapes',
    permission: 'ROLE_ASSIGNMENT_READ',
  },
  'GET /compliance-records': {
    summary: 'List company compliance records',
    permission: 'COMPLIANCE_READ',
  },
  'POST /compliance-records': {
    summary: 'Create compliance record (GST/TAN/licence/cert/insurance)',
    permission: 'COMPLIANCE_MANAGE',
  },
  'PATCH /compliance-records/:id': {
    summary: 'Update compliance record',
    permission: 'COMPLIANCE_MANAGE',
  },
  'POST /compliance-records/:id/status': {
    summary: 'Transition compliance record status',
    permission: 'COMPLIANCE_MANAGE',
  },
  'POST /compliance-records/:id/verify': {
    summary: 'Verify record (optional document attach)',
    permission: 'COMPLIANCE_MANAGE',
  },
  'GET /notifications': {
    summary: 'List own notifications (cursor-paginated)',
    permission: 'authenticated',
  },
  'POST /notifications/:id/read': {
    summary: 'Mark notification read',
    permission: 'authenticated',
  },
  'GET /notifications/ticket': {
    summary: 'Issue single-use WebSocket ticket',
    permission: 'authenticated',
  },
  'POST /platform/companies': {
    summary: 'Create customer company + first Company Admin (returns one-time claim code)',
    permission: 'PLATFORM_COMPANY_CREATE',
  },
  'GET /platform/companies': {
    summary: 'List customer companies',
    permission: 'PLATFORM_COMPANY_READ',
  },
  'POST /platform/companies/:companyId/claim-token': {
    summary: 'Reissue admin claim code (invalidates prior codes)',
    permission: 'PLATFORM_COMPANY_CREATE',
  },
  'GET /platform/companies/:companyId': {
    summary: 'Get customer company details, head offices, and admin info',
    permission: 'PLATFORM_COMPANY_READ',
  },
  'PATCH /platform/companies/:companyId': {
    summary: 'Update customer company profile from platform portal',
    permission: 'PLATFORM_COMPANY_CREATE',
  },
  'POST /platform/companies/:companyId/status': {
    summary: 'Transition customer company status (ACTIVE/SUSPENDED/ARCHIVED)',
    permission: 'PLATFORM_COMPANY_CREATE',
  },
  'POST /platform/companies/:companyId/impersonate': {
    summary: 'Impersonate company owner (Platform Admin only)',
    description:
      'Creates an impersonated session as the tenant company administrator. Records audit trail.',
    permission: 'PLATFORM_COMPANY_READ',
  },
  'GET /platform/operations': {
    summary: 'List global operations catalogue (Platform Admin)',
    permission: 'PLATFORM_COMPANY_READ',
  },
  'POST /platform/operations': {
    summary: 'Create global operation in master catalogue',
    permission: 'PLATFORM_COMPANY_CREATE',
  },
  'DELETE /platform/operations/:key': {
    summary: 'Delete global operation from master catalogue (fails if in use)',
    permission: 'PLATFORM_COMPANY_CREATE',
  },
  'GET /forms': { summary: 'List forms in company', permission: 'FORM_READ' },
  'POST /forms': { summary: 'Create draft form definition', permission: 'FORM_CONFIGURE' },
  'GET /forms/:id': { summary: 'Get form definition by ID', permission: 'FORM_READ' },
  'PATCH /forms/:id': { summary: 'Update draft form definition', permission: 'FORM_CONFIGURE' },
  'POST /forms/:id/status': {
    summary: 'Transition form status (DRAFT/ACTIVE/ARCHIVED)',
    permission: 'FORM_CONFIGURE',
  },
  'POST /forms/:id/publish': {
    summary: 'Publish form draft to immutable revision',
    permission: 'FORM_PUBLISH',
  },
  'GET /forms/:id/versions': {
    summary: 'List published revisions of a form',
    permission: 'FORM_READ',
  },
  'GET /attendance/policies': {
    summary: 'List attendance policies',
    permission: 'ATTENDANCE_READ',
  },
  'POST /attendance/policies': {
    summary: 'Create attendance policy',
    permission: 'ATTENDANCE_MANAGE',
  },
  'GET /attendance/policies/effective': {
    summary: 'Resolve effective attendance policy',
    permission: 'ATTENDANCE_READ',
  },
  'GET /attendance/policies/:id': {
    summary: 'Get attendance policy by ID',
    permission: 'ATTENDANCE_READ',
  },
  'PATCH /attendance/policies/:id': {
    summary: 'Update attendance policy',
    permission: 'ATTENDANCE_MANAGE',
  },
  'POST /attendance/punch-in': {
    summary: 'Punch In session with geofence validation',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/punch-out': {
    summary: 'Punch Out session and calculate work units',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/breaks/start': {
    summary: 'Start dynamic break',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/breaks/end': {
    summary: 'End active dynamic break',
    permission: 'ATTENDANCE_RECORD',
  },
  'GET /attendance/sessions/active': {
    summary: 'Get active in-progress attendance session',
    description:
      'Returns active session enriched with delay clock-in timing (if delayed) and clock-out time for proper 8 working hours.',
    permission: 'ATTENDANCE_READ',
  },
  'GET /attendance/sessions': {
    summary: 'List attendance sessions',
    permission: 'ATTENDANCE_READ',
  },
  'GET /attendance/sessions/:id': {
    summary: 'Get attendance session details',
    permission: 'ATTENDANCE_READ',
  },
  'POST /attendance/sessions/:id/regularize': {
    summary: 'Regularize attendance session',
    permission: 'ATTENDANCE_MANAGE',
  },
  'GET /attendance/daily-summary': {
    summary: 'Daily muster roll / hazri summary',
    permission: 'ATTENDANCE_READ',
  },
  'POST /attendance/kiosk/batch-punch-in': {
    summary: 'Batch punch in workers via kiosk',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/kiosk/batch-punch-out': {
    summary: 'Batch punch out workers via kiosk',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/kiosk/sync': {
    summary: 'Sync offline kiosk attendance sessions',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/tvt': {
    summary: 'Create Safety Toolbox Talk session',
    permission: 'ATTENDANCE_RECORD',
  },
  'GET /attendance/tvt': {
    summary: 'List Safety Toolbox Talk sessions',
    permission: 'ATTENDANCE_READ',
  },
  'GET /attendance/tvt/:id': {
    summary: 'Get Safety Toolbox Talk session details',
    permission: 'ATTENDANCE_READ',
  },
  'POST /attendance/tvt/:id/attendees': {
    summary: 'Add attendees to Safety Toolbox Talk session',
    permission: 'ATTENDANCE_RECORD',
  },
  'GET /attendance/muster-roll': {
    summary: 'Range muster roll period settlement export',
    permission: 'ATTENDANCE_READ',
  },
  'GET /attendance/site-register': {
    summary: 'Monthly site attendance register (P/A/L/H/W matrix) for employees or labours',
    permission: 'ATTENDANCE_READ',
  },
  'POST /attendance/daily-reports/calculate': {
    summary: 'Auto-calculate or re-calculate daily site report for a business date',
    permission: 'ATTENDANCE_MANAGE',
  },
  'GET /attendance/daily-reports': {
    summary: 'List daily site reports with site, date range and status filters',
    permission: 'ATTENDANCE_READ',
  },
  'GET /attendance/daily-reports/:id': {
    summary: 'Get daily site report details with labour breakdown and session totals',
    permission: 'ATTENDANCE_READ',
  },
  'PATCH /attendance/daily-reports/:id': {
    summary: 'Update daily site report header, weather, work progress and safety notes',
    permission: 'ATTENDANCE_MANAGE',
  },
  'PATCH /attendance/daily-reports/:id/labour-summary/:summaryId': {
    summary: 'Adjust labour summary headcount or hours with mandatory justification reason',
    permission: 'ATTENDANCE_MANAGE',
  },
  'POST /attendance/daily-reports/:id/submit': {
    summary: 'Submit daily site report for Project Manager review',
    permission: 'ATTENDANCE_RECORD',
  },
  'POST /attendance/daily-reports/:id/approve': {
    summary: 'Approve daily site report by Project Manager',
    permission: 'ATTENDANCE_MANAGE',
  },
  'POST /attendance/daily-reports/:id/reject': {
    summary: 'Reject daily site report with revision notes',
    permission: 'ATTENDANCE_MANAGE',
  },
  'POST /attendance/daily-reports/:id/lock': {
    summary: 'Lock and freeze daily site report for immutable payroll and billing certification',
    permission: 'ATTENDANCE_MANAGE',
  },
  'GET /attendance/daily-reports/:id/audit-trail': {
    summary: 'Fetch audit log history of changes made to daily site report',
    permission: 'ATTENDANCE_READ',
  },
  'POST /leave/policies': {
    summary: 'Create leave policy',
    permission: 'LEAVE_MANAGE',
  },
  'GET /leave/policies': {
    summary: 'List leave policies',
    permission: 'LEAVE_READ',
  },
  'PATCH /leave/policies/:id': {
    summary: 'Update leave policy',
    permission: 'LEAVE_MANAGE',
  },
  'GET /leave/policies/effective': {
    summary: 'Resolve effective leave policy',
    permission: 'LEAVE_READ',
  },
  'POST /leave/allocations': {
    summary: 'Allocate leave balance',
    permission: 'LEAVE_MANAGE',
  },
  'GET /leave/balances': {
    summary: 'List leave balances',
    permission: 'LEAVE_READ',
  },
  'GET /leave/balances/:employeeId': {
    summary: 'Get employee leave balance',
    permission: 'LEAVE_READ',
  },
  'POST /leave/requests': {
    summary: 'Submit leave request',
    permission: 'LEAVE_APPLY',
  },
  'GET /leave/requests': {
    summary: 'List leave requests',
    permission: 'LEAVE_READ',
  },
  'GET /leave/requests/:id': {
    summary: 'Get leave request details',
    permission: 'LEAVE_READ',
  },
  'POST /leave/requests/:id/review': {
    summary: 'Review leave request (approve/reject)',
    permission: 'LEAVE_APPROVE',
  },
  'POST /leave/requests/:id/cancel': {
    summary: 'Cancel leave request',
    permission: 'LEAVE_APPLY',
  },
  'GET /approval-tasks': {
    summary: 'List approval tasks assigned to the caller',
    permission: 'WORKFLOW_APPROVAL_READ',
  },
  'GET /approval-tasks/:id': {
    summary: 'Get an approval task assigned to the caller',
    permission: 'WORKFLOW_APPROVAL_READ',
  },
  'GET /approval-tasks/:id/decisions': {
    summary: 'List decisions on an assigned approval task',
    permission: 'WORKFLOW_APPROVAL_READ',
  },
  'POST /approval-tasks/:id/decisions': {
    summary: 'Decide an assigned approval task (approve/reject/return)',
    permission: 'WORKFLOW_APPROVAL_DECIDE',
  },
  'POST /finance/projects/:projectId/budgets': {
    summary: 'Create a project budget (operation: PROJECT_BUDGET_CREATE)',
    description:
      'Body: {code, name, description?, currency, idempotencyKey?}. Currency is ISO 4217; ' +
      'codes normalize to upper-case. idempotencyKey replays the recorded budget when the ' +
      'semantic fingerprint matches, 409 IDEMPOTENCY_CONFLICT when it differs. ' +
      'Errors: 403 OPERATION_NOT_ASSIGNED (employee lacks PROJECT_BUDGET_CREATE), ' +
      '404 project, 409 duplicate code, 422 validation.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'GET /finance/projects/:projectId/budgets': {
    summary: 'List budgets for a project (operation: PROJECT_BUDGET_VIEW)',
    description:
      'Query: {status?, limit?, cursor?} — keyset pagination, ascending id, ' +
      'nextCursor in the response while more rows exist.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'GET /finance/budgets/:id': {
    summary: 'Get a budget with revisions and latest approved revision',
    description:
      'Response: budget header + latestApprovedRevisionId + revisions (with lines). ' +
      '404 when the budget is missing or belongs to another company.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'PATCH /finance/budgets/:id': {
    summary: 'Update budget header fields (optimistic version required)',
    description:
      'Body: {expectedVersion, name?, description?, currency?}. Header-only — cannot ' +
      'touch revisions, lines, status, or latestApprovedRevisionId (no approval bypass). ' +
      '422 on stale version or non-ACTIVE budget.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'POST /finance/budgets/:id/revisions': {
    summary: 'Create an immutable budget revision (operation: PROJECT_BUDGET_REVISE)',
    description:
      'Body: {notes?, idempotencyKey?, lines: [{category, description, amount}]} — ' +
      'category is MATERIAL|LABOUR|EQUIPMENT|SUBCONTRACT|OVERHEAD|CONTINGENCY|OTHER; ' +
      'amount is a decimal string (18,2). totalAmount is server-computed. ' +
      '409 REVISION_IN_PROGRESS while a DRAFT/SUBMITTED revision is open.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'GET /finance/budgets/:id/revisions': {
    summary: 'List revisions of a budget (operation: PROJECT_BUDGET_VIEW)',
    description: 'Query: {status?} — ascending revision number, includes lines.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'GET /finance/budgets/:id/revisions/:revisionId': {
    summary: 'Get a revision with lines and decision history',
    description: 'Response: revision + lines + append-only decisions array.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'POST /finance/budgets/:id/revisions/:revisionId/submit': {
    summary: 'Submit a draft revision for review (operation: PROJECT_BUDGET_REVISE)',
    description:
      'Body: {expectedVersion?}. Workflow: DRAFT → SUBMITTED; writes audit + outbox ' +
      'in the same transaction. Idempotent by state — a retry by the same submitter ' +
      'returns replayed:true. 409 INVALID_STATUS_TRANSITION otherwise.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'POST /finance/budgets/:id/revisions/:revisionId/decisions': {
    summary:
      'Decide a submitted revision — self-approval forbidden (operation: PROJECT_BUDGET_APPROVE)',
    description:
      'Body: {action: APPROVE|REJECT|RETURN, reason?, expectedVersion?, idempotencyKey?}. ' +
      'Workflow: SUBMITTED → APPROVED|REJECTED|RETURNED (append-only decision row); ' +
      'APPROVE promotes budget.latestApprovedRevisionId. 403 SELF_APPROVAL_FORBIDDEN ' +
      'for the submitter. idempotencyKey replays on fingerprint match, ' +
      '409 IDEMPOTENCY_CONFLICT on mismatch.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'GET /finance/budgets/:id/revisions/:revisionId/decisions': {
    summary: 'List review decisions on a revision',
    description: 'Append-only history ordered by decidedAt — the approval outcome trail.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'GET /finance/projects/:projectId/costs': {
    summary: 'Verified cost rollup: approved budgets + active forecasts (no fabricated actuals)',
    description:
      'Response: {budgets: [{id, code, name, currency, approvedRevision}], ' +
      'cashFlowForecasts: {count, totalInflow, totalOutflow, net}, commitments, actuals}. ' +
      'commitments/actuals are null until a Finance transaction ledger exists.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'POST /finance/projects/:projectId/cash-flow-forecasts': {
    summary: 'Create a cash-flow forecast (operation: PROJECT_CASH_FLOW_FORECAST_SUBMIT)',
    description:
      'Body: {name, description?, currency, periodStart, periodEnd, idempotencyKey?, ' +
      'lines: [{direction: INFLOW|OUTFLOW, category, amount, expectedDate?, description?}]}. ' +
      'Category enums: inflow CLIENT_RECEIPT|ADVANCE_RECEIPT|RETENTION_RELEASE; ' +
      'outflow MATERIAL|LABOUR|EQUIPMENT|SUBCONTRACT|OVERHEAD|TAX|OTHER. ' +
      'Dates are YYYY-MM-DD, periodEnd >= periodStart.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'GET /finance/projects/:projectId/cash-flow-forecasts': {
    summary: 'List cash-flow forecasts for a project (operation: PROJECT_CASH_FLOW_REVIEW)',
    description:
      'Query: {status?, limit?, cursor?} — keyset pagination, ascending id, ' +
      'nextCursor in the response while more rows exist.',
    permission: 'FINANCE_BUDGET_READ',
  },
  'GET /finance/cash-flow-forecasts/:id': {
    summary: 'Get a cash-flow forecast with lines (operation: PROJECT_CASH_FLOW_REVIEW)',
    permission: 'FINANCE_BUDGET_READ',
  },
  'PATCH /finance/cash-flow-forecasts/:id': {
    summary:
      'Revise a forecast — version-guarded, bumps revision (operation: PROJECT_CASH_FLOW_FORECAST_REVISE)',
    description:
      'Body: {expectedVersion, reason?, name?, description?, currency?, periodStart?, ' +
      'periodEnd?, idempotencyKey?, lines?}. Header+lines replaced atomically; revision ' +
      'increments. 422 on stale version; 409 IDEMPOTENCY_CONFLICT on key reuse ' +
      'with a different command.',
    permission: 'FINANCE_BUDGET_MANAGE',
  },
  'GET /finance/projects': {
    summary: 'Finance project portfolio (operation: PROJECT_DASHBOARD_VIEW)',
    description:
      'Query: {status?: PLANNED|ACTIVE|ON_HOLD|COMPLETED|ARCHIVED, search?, limit?, cursor?} — ' +
      'keyset pagination on id; search matches code/name/city (case-insensitive). ' +
      'Each item embeds its headOffice {id, code, name}.',
    permission: 'FINANCE_PORTFOLIO_READ',
  },
  'GET /finance/projects/:projectId/sites': {
    summary: 'Sites of a project (operation: PROJECT_DASHBOARD_VIEW)',
    description:
      'Query: {status?, limit?, cursor?}. Exact geofence coordinates are withheld — ' +
      'address fields and geoFenceRadiusM are returned. 404 project/cross-company.',
    permission: 'FINANCE_PORTFOLIO_READ',
  },
  'GET /finance/employees': {
    summary: 'Employee directory for Finance (operation: FINANCE_EMPLOYEE_DIRECTORY_VIEW)',
    description:
      'Query: {projectId?, siteId?, departmentId?, status?, search?, limit?, cursor?} — ' +
      'placement filters match ACTIVE department memberships only; search matches ' +
      'displayName/employeeCode. Items: {id, employeeCode, displayName, status, ' +
      'createdAt, primaryMembership}.',
    permission: 'FINANCE_EMPLOYEE_READ',
  },
  'GET /finance/employees/:employeeId': {
    summary: 'Employee detail (operation: FINANCE_EMPLOYEE_DIRECTORY_VIEW)',
    description:
      'Directory fields + active department memberships. employmentDetails ' +
      '(engagement, designation, trade, contacts) is null unless the caller ALSO holds ' +
      'FINANCE_EMPLOYEE_SENSITIVE_READ + FINANCE_EMPLOYMENT_DETAILS_VIEW.',
    permission: 'FINANCE_EMPLOYEE_READ',
  },
  'GET /finance/employees/:employeeId/attendance-summary': {
    summary: 'Attendance aggregates for payroll input (operation: PAYROLL_INPUT_REVIEW)',
    description:
      'Query: {from, to} — YYYY-MM-DD business dates, inclusive. Returns unit/hour ' +
      'totals + session/flagged/site counts only; no GPS coordinates, remarks, or ' +
      'per-punch detail. 404 employee/cross-company; 422 bad range.',
    permission: 'FINANCE_EMPLOYEE_READ',
  },
  'GET /finance/employees/:employeeId/leave-summary': {
    summary: 'Leave balances and request stats (operation: FINANCE_EMPLOYMENT_DETAILS_VIEW)',
    description:
      'Query: {year}. Balances per leave type (allocated/used/pending/carried-over/' +
      'available) + requests grouped by status with day totals. Reasons and ' +
      'documents are never returned.',
    permission: 'FINANCE_EMPLOYEE_READ',
  },
  'GET /finance/dashboard': {
    summary: 'Finance dashboard — verified aggregates only (operation: PROJECT_DASHBOARD_VIEW)',
    description:
      'projects/sites byStatus + budgets totals & approved sums per currency + ' +
      'pendingBudgetReviews + active cash-flow sums per currency. workforce is null ' +
      'without FINANCE_EMPLOYEE_READ + FINANCE_EMPLOYEE_DIRECTORY_VIEW. Sections with ' +
      'no data model are listed in unavailable[] — never fabricated.',
    permission: 'FINANCE_DASHBOARD_READ',
  },
  'GET /audit-logs': {
    summary: 'List company audit logs with filtering and actor resolution',
    permission: 'AUDIT_LOG_VIEW',
  },
  'GET /audit-logs/:id': {
    summary: 'Get details of a company audit log entry',
    permission: 'AUDIT_LOG_VIEW',
  },
  'GET /mail/config': {
    summary: 'Get active mail server configuration',
  },
  'POST /mail/verify': {
    summary: 'Verify SMTP mail server connectivity and credentials',
  },
  'POST /mail/send': {
    summary: 'Send an email via SMTP server',
  },
  'POST /labour-contractors': {
    summary: 'Create a company contractor/subcontractor registry record',
    permission: 'operation: LABOUR_CONTRACTOR_MANAGE',
  },
  'GET /labour-contractors': {
    summary: 'List company contractor registry records (paginated)',
    permission: 'operation: LABOUR_CONTRACTOR_MANAGE | directory view',
  },
  'GET /labour-contractors/:id': {
    summary: 'Get a contractor registry record',
    permission: 'operation: LABOUR_CONTRACTOR_MANAGE | directory view',
  },
  'PATCH /labour-contractors/:id': {
    summary: 'Update a contractor registry record (optimistic version)',
    permission: 'operation: LABOUR_CONTRACTOR_MANAGE',
  },
  'GET /labours/lookup': {
    summary: 'Returning-worker lookup — masked candidates only; never auto-merges records',
    permission: 'operation: LABOUR_RECORD_CREATE | EMPLOYEE_DIRECTORY_VIEW',
  },
  'POST /labours': {
    summary:
      'Register labour (INDIVIDUAL | CONTRACTOR | SUBCONTRACTOR) — creates/reuses Employee, site engagement, department membership, and labour card atomically',
    permission: 'operation: LABOUR_RECORD_CREATE (+LABOUR_CONTRACTOR_LINK for contractor sources)',
  },
  'GET /labours': {
    summary: 'List labour engagements inside caller site/project boundary (safe fields, paginated)',
    permission: 'operation: EMPLOYEE_DIRECTORY_VIEW',
  },
  'GET /labours/:id': {
    summary: 'Get labour detail — restricted profile fields require LABOUR_SENSITIVE_VIEW',
    permission: 'operation: EMPLOYEE_DIRECTORY_VIEW (+LABOUR_SENSITIVE_VIEW for restricted block)',
  },
  'PATCH /labours/:id': {
    summary: 'Update labour profile fields (optimistic version)',
    permission: 'operation: EMPLOYEE_PROFILE_UPDATE (+LABOUR_SENSITIVE_VIEW for restricted fields)',
  },
  'POST /labours/:id/photo': {
    summary: 'Upload or update labour profile photo (multipart/form-data)',
    permission: 'operation: LABOUR_RECORD_CREATE | EMPLOYEE_PROFILE_UPDATE',
  },
  'GET /labours/:id/photo': {
    summary: 'Stream active labour profile photo',
    permission: 'operation: EMPLOYEE_DIRECTORY_VIEW | LABOUR_CARD_ISSUE | LABOUR_QR_SCAN',
  },
  'GET /labours/:id/engagements': {
    summary: 'List a worker’s labour engagement history (paginated)',
    permission: 'operation: EMPLOYEE_DIRECTORY_VIEW',
  },
  'POST /labours/:id/engagements': {
    summary:
      'Create a new site engagement — site transfer, contractor change, or re-onboarding; optionally ends the current engagement in the same transaction',
    permission: 'operation: LABOUR_PROJECT_ASSIGN (+LABOUR_CONTRACTOR_LINK for contractor sources)',
  },
  'POST /labours/:id/engagements/:eid/end': {
    summary:
      'End an active site engagement (SITE_EXIT) — ends site memberships; revokes card only when it was the worker’s last active engagement',
    permission: 'operation: LABOUR_PROJECT_ASSIGN',
  },
  'POST /labours/:id/card': {
    summary:
      'Issue or reissue a labour card — keeps the stable Labour ID serial, rotates the opaque QR value, replaces the prior card',
    permission: 'operation: LABOUR_CARD_ISSUE',
  },
  'GET /labours/:id/card': {
    summary: 'Get labour card state (serial, status, issue time — no QR material)',
    permission: 'operation: EMPLOYEE_DIRECTORY_VIEW',
  },
  'POST /labours/:id/card/revoke': {
    summary: 'Revoke a labour card — scans of its QR value fail afterwards',
    permission: 'operation: LABOUR_CARD_ISSUE',
  },
  'GET /labours/:id/card.pdf': {
    summary:
      'Render the printable labour card PDF (safe field allowlist; contact/address print flags honoured only with LABOUR_SENSITIVE_VIEW)',
    permission: 'operation: LABOUR_CARD_ISSUE | directory view',
  },
  'POST /labour/scan': {
    summary:
      'Scan a labour card QR — authenticated, operation-gated, boundary-checked, rate-limited; returns safe worker fields only. Attendance handoff is via existing attendance endpoints',
    permission: 'operation: LABOUR_QR_SCAN',
  },
  'POST /machinery-providers': {
    summary:
      'Create a machinery provider (supplier / rental vendor / client party — one party may serve multiple roles)',
    permission: 'MACHINERY_PROVIDER_MANAGE at company scope',
  },
  'GET /machinery-providers': {
    summary:
      'List machinery providers — contact/financial identifiers only for company-scope provider readers; machine readers see party identity',
    permission: 'MACHINERY_PROVIDER_READ (full) or MACHINERY_MACHINE_READ any scope (redacted)',
  },
  'GET /machinery-providers/{id}': {
    summary:
      'Provider detail — sensitive identifiers redacted unless company-scope MACHINERY_PROVIDER_READ',
    permission: 'MACHINERY_PROVIDER_READ (full) or MACHINERY_MACHINE_READ any scope (redacted)',
  },
  'PATCH /machinery-providers/{id}': {
    summary: 'Update provider party details',
    permission: 'MACHINERY_PROVIDER_MANAGE at company scope',
  },
  'POST /machinery-providers/{id}/status': {
    summary: 'Activate / deactivate / archive a provider',
    permission: 'MACHINERY_PROVIDER_MANAGE at company scope',
  },
  'POST /machinery-categories': {
    summary: 'Create a machine category in DRAFT status',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machinery-categories': {
    summary: 'List machine categories',
    permission: 'MACHINERY_MACHINE_READ at any scope',
  },
  'GET /machinery-categories/{id}': {
    summary: 'Category detail including current descriptor draft',
    permission: 'MACHINERY_MACHINE_READ at any scope',
  },
  'PATCH /machinery-categories/{id}': {
    summary: 'Edit category draft descriptor/review policy — published versions are immutable',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'POST /machinery-categories/{id}/publish': {
    summary: 'Publish an immutable category version — machine drafts pin the revision at creation',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'POST /machinery-categories/{id}/archive': {
    summary: 'Archive a category — existing machines keep their pinned revision',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machinery-categories/{id}/versions': {
    summary: 'List published immutable category versions',
    permission: 'MACHINERY_MACHINE_READ at any scope',
  },
  'GET /machinery/inspection/settings': {
    summary: 'Inspection settings — initial-receipt department routing configuration',
    permission: 'MACHINERY_MACHINE_READ at company scope',
  },
  'PUT /machinery/inspection/settings': {
    summary: 'Configure initial-receipt inspection routing — versioned, audited',
    permission: 'MACHINERY_MACHINE_MANAGE at company scope',
  },
  'POST /machinery/inspection/tasks': {
    summary: 'Create a manual one-off inspection task — idempotent, scope-validated',
    description:
      'INITIAL_RECEIPT is never manually creatable — it is system-triggered on registration acceptance. Assignment never grants inspection authority.',
    permission: 'MACHINERY_MACHINE_MANAGE at machine site + effective MACHINERY_INSPECTION_ASSIGN',
  },
  'GET /machinery/inspection/tasks': {
    summary: 'PI/PD oversight task list — scope-filtered, paginated',
    permission: 'MACHINERY_MACHINE_READ within authorized project/site scope',
  },
  'GET /machinery/inspection/tasks/{id}': {
    summary: 'Task detail with members, report reference, and lifecycle state',
    permission: 'MACHINERY_MACHINE_READ at task site',
  },
  'GET /machinery/inspection/tasks/{id}/history': {
    summary: 'Append-only task event history — assignment, claim, reassignment, escalation',
    permission: 'MACHINERY_MACHINE_READ at task site',
  },
  'POST /machinery/inspection/tasks/{id}/reassign': {
    summary:
      'Reassign within scope — reason mandatory, history append-only, authorship never transfers',
    permission: 'MACHINERY_MACHINE_MANAGE at machine site + effective MACHINERY_INSPECTION_ASSIGN',
  },
  'POST /machinery/inspection/tasks/{id}/cancel': {
    summary: 'Cancel an open task — reason mandatory, terminal state',
    permission: 'MACHINERY_MACHINE_MANAGE at machine site + effective MACHINERY_INSPECTION_ASSIGN',
  },
  'GET /machinery/inspection/my-tasks': {
    summary: 'Inspector work inbox — tasks where the caller is an active member',
    permission: 'authenticated employee with MACHINERY_MACHINE_READ',
  },
  'GET /machinery/inspection/department-inbox': {
    summary: 'Claimable department pool — open tasks at departments the caller belongs to',
    permission: 'authenticated employee with department membership',
  },
  'POST /machinery/inspection/tasks/{id}/claim': {
    summary: 'Claim a department task — exactly one winner under concurrency',
    permission:
      'department membership + MACHINERY_MACHINE_READ at site + effective MACHINERY_INSPECTION_CONDUCT',
  },
  'POST /machinery/inspection/tasks/{id}/start': {
    summary: 'Start inspection — pins the complete Phase A checklist resolution exactly once',
    permission:
      'active lead + MACHINERY_MACHINE_READ at site + effective MACHINERY_INSPECTION_CONDUCT',
  },
  'PUT /machinery/inspection/reports/{id}/draft': {
    summary:
      'Save draft answers/evidence — critical findings atomically persist defect + protective hold + outbox',
    description:
      'Offline synchronization contract: expectedVersion optimistic concurrency, stale edits rejected never overwritten. A critical FAIL is protected at the first durable server record.',
    permission: 'active lead or contributor + effective MACHINERY_INSPECTION_CONDUCT',
  },
  'POST /machinery/inspection/reports/{id}/submit': {
    summary: 'Submit the report — immutable revision, declaration, required-answer gates',
    permission: 'active lead + effective MACHINERY_INSPECTION_SUBMIT',
  },
  'POST /machinery/inspection/reports/{id}/review': {
    summary:
      'Review a submitted revision — content-hash bound, self-review prohibited for all contributors',
    description:
      'Report acceptance means the report was reviewed — never that the machine is safe to operate.',
    permission: 'MACHINERY_MACHINE_REVIEW at site + effective MACHINERY_INSPECTION_REVIEW/APPROVE',
  },
  'GET /machinery/inspection/reports/{id}': {
    summary: 'Report detail — pinned resolution, revisions, decisions, evidence',
    permission: 'MACHINERY_MACHINE_READ at report site',
  },
  'POST /machinery/inspection/machines/{machineId}/damage-reports': {
    summary: 'Report damage — CRITICAL severity atomically applies a provisional protective hold',
    permission: 'MACHINERY_MACHINE_READ at site + effective MACHINERY_DEFECT_REPORT',
  },
  'GET /machinery/inspection/machines/{machineId}/damage-reports': {
    summary: 'Damage report history for a machine — paginated',
    permission: 'MACHINERY_MACHINE_READ at machine site',
  },
  'POST /machinery/inspection/machines/{machineId}/holds': {
    summary: 'Apply a manual safety hold — separately permission-gated, never a report side effect',
    permission: 'MACHINERY_MACHINE_MANAGE at site + effective MACHINERY_SAFETY_HOLD_APPLY',
  },
  'GET /machinery/inspection/machines/{machineId}/holds': {
    summary: 'All holds — multiple independent holds coexist, none cleared indirectly in B1',
    permission: 'MACHINERY_MACHINE_READ at machine site',
  },
  'POST /machinery/inspection/machines/{machineId}/placements': {
    summary: 'Record garage/workshop placement — one open placement at a time',
    permission: 'MACHINERY_MACHINE_MANAGE at site + effective MACHINERY_PLACEMENT_RECORD',
  },
  'GET /machinery/inspection/machines/{machineId}/placements': {
    summary: 'Placement history — the physical facet, independent of holds and register state',
    permission: 'MACHINERY_MACHINE_READ at machine site',
  },
  'POST /machinery/inspection/placements/{id}/close': {
    summary: 'Close a placement administratively — never clears holds, never implies readiness',
    permission: 'MACHINERY_MACHINE_MANAGE at site + effective MACHINERY_PLACEMENT_RECORD',
  },
  'GET /machinery/inspection/machines/{machineId}/readiness-preview': {
    summary:
      'Explicitly incomplete readiness preview — blockers and unassessed domains, never READY by absence',
    description:
      'Informational only: the operational-clearance decision is a B3 gated authority. Zero holds never means READY.',
    permission: 'MACHINERY_MACHINE_READ at machine site',
  },
  'GET /machinery/inspection/machines/{machineId}/health-reports': {
    summary: 'Health report history for a machine — paginated, revision counts',
    permission: 'MACHINERY_MACHINE_READ at machine site',
  },
  'GET /machinery/inspection/machines/{machineId}/health-history': {
    summary: 'Consolidated machine health timeline — reports, damage, holds, placements',
    permission: 'MACHINERY_MACHINE_READ at machine site',
  },
  'GET /machinery/health/library': {
    summary:
      'Starter library catalogue — sources with verification status, categories, purpose coverage',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'GET /machinery/health/library/coverage-matrix': {
    summary:
      'Category x purpose coverage matrix — supported/missing/not_applicable, never gap-filled',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'POST /machinery/health/library/import': {
    summary:
      'Import starter-library templates as DRAFT — idempotent, never activates compliance restrictions',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machinery/health/library/upgrades': {
    summary:
      'Compare imported library rows against the bundled version — never mutates local customization',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'GET /machinery/health/checklist-templates': {
    summary:
      'List checklist templates — cursor-paginated, filterable by purpose/scope/category/status',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'POST /machinery/health/checklist-templates': {
    summary: 'Create a checklist template in DRAFT with structured items',
    permission:
      'MACHINERY_CATEGORY_CONFIGURE + effective MACHINERY_CHECKLIST_CONFIGURE for site/machine scopes',
  },
  'GET /machinery/health/checklist-templates/{id}': {
    summary: 'Template detail with current revision metadata and library provenance',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'PATCH /machinery/health/checklist-templates/{id}': {
    summary:
      'Edit draft metadata/items — published content immutable, recurrence weakening requires review',
    permission:
      'MACHINERY_CATEGORY_CONFIGURE + effective MACHINERY_CHECKLIST_CONFIGURE for site/machine scopes',
  },
  'POST /machinery/health/checklist-templates/{id}/revisions': {
    summary: 'Open a new revision draft on a published template — copies current published items',
    permission:
      'MACHINERY_CATEGORY_CONFIGURE + effective MACHINERY_CHECKLIST_CONFIGURE for site/machine scopes',
  },
  'POST /machinery/health/checklist-templates/{id}/publish': {
    summary:
      'Publish an immutable revision — optimistic concurrency, weakening requires independent review',
    permission:
      'MACHINERY_CATEGORY_CONFIGURE + effective MACHINERY_CHECKLIST_CONFIGURE for site/machine scopes',
  },
  'POST /machinery/health/checklist-templates/{id}/retire': {
    summary: 'Retire a template — archival preserves machines, versions, and evidence',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machinery/health/checklist-templates/{id}/versions/{revision}': {
    summary: 'Pinned historical read of one revision including weakening review metadata',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'POST /machinery/health/checklist-templates/{id}/weakening-reviews': {
    summary: 'Record an independent weakening review — self-review prohibited',
    permission: 'effective MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW for the template scope',
  },
  'GET /machinery/health/overrides': {
    summary: 'List site/machine checklist override proposals — cursor-paginated',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'POST /machinery/health/overrides': {
    summary: 'Propose a site/machine checklist addition, removal, or modification for review',
    permission:
      'effective MACHINERY_CHECKLIST_OVERRIDE_PROPOSE at the backing machinery department',
  },
  'GET /machinery/health/overrides/{id}': {
    summary: 'Override detail with proposer, reviewer, decision, and audit metadata',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'POST /machinery/health/overrides/{id}/submit': {
    summary: 'Submit a draft override for review',
    permission:
      'effective MACHINERY_CHECKLIST_OVERRIDE_PROPOSE at the backing machinery department',
  },
  'POST /machinery/health/overrides/{id}/review': {
    summary:
      'Approve or reject a submitted override — self-review prohibited, critical class needs review authority',
    permission:
      'review authority at scope; CRITICAL_REVIEW class requires MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW',
  },
  'GET /machinery/health/document-requirements': {
    summary: 'List machine document-requirement configuration — cursor-paginated',
    permission: 'MACHINERY_MACHINE_READ at any scope or effective MACHINERY_LIBRARY_VIEW',
  },
  'POST /machinery/health/document-requirements': {
    summary:
      'Create a document requirement in DRAFT — activate explicitly; never auto-blocks acceptance',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'PATCH /machinery/health/document-requirements/{id}': {
    summary:
      'Update a document requirement — lifecycle DRAFT/ACTIVE/RETIRED, optimistic concurrency',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machinery/health/machines/{machineId}/checklist-preview': {
    summary:
      'Deterministic resolved-checklist preview — gap/ambiguity explicit, never a fabricated pass',
    permission: 'MACHINERY_MACHINE_READ at the machine scope',
  },
  'GET /machinery/health/machines/{machineId}/document-compliance-preview': {
    summary: 'Document-compliance preview — sensitive identifiers withheld for restricted readers',
    permission: 'MACHINERY_MACHINE_READ at the machine scope',
  },
  'POST /machinery-document-types': {
    summary: 'Create a configurable machine document type',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machinery-document-types': {
    summary: 'List machine document types',
    permission: 'MACHINERY_MACHINE_READ at any scope',
  },
  'PATCH /machinery-document-types/{id}': {
    summary: 'Update a document type (sensitivity, verification/expiry requirements)',
    permission: 'MACHINERY_CATEGORY_CONFIGURE at company scope',
  },
  'GET /machines/lookup': {
    summary:
      "Privacy-aware machine lookup — returns only machines inside the caller's authority; confirmed vs possible identity matches distinguished",
    permission: 'MACHINERY_MACHINE_READ at any scope + MACHINERY_ASSET_VIEW per backing department',
  },
  'POST /machines/scan': {
    summary:
      'Scan an opaque machine QR value — transported in the request body, never the URL, and redacted from body logging; QR possession alone grants no authority',
    permission: 'MACHINERY_MACHINE_READ at machine site + MACHINERY_QR_SCAN operation',
  },
  'POST /machines': {
    summary:
      'Create a machine registration draft — the permanent machine code is allocated now via the transactional sequence service (non-gapless; preserved through cancellation)',
    permission: 'MACHINERY_MACHINE_CREATE at site scope + MACHINERY_ASSET_REGISTER operation',
  },
  'GET /machines': {
    summary:
      'List machines with keyset pagination — rows outside caller authority are never revealed',
    permission: 'MACHINERY_MACHINE_READ at any scope + MACHINERY_ASSET_VIEW per backing department',
  },
  'GET /machines/{id}': {
    summary:
      'Machine detail — ownership/financial fields and sensitive documents stripped unless the caller clears the matching operation',
    permission: 'MACHINERY_MACHINE_READ at site + MACHINERY_ASSET_VIEW operation',
  },
  'PATCH /machines/{id}': {
    summary:
      'Edit a DRAFT or RETURNED machine — values validated immediately; full requiredness enforced at submission',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_UPDATE operation',
  },
  'POST /machines/{id}/repin-category': {
    summary:
      'Re-pin to a newer published category revision — audited, revalidated, never weakens required review',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_UPDATE operation',
  },
  'POST /machines/{id}/submit': {
    summary:
      'Submit for registration review — freezes an immutable revision snapshot of values, ownership terms, photos, and document references',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_UPDATE operation',
  },
  'POST /machines/{id}/resubmit': {
    summary: 'Resubmit a RETURNED machine after correction — creates the next immutable revision',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_UPDATE operation',
  },
  'POST /machines/{id}/review-start': {
    summary: 'Move a submitted machine to UNDER_REVIEW',
    permission:
      'MACHINERY_MACHINE_REVIEW + MACHINERY_REGISTRATION_REVIEW operation; no self-review',
  },
  'POST /machines/{id}/return': {
    summary: 'Return the submission for correction with a mandatory reason',
    permission:
      'MACHINERY_MACHINE_REVIEW + MACHINERY_REGISTRATION_RETURN operation; no self-review',
  },
  'POST /machines/{id}/accept': {
    summary:
      'Accept the submission — the machine enters the register as ACTIVE_ENTRY (register state only, never operational clearance)',
    permission:
      'MACHINERY_MACHINE_REVIEW + MACHINERY_REGISTRATION_ACCEPT operation; no self-approval, including company administrators',
  },
  'POST /machines/{id}/cancel': {
    summary:
      'Cancel an abandoned DRAFT/RETURNED machine — the permanent code is preserved and never reused; active QR revoked',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_UPDATE operation',
  },
  'POST /machines/{id}/register-state': {
    summary:
      'Activate or deactivate the register entry of a REGISTERED machine — register lifecycle only, separate from operational status',
    permission:
      'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_ACTIVATE / MACHINERY_ASSET_DEACTIVATE operation',
  },
  'POST /machines/{id}/photos': {
    summary:
      'Attach a photo — server-side image type check, category attachment caps, first photo deterministically primary',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_PHOTO_MANAGE operation',
  },
  'DELETE /machines/{id}/photos/{photoId}': {
    summary: 'Remove a photo before submission',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_PHOTO_MANAGE operation',
  },
  'POST /machines/{id}/photos/{photoId}/primary': {
    summary: 'Set the primary photo deterministically',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_ASSET_PHOTO_MANAGE operation',
  },
  'POST /machines/{id}/documents': {
    summary: 'Attach an AVAILABLE document of a configured type',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_DOCUMENT_UPLOAD operation',
  },
  'POST /machines/{id}/documents/{docId}/verify': {
    summary: 'Verify an attached machine document',
    permission: 'MACHINERY_MACHINE_REVIEW + MACHINERY_DOCUMENT_VERIFY operation',
  },
  'POST /machines/{id}/documents/{docId}/reject': {
    summary: 'Reject an attached machine document',
    permission: 'MACHINERY_MACHINE_REVIEW + MACHINERY_DOCUMENT_REJECT operation',
  },
  'GET /machines/{id}/submissions': {
    summary:
      'Immutable submission revision history — sensitive content stripped per caller authority',
    permission: 'MACHINERY_MACHINE_READ at site + MACHINERY_ASSET_HISTORY_VIEW operation',
  },
  'GET /machines/{id}/events': {
    summary: 'Machine domain-event timeline',
    permission: 'MACHINERY_MACHINE_READ at site + MACHINERY_ASSET_HISTORY_VIEW operation',
  },
  'POST /machines/{id}/qr': {
    summary: 'Issue the QR card for a REGISTERED machine',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_QR_GENERATE operation',
  },
  'POST /machines/{id}/qr/reissue': {
    summary: 'Reissue the QR card — the previous value is revoked immediately',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_QR_REISSUE operation',
  },
  'POST /machines/{id}/qr/revoke': {
    summary: 'Revoke the active QR card',
    permission: 'MACHINERY_MACHINE_MANAGE at site + MACHINERY_QR_REVOKE operation',
  },
  'GET /machines/{id}/qr/print': {
    summary: 'Print payload for the active QR card',
    permission: 'MACHINERY_MACHINE_READ at site + MACHINERY_QR_PRINT operation',
  },
};

export interface BuildAppOptions {
  env?: NodeJS.ProcessEnv;
  // Test hooks: substitute service boundaries without touching Prisma/Redis.
  services?: {
    authService?: AuthService;
    mfaService?: MfaService;
    accessControl?: AccessControlService;
    notificationService?: NotificationService;
    employeeService?: EmployeeService;
    employeeAccessService?: EmployeeAccessService;
    complianceService?: ComplianceService;
    platformService?: PlatformService;
    formService?: FormService;
    attendanceService?: AttendanceService;
    leaveService?: LeaveService;
    scheduleService?: ScheduleService;
    approvalService?: ApprovalService;
    financeService?: FinanceService;
    walletService?: WalletService;
    safetyService?: SafetyService;
    safetyRecordService?: SafetyRecordService;
    tvtService?: TvtService;
    labourService?: LabourService;
    sequenceService?: SequenceService;
    employeeDocumentService?: EmployeeDocumentService;
    documentService?: DocumentService;
    machinerySetupService?: MachinerySetupService;
    machineService?: MachineService;
    organizationService?: OrganizationService;
    delegationService?: DelegationService;
    departmentService?: DepartmentService;
    auditService?: AuditService;
    // Test seam: replace the production rate-limit Redis client. Production
    // behavior is unchanged when absent — the real client is duplicated from
    // app.redis and connected eagerly at boot (fail-closed). Tests inject a
    // connectable stub so production route-exposure checks stay deterministic
    // without a live Redis server.
    rateLimitRedis?: import('ioredis').Redis;
    // Test seam: replace the base Redis client entirely. Production is
    // unchanged when absent — the real client connects eagerly at boot
    // (fail-closed). Tests inject a connectable stub so production-mode
    // route checks never depend on a developer's live Redis server.
    redis?: import('ioredis').Redis;
    // Test hook: inject the sentinel platform-company id (null = none).
    platformCompanyId?: string | null;
  };
}

export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const logLevel = opts.env?.LOG_LEVEL ?? process.env.LOG_LEVEL ?? 'info';
  const nodeEnv = opts.env?.NODE_ENV ?? process.env.NODE_ENV ?? 'development';

  const app = Fastify({
    logger: {
      level: logLevel,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-api-key"]',
          'res.headers["set-cookie"]',
          'body.password',
          'body.refreshToken',
          // Machine QR scan payloads carry the opaque QR secret — a bearer
          // lookup value that must never land in request logs.
          'body.qrValue',
        ],
        censor: '[Redacted]',
      },
    },
    requestIdHeader: 'x-request-id',
    genReqId: () => crypto.randomUUID(),
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
  }).withTypeProvider<TypeBoxTypeProvider>();

  // Infrastructure plugins in explicit dependency order.
  await app.register(configPlugin, { ...(opts.env !== undefined ? { env: opts.env } : {}) });
  await app.register(requestContextPlugin);
  await app.register(multipartPlugin);
  await app.register(errorHandlerPlugin);
  await app.register(prismaPlugin);
  await app.register(redisPlugin, { client: opts.services?.redis });
  await app.register(cors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-company-id',
      'x-request-id',
      'ngrok-skip-browser-warning',
    ],
  });

  // Rate limiting: Redis store in production (fails closed on outage — the
  // dedicated client connects eagerly and queues nothing offline, so a dead
  // Redis surfaces as an error, never a silent per-process fallback). The
  // in-memory store is acceptable for dev/test only.
  const rateLimitRedis =
    nodeEnv === 'production' ? (opts.services?.rateLimitRedis ?? app.redis.duplicate()) : undefined;
  if (rateLimitRedis !== undefined) {
    rateLimitRedis.on('error', (err: unknown) => {
      app.log.error({ err }, 'rate-limit redis error');
    });
    // Connect during boot so requests always hit a ready client — a dead
    // Redis fails the app start outright rather than degrading to silent
    // per-process limits.
    app.addHook('onReady', async () => {
      await rateLimitRedis.connect();
    });
    app.addHook('onClose', async () => {
      rateLimitRedis.disconnect();
    });
  }
  await app.register(rateLimit, {
    global: false,
    ...(rateLimitRedis !== undefined ? { redis: rateLimitRedis } : {}),
  });

  // OpenAPI generation from the same TypeBox schemas used for validation —
  // single source of truth, no drifting contract. Swagger UI is a developer
  // tool: disabled in production unless SWAGGER_UI=true; /openapi.json is
  // always available (no secrets in generated examples).
  // OpenAPI generation from the same TypeBox schemas used for validation.
  // Exposure policy: documentation is a development tool — BOTH Swagger UI
  // (/docs) and the JSON spec are unavailable in production builds. No safe
  // verified access control exists for them yet, so production exposure is
  // impossible by construction (not merely disabled).
  const docsEnabled = nodeEnv !== 'production';
  if (docsEnabled) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'Sarjan Construction ERP API',
          description:
            'Tenant-scoped Construction ERP API. Authentication: Authorization: Bearer <JWT> ({sub,sid}). Tenant routes additionally require the x-company-id header; platform routes and /auth/claim do not.\n\nWebSocket (separate from HTTP ops): GET /api/v1/notifications/stream upgrades to a WebSocket — not an HTTP JSON endpoint. Native clients send Authorization: Bearer <JWT>; browsers pass a single-use ticket (from POST /api/v1/notifications/ticket) in Sec-WebSocket-Protocol. Frames deliver notification payloads for the authenticated principal in its company scope.',
          version: '0.1.0',
        },
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
        security: [{ bearerAuth: [] }],
        tags: [
          { name: 'auth', description: 'Unauthenticated — no company context' },
          {
            name: 'org',
            description: 'Tenant-scoped — requires Authorization + x-company-id',
          },
          { name: 'department' },
          { name: 'employee' },
          { name: 'compliance' },
          { name: 'notification' },
          {
            name: 'platform',
            description: 'Platform operator only — x-company-id is ignored/rejected',
          },
          { name: 'health', description: 'Unauthenticated liveness' },
          {
            name: 'labour',
            description:
              'Tenant-scoped labour registry — operation-gated, site/project boundary checked',
          },
          { name: 'safety' },
          {
            name: 'tvt',
            description:
              'Scheduled Toolbox Talk sessions — site-local scheduling, frozen roster, gate-synced attendance',
          },
          {
            name: 'Sequences',
            description: 'Admin Sequence Manager — configurable auto-numbering per entity',
          },
          {
            name: 'Media',
            description:
              'Common image upload returning direct signed URLs and reusable documentIds',
          },
        ],
      },
      transform: (args) => {
        // Per-operation metadata derived from the route's real registration —
        // public routes get security:[], tenant routes get x-company-id,
        // platform routes get bearerAuth only (never x-company-id).
        const { schema, url } = args;
        // Schema-less routes (GETs) still get security/summary metadata.
        const s = ((schema as Record<string, unknown> | undefined) ?? {}) as Record<
          string,
          unknown
        > & {
          summary?: string;
          description?: string;
          tags?: string[];
          security?: unknown[];
          headers?: Record<string, unknown>;
        };
        const rawMethod =
          (Array.isArray(args.route.method) ? args.route.method[0] : args.route.method) ?? '';
        // Fastify auto-registers HEAD for every GET — classify it with the GET.
        const method = rawMethod === 'HEAD' ? 'GET' : rawMethod;
        const path = url.replace(/^\/api\/v1/, '');
        const methodPath = `${method} ${path}`;
        const op = OPERATION_DOCS[methodPath];
        // The WebSocket route is NOT an HTTP JSON API — documented separately.
        const isWebSocket = methodPath === 'GET /notifications/stream';
        const PUBLIC = new Set([
          'GET /health',
          'GET /ready',
          'POST /auth/login',
          'POST /auth/refresh',
          'POST /auth/mfa/verify',
          'POST /auth/mfa/send-otp',
          'POST /auth/claim',
          'GET /auth/claim/verify',
          'POST /auth/claim/onboard',
        ]);
        const TENANT_TAGS: [string, string][] = [
          ['/org/', 'org'],
          ['/departments', 'department'],
          ['/employees', 'employee'],
          ['/roles', 'employee'],
          ['/compliance-records', 'compliance'],
          ['/notifications', 'notification'],
          ['/forms', 'form'],
          ['/audit-logs', 'audit'],
          ['/labours', 'labour'],
          ['/labour/', 'labour'],
          ['/labour-contractors', 'labour'],
          ['/safety', 'safety'],
          ['/machinery/health', 'machinery'],
          ['/machinery/inspection', 'machinery'],
          ['/machinery/fuel', 'machinery'],
          ['/machines', 'machinery'],
          ['/machinery-providers', 'machinery'],
          ['/machinery-categories', 'machinery'],
          ['/machinery-document-types', 'machinery'],
          ['/tvt', 'tvt'],
        ];
        if (PUBLIC.has(methodPath)) {
          s.security = []; // explicitly unauthenticated
        } else {
          s.security = [{ bearerAuth: [] }]; // protected — per-op, not inherited
        }
        if (path.startsWith('/platform/')) {
          s.security = [{ bearerAuth: [] }];
          s.tags = ['platform'];
        } else {
          const tenant = TENANT_TAGS.find(([p]) => path.startsWith(p));
          if (tenant !== undefined) {
            s.tags = [tenant[1]];
            s.headers = {
              type: 'object',
              required: ['x-company-id'],
              properties: {
                'x-company-id': {
                  type: 'string',
                  format: 'uuid',
                  description: 'Active tenant company (must match caller role assignments)',
                },
              },
            };
          }
        }
        if (isWebSocket) {
          // Documented contract: the handshake IS this GET — the client then
          // upgrades. Auth: Authorization header (native) OR single-use ticket
          // in Sec-WebSocket-Protocol (browser); message frames carry
          // notification payloads for the authenticated principal only.
          s.summary = 'Notification realtime stream (WebSocket upgrade)';
          s.description =
            'WebSocket upgrade endpoint — not an HTTP JSON API. Native clients send Authorization: Bearer; browsers pass a single-use ticket from POST /api/v1/notifications/ticket via Sec-WebSocket-Protocol. Frames deliver company-scoped notifications.';
        }
        s.summary = op?.summary ?? s.summary ?? methodPath;
        if (op?.description !== undefined) s.description = op.description;
        if (op?.permission !== undefined) {
          s.description = `${s.description ?? ''} (required permission: ${op.permission})`.trim();
        }
        // Deterministic unique operationId: lowerCamel(method + path); HEAD
        // keeps its own name so getX/headX never collide.
        s.operationId =
          rawMethod.toLowerCase() +
          path
            .replace(/[:/{}-]+/g, ' ')
            .trim()
            .split(' ')
            .filter(Boolean)
            .map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1)))
            .join('');
        const isPublic = PUBLIC.has(methodPath);
        const isWrite = rawMethod === 'POST' || rawMethod === 'PATCH';
        const hasPathParam = path.includes(':');
        // Response catalog matches the real error-handler shape
        // { error: { code, message, requestId } } — success schema left to the
        // route's own validator where present.
        const err = (desc: string) => ({
          description: desc,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  error: {
                    type: 'object',
                    properties: {
                      code: { type: 'string' },
                      message: { type: 'string' },
                      requestId: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        });
        if (s.responses === undefined) {
          s.responses = {
            200: { description: 'Success' },
            ...(isWrite ? { 400: err('Validation error (malformed body)') } : {}),
            ...(isPublic
              ? { 429: err('Rate limited') }
              : {
                  401: err('Missing/invalid Bearer token'),
                  403: err('Permission denied or platform/tenant boundary violation'),
                }),
            ...(hasPathParam ? { 404: err('Entity not found in company scope') } : {}),
            ...(isWrite
              ? {
                  409: err('Conflict (duplicate or stale version)'),
                  422: err('Domain validation error'),
                }
              : {}),
            500: err('Unexpected server error'),
          };
        }
        return { schema: s as unknown as typeof schema, url };
      },
    });
    if (app.config.SWAGGER_UI) {
      await app.register(swaggerUi, { routePrefix: '/docs', staticCSP: true });
    }
    app.get('/documentation/json', { schema: { hide: true } }, async () => app.swagger());
  }

  // Constructed lazily so tests can inject service doubles that never touch
  // PostgreSQL.
  const services = opts.services ?? {};
  let authService = services.authService;
  let accessControl = services.accessControl;
  let notificationService = services.notificationService;

  const userProfileCache =
    app.config.NODE_ENV === 'test'
      ? new InMemoryUserProfileCache()
      : new RedisUserProfileCache(app.redis);

  await app.register(authenticationPlugin, {
    buildActorContext: (claims, meta): Promise<PrincipalContext> => {
      if (!authService) throw new Error('auth service not initialized');
      return authService.buildActorContext(claims, meta);
    },
  });

  const mailService = new MailService();
  const mfaService =
    services.mfaService ??
    new MfaService(
      app.redis,
      mailService,
      (payload) => app.jwt.sign(payload, { expiresIn: '5m' }),
      (token) => app.jwt.verify<MfaTokenPayload>(token),
    );

  // eslint-disable-next-line prefer-const -- assigned once at ~2971 after scheduleService/notificationPublisher exist; earlier closures read it lazily at socket-connect time
  let clockInReminderService: ClockInReminderService | undefined;

  authService ??= new AuthService(
    new PrismaAuthUnitOfWork(app.prisma),
    app.tokenService,
    {
      accessTokenTtlS: app.config.ACCESS_TOKEN_TTL_S,
      refreshTokenTtlS: app.config.REFRESH_TOKEN_TTL_S,
    },
    () => new Date(),
    (companyId, employeeId) => opAssignment.getEffectiveOperations(companyId, employeeId),
    userProfileCache,
    mfaService,
    (companyId) => delegationService.getFlagsForCompany(companyId),
    (companyId, documentId) =>
      buildSignedLabourDocumentUrl(
        { baseUrl: app.config.APP_BASE_URL, secret: app.config.JWT_SECRET },
        '/api/v1/org/company/logo',
        { companyId, targetId: companyId, documentId },
      ),
    (principalId, opts) =>
      clockInReminderService !== undefined
        ? clockInReminderService.evaluate(principalId, opts)
        : Promise.resolve({
            required: false,
            businessDate: null,
            reason: 'NOT_APPLICABLE' as const,
            shiftStartAt: null,
            siteId: null,
            headOfficeId: null,
            message: null,
          }),
  );
  accessControl ??= new AccessControlService({
    principals: makeAuthRepos(app.prisma).principals,
    access: makeAccessRepository(app.prisma),
  });
  // Late-bound for the auth login resolver: this const is referenced by the
  // AuthService closure above and dereferenced only at login time.
  const opAssignment = new OperationAssignmentService(app.prisma, {
    assertPermission: (pid: string, key: string, target: ScopeTarget) =>
      accessControl.assertPermission(pid, key, target),
    hasPermission: (pid: string, key: string, target: ScopeTarget) =>
      accessControl.hasPermission(pid, key, target),
    assertAnyScopePermission: (pid: string, key: string, cid: string) =>
      accessControl.assertAnyScopePermission(pid, key, cid),
    delegationEnabled: (companyId: string, flag) => delegationService.isEnabled(companyId, flag),
  });

  // Batch per-department operation evaluation — shared by the department
  // and employee services for query-level machinery read filtering.
  const machineryBatchEvaluator = (
    actor: import('./modules/organization/types.js').ActorContext,
    companyId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ) =>
    opAssignment.departmentsWhereActorOperationEffective(
      actor,
      companyId,
      operationKey,
      candidateDeptIds,
    );

  const platformResolver = async (): Promise<string | null> => {
    if (services.platformCompanyId !== undefined) return services.platformCompanyId;
    const row = await app.prisma.company.findFirst({ where: { isPlatform: true } });
    return row?.id ?? null;
  };
  await app.register(authorizationPlugin, {
    accessControl,
    resolvePlatformCompanyId: platformResolver,
  });

  // Notifications: durable inbox + ticket + realtime stream. The service is
  // lazy-injectable for tests; the WS gateway subscribes lazily per principal.
  const notificationPublisher = new RedisNotificationPublisher(app.redis);
  notificationService ??= new NotificationService({
    uow: new PrismaNotificationUnitOfWork(app.prisma),
    ticketStore: new RedisTicketStore(app.redis),
    publisher: notificationPublisher,
    signTicket: (claims) => app.jwt.sign(claims, { expiresIn: '30s' }),
    buildActorContext: (claims, meta) => authService.buildActorContext(claims, meta),
    mailService,
    appBaseUrl: app.config.APP_BASE_URL,
  });
  const notificationGateway = new NotificationGateway({
    subscriber: app.redis.duplicate({ enableOfflineQueue: true }),
    revalidate: (sub, sid) => notificationService.revalidate(sub, sid),
  });
  app.addHook('onClose', async () => {
    await notificationGateway.closeAll();
  });

  await app.register(websocketPlugin);
  await app.register(
    notificationRoutes({
      service: notificationService,
      gateway: notificationGateway,
      verifyToken: (token) =>
        app.jwt.verify<Record<string, unknown>>(token, { algorithms: ['HS256'] } as never),
      onConnected: (binding, ws) => {
        if (clockInReminderService !== undefined) {
          void clockInReminderService.pushPendingOnSocketConnect(binding, (msg) => {
            ws.send(msg);
          });
        }
      },
    }),
    { prefix: '/api/v1' },
  );
  // Relay worker — production lifecycle only ('auto'); never in unit tests.
  await app.register(notificationWorkerPlugin, {
    // BullMQ Worker requires maxRetriesPerRequest: null — dedicated client
    // separate from the rate-limit and publisher connections.
    worker: new NotificationWorker(
      notificationService,
      app.redis.duplicate({ maxRetriesPerRequest: null }),
      (msg, meta) => {
        app.log.info(meta ?? {}, msg);
      },
    ),
  });

  // GET-response cache — generation-stamped Redis entries over eligible
  // routes (policy table: modules/cache/policies.ts; full inventory in
  // docs/API-CACHING-TTL-INVALIDATION.md). The onRoute wrapper must register
  // BEFORE any domain route plugin so it can wrap their handlers.
  const responseCache = new ResponseCacheService(app.redis, {
    enabled: app.config.GET_CACHE_ENABLED,
    maxBytes: app.config.GET_CACHE_MAX_BYTES,
    ttlJitterPct: app.config.GET_CACHE_TTL_JITTER_PCT,
    ttlOverrides: app.config.GET_CACHE_TTL_OVERRIDES,
  });
  bindInvalidationRuntime({
    bump: (companyId, tags) => responseCache.bump(companyId, tags),
    markUnsafe: () => {
      responseCache.markUnsafe();
    },
    markDelivered: async (intentIds) => {
      await app.prisma.cacheInvalidationIntent.updateMany({
        where: { id: { in: [...intentIds] }, deliveredAt: null },
        data: { deliveredAt: new Date() },
      });
    },
  });
  await app.register(getCachePlugin, {
    cache: responseCache,
    debugHeaders: app.config.GET_CACHE_DEBUG_HEADERS,
  });
  // Durable invalidation delivery: claims committed CacheInvalidationIntent
  // rows (written in-transaction by the prisma extension) under
  // FOR UPDATE SKIP LOCKED and replays generation bumps — covers crashes
  // and Redis outages that dropped the post-commit bump.
  const cacheInvalidationWorker = new CacheInvalidationWorker(
    app.prisma,
    responseCache,
    app.config.GET_CACHE_INV_POLL_MS,
    (msg, meta) => {
      app.log.warn(meta ?? {}, msg);
    },
    app.config.GET_CACHE_INV_CLAIM_DELAY_SEC,
  );
  if (app.config.NODE_ENV !== 'test') {
    cacheInvalidationWorker.start();
    app.addHook('onClose', async () => {
      cacheInvalidationWorker.stop();
    });
  }
  app.decorate('cacheInvalidationWorker', cacheInvalidationWorker);

  // Domain route plugins, versioned.
  const storageDir = app.config.DOCUMENT_STORAGE_DIR ?? join(tmpdir(), 'sarjan-docs');
  const documentStorage = new LocalDiskStorage(storageDir);
  const documentService =
    services.documentService ??
    new DocumentService({
      uow: new PrismaDocumentUnitOfWork(app.prisma),
      authorizer: accessControl,
      storage: documentStorage,
      maxBytes: 10 * 1024 * 1024,
      staleUploadingMinutes: 60,
      downloadGuards: [
        makeMachineryDownloadGuard(
          app.prisma,
          machineryBatchEvaluator,
          makePrivilegedAdminProbe(app.prisma),
        ),
      ],
    });
  const selfApprovalPolicyService = new SelfApprovalPolicyService(app.prisma);
  const financeService =
    services.financeService ??
    new FinanceService(
      new PrismaFinanceUnitOfWork(app.prisma),
      {
        assertPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.assertPermission(pid, key, target),
        hasPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.hasPermission(pid, key, target),
      },
      (companyId, employeeId) => opAssignment.getEffectiveOperations(companyId, employeeId),
      selfApprovalPolicyService,
    );
  const sequenceService =
    services.sequenceService ?? new SequenceService(new PrismaSequenceUnitOfWork(app.prisma));
  await app.register(sequenceRoutes(sequenceService), { prefix: '/api/v1' });
  const delegationService =
    services.delegationService ??
    new DelegationService(app.prisma, {
      assertPermission: (pid: string, key: string, target: ScopeTarget) =>
        accessControl.assertPermission(pid, key, target),
    });
  await app.register(delegationRoutes(delegationService), { prefix: '/api/v1' });
  await app.register(
    organizationRoutes(
      services.organizationService ??
        new OrganizationService(new PrismaOrgUnitOfWork(app.prisma), {
          hasPermission: (pid: string, key: string, target: ScopeTarget) =>
            accessControl.hasPermission(pid, key, target),
          assertPermission: (pid: string, key: string, target: ScopeTarget) =>
            accessControl.assertPermission(pid, key, target),
          resolveReadableScopes: (pid: string, key: string, cid: string) =>
            accessControl.resolveReadableScopes(pid, key, cid),
          delegationEnabled: (companyId: string, flag) =>
            delegationService.isEnabled(companyId, flag),
          assertInitialBudgetAuthority: (actor, companyId) =>
            financeService.assertInitialBudgetAuthority(actor, companyId),
          signCompanyLogoUrl: (companyId, documentId) =>
            buildSignedLabourDocumentUrl(
              { baseUrl: app.config.APP_BASE_URL, secret: app.config.JWT_SECRET },
              '/api/v1/org/company/logo',
              { companyId, targetId: companyId, documentId },
            ),
        }),
      {
        documentService,
        verifyCompanyLogoUrl: ({ companyId, documentId, exp, sig }) =>
          verifySignedLabourPhotoUrl(app.config.JWT_SECRET, {
            companyId,
            employeeId: companyId,
            documentId,
            exp,
            sig,
            resource: 'COMPANY_LOGO',
          }),
      },
    ),
    {
      prefix: '/api/v1',
    },
  );
  await app.register(
    departmentRoutes(
      services.departmentService ??
        new DepartmentService(
          new PrismaDepartmentUnitOfWork(app.prisma),
          {
            assertPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.assertPermission(pid, key, target),
            hasPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.hasPermission(pid, key, target),
            resolveReadableScopes: (pid: string, key: string, cid: string) =>
              accessControl.resolveReadableScopes(pid, key, cid),
            delegationEnabled: (companyId: string, flag) =>
              delegationService.isEnabled(companyId, flag),
          },
          (actor, companyId, departmentId, operationKey) =>
            opAssignment.assertMachineryOperationAtDepartment(
              actor,
              companyId,
              departmentId,
              operationKey,
            ),
          machineryBatchEvaluator,
        ),
    ),
    { prefix: '/api/v1' },
  );
  const employeeDocumentService =
    services.employeeDocumentService ??
    new EmployeeDocumentService({
      repo: new PrismaEmployeeDocumentRepository(app.prisma),
      documentService,
      prisma: app.prisma,
      authorizer: {
        assertPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.assertPermission(pid, key, target),
      },
      signMediaUrl: (companyId: string, documentId: string) =>
        buildSignedLabourDocumentUrl(
          {
            baseUrl: app.config.APP_BASE_URL,
            secret: app.config.JWT_SECRET,
            ttlSeconds: 7 * 24 * 60 * 60,
          },
          `/api/v1/media/${documentId}`,
          { companyId, targetId: documentId, documentId },
        ),
    });

  await app.register(
    employeeRoutes(
      services.employeeService ??
        new EmployeeService(
          new PrismaEmployeeUnitOfWork(app.prisma),
          {
            assertPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.assertPermission(pid, key, target),
            hasPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.hasPermission(pid, key, target),
            resolveReadableScopes: (pid: string, key: string, cid: string) =>
              accessControl.resolveReadableScopes(pid, key, cid),
            delegationEnabled: (companyId: string, flag) =>
              delegationService.isEnabled(companyId, flag),
          },
          userProfileCache,
          (actor, companyId, departmentId, operationKey) =>
            opAssignment.assertMachineryOperationAtDepartment(
              actor,
              companyId,
              departmentId,
              operationKey,
            ),
          machineryBatchEvaluator,
        ),
      services.employeeAccessService ??
        new EmployeeAccessService(
          app.prisma,
          userProfileCache,
          mailService,
          app.config.APP_BASE_URL,
          app.config.CLAIM_URL_ORIGINS.split(',')
            .map((o) => o.trim())
            .filter((o) => o !== ''),
          nodeEnv === 'production',
          {
            assertPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.assertPermission(pid, key, target),
            hasPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.hasPermission(pid, key, target),
            resolveReadableScopes: (pid: string, key: string, cid: string) =>
              accessControl.resolveReadableScopes(pid, key, cid),
            delegationEnabled: (companyId: string, flag) =>
              delegationService.isEnabled(companyId, flag),
          },
          (actor, companyId, departmentId, operationKey) =>
            opAssignment.assertMachineryOperationAtDepartment(
              actor,
              companyId,
              departmentId,
              operationKey,
            ),
        ),
      employeeDocumentService,
    ),
    { prefix: '/api/v1' },
  );
  // Machinery machine-onboarding — machine-domain APIs only. Shared
  // department/employee/document/sequence/notification infrastructure is
  // reused; per-backing-department operation enforcement rides on the same
  // Phase-1 machinery enforcer as the workforce routes.
  const machineryUow = new PrismaMachineryUnitOfWork(app.prisma);
  const machineryAuthorizer = {
    assertPermission: (pid: string, key: string, target: ScopeTarget) =>
      accessControl.assertPermission(pid, key, target),
    hasPermission: (pid: string, key: string, target: ScopeTarget) =>
      accessControl.hasPermission(pid, key, target),
    assertAnyScopePermission: (pid: string, key: string, cid: string) =>
      accessControl.assertAnyScopePermission(pid, key, cid),
    resolveReadableScopes: (pid: string, key: string, cid: string) =>
      accessControl.resolveReadableScopes(pid, key, cid),
  };
  const machineryOpAssert = (
    actor: import('./modules/organization/types.js').ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) =>
    opAssignment.assertMachineryOperationAtDepartment(actor, companyId, departmentId, operationKey);
  // Machine Health Phase B1 — inspection execution: scoped assignments,
  // reports, damage, protective holds, placements. No hold-release or
  // return-to-service endpoints exist in B1 by design.
  const signMachineMediaUrl = (companyId: string, documentId: string) =>
    buildSignedLabourDocumentUrl(
      {
        baseUrl: app.config.APP_BASE_URL,
        secret: app.config.JWT_SECRET,
        ttlSeconds: 7 * 24 * 60 * 60,
      },
      `/api/v1/media/${documentId}`,
      { companyId, targetId: documentId, documentId },
    );
  const machineInspectionService = new MachineInspectionService(
    app.prisma,
    machineryAuthorizer,
    machineryOpAssert,
    (companyId, employeeId, departmentId) =>
      opAssignment.getEffectiveOperationsAtDepartment(companyId, employeeId, departmentId),
    selfApprovalPolicyService,
    signMachineMediaUrl,
  );
  const machineryScopedCategoryService = new MachineryScopedCategoryService(
    app.prisma,
    machineryAuthorizer,
    (companyId, flag) => delegationService.isEnabled(companyId, flag as never),
  );
  const machineService =
    services.machineService ??
    new MachineService(
      machineryUow,
      machineryAuthorizer,
      machineryOpAssert,
      machineryBatchEvaluator,
      makePrivilegedAdminProbe(app.prisma),
      (tx, params) =>
        machineInspectionService
          .triggerInitialReceiptInTx(tx as never, params)
          .then(() => undefined),
      async ({ companyId, categoryId, projectId, siteId }) => {
        const category = await app.prisma.machineryCategory.findFirst({
          where: { id: categoryId, companyId },
          select: {
            id: true,
            originType: true,
            originProjectId: true,
            originSiteId: true,
          },
        });
        if (category === null) return; // missing-category failure surfaces on the PUBLISHED check
        await machineryScopedCategoryService.assertCategoryUsableAtLocation(companyId, category, {
          projectId,
          siteId,
        });
      },
      (companyId, documentId) =>
        buildSignedLabourDocumentUrl(
          {
            baseUrl: app.config.APP_BASE_URL,
            secret: app.config.JWT_SECRET,
            ttlSeconds: 7 * 24 * 60 * 60,
          },
          `/api/v1/media/${documentId}`,
          { companyId, targetId: documentId, documentId },
        ),
      selfApprovalPolicyService,
    );
  // Same delivery-time revocation guard as safety records: a recipient whose
  // machinery read authority was revoked after emit never receives the row.
  notificationService.registerAccessRevalidator('MACHINE', (companyId, machineId, pid) =>
    machineService.canPrincipalAccessMachine(companyId, machineId, pid),
  );
  // Same delivery-time revocation guard for every machine-health B1 aggregate:
  // resolve the machine behind the notification, then apply the identical
  // read-authority check. Revoked recipients never receive stale rows.
  for (const aggType of [
    'MACHINE_INSPECTION_TASK',
    'MACHINE_HEALTH_REPORT',
    'MACHINE_DAMAGE_REPORT',
    'MACHINE_SAFETY_HOLD',
    'MACHINE_PLACEMENT',
  ]) {
    notificationService.registerAccessRevalidator(aggType, async (companyId, aggregateId, pid) => {
      if (aggType === 'MACHINE_INSPECTION_TASK' || aggType === 'MACHINE_HEALTH_REPORT') {
        const taskId =
          aggType === 'MACHINE_INSPECTION_TASK'
            ? aggregateId
            : ((
                await app.prisma.machineHealthReport.findFirst({
                  where: { id: aggregateId, companyId },
                  select: { taskId: true },
                })
              )?.taskId ?? null);
        if (taskId !== null) {
          const emp = await app.prisma.employee.findFirst({
            where: { companyId, principalId: pid, status: 'ACTIVE' },
            select: { id: true },
          });
          if (emp !== null) {
            const member = await app.prisma.machineInspectionTaskMember.findFirst({
              where: { companyId, taskId, employeeId: emp.id, active: true },
              select: { id: true },
            });
            if (member !== null) return true;
          }
        }
      }
      const machineId = await machineInspectionService.machineIdForAggregate(
        companyId,
        aggType,
        aggregateId,
      );
      if (machineId === null) return false;
      return machineService.canPrincipalAccessMachine(companyId, machineId, pid);
    });
  }
  await app.register(
    machineryRoutes(
      services.machinerySetupService ??
        new MachinerySetupService(machineryUow, machineryAuthorizer),
      machineService,
      machineryScopedCategoryService,
    ),
    { prefix: '/api/v1' },
  );
  // Machine Health Phase A — checklist configuration, library import,
  // overrides, document requirements, previews. Configuration/preview only.
  const machineHealthService = new MachineHealthService(
    app.prisma,
    machineryAuthorizer,
    machineryOpAssert,
    machineryBatchEvaluator,
    selfApprovalPolicyService,
  );
  const machineLibraryProvisioning = new MachineLibraryProvisioningService(
    app.prisma,
    machineryAuthorizer,
  );
  const machineHealthResolution = new MachineHealthResolution(app.prisma, machineryAuthorizer);
  await app.register(
    machineHealthRoutes(machineHealthService, machineHealthResolution, machineLibraryProvisioning),
    {
      prefix: '/api/v1',
    },
  );
  const machineInspectionRemindersRef: {
    current: { listForTask: (companyId: string, taskId: string) => Promise<unknown> } | null;
  } = { current: null };
  await app.register(
    machineInspectionRoutes(machineInspectionService, {
      listForTask: (companyId, taskId) =>
        machineInspectionRemindersRef.current?.listForTask(companyId, taskId) ??
        Promise.resolve([]),
    }),
    { prefix: '/api/v1' },
  );
  // Machine Health B2-1 — inspection plans: configuration, lifecycle, preview.
  // No workers, no materialization, no reminders — activation executes nothing.
  const machineInspectionPlanService = new MachineInspectionPlanService(
    app.prisma,
    machineryAuthorizer,
    machineryOpAssert,
    (companyId, category, location) =>
      machineryScopedCategoryService.assertCategoryUsableAtLocation(companyId, category, location),
  );
  await app.register(machineInspectionPlanRoutes(machineInspectionPlanService), {
    prefix: '/api/v1',
  });
  const machineCompetencyService = new MachineCompetencyService(
    app.prisma,
    machineryAuthorizer,
    selfApprovalPolicyService,
  );
  await app.register(machineCompetencyRoutes(machineCompetencyService), { prefix: '/api/v1' });
  // Machine Work Evidence M6 — operator registry. Same operation-access
  // closure as the allocation/request services; registration never creates
  // logins, grants operations, or qualifies anyone.
  const machineOperatorService = new MachineOperatorService(
    app.prisma,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    signMachineMediaUrl,
  );
  await app.register(machineOperatorRoutes(machineOperatorService), { prefix: '/api/v1' });
  // M6 — work-evidence reports + requester completion review. Same
  // operation-access closure; services own all authority resolution.
  const machineWorkReportService = new MachineWorkReportService(
    app.prisma,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    // M7 — scoped oversight read extension, lazily bound: the availability
    // service (single coverage implementation) is constructed below; the
    // closure is only ever invoked at request time, after construction.
    (actor, cid) => machineAvailabilityService.coverageFor(actor, cid, 'MACHINERY_SCHEDULE_VIEW'),
    selfApprovalPolicyService,
  );
  await app.register(machineWorkReportRoutes(machineWorkReportService), { prefix: '/api/v1' });
  const machineCompletionReviewService = new MachineCompletionReviewService(
    app.prisma,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    // M7 — scoped oversight read extension, lazily bound: the availability
    // service (single coverage implementation) is constructed below; the
    // closure is only ever invoked at request time, after construction.
    (actor, cid) => machineAvailabilityService.coverageFor(actor, cid, 'MACHINERY_SCHEDULE_VIEW'),
    selfApprovalPolicyService,
  );
  await app.register(machineCompletionReviewRoutes(machineCompletionReviewService), {
    prefix: '/api/v1',
  });
  await app.register(operationAssignmentRoutes(opAssignment), { prefix: '/api/v1' });
  await app.register(
    complianceRoutes(services.complianceService ?? new ComplianceService(app.prisma)),
    { prefix: '/api/v1' },
  );
  await app.register(
    formRoutes(
      services.formService ??
        new FormService(new PrismaFormUnitOfWork(app.prisma), {
          assertPermission: (pid: string, key: string, target: ScopeTarget) =>
            accessControl.assertPermission(pid, key, target),
        }),
    ),
    { prefix: '/api/v1' },
  );
  const scheduleService =
    services.scheduleService ??
    new ScheduleService(
      new PrismaScheduleUnitOfWork(app.prisma),
      {
        assertPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.assertPermission(pid, key, target),
        hasPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.hasPermission(pid, key, target),
      },
      {
        delegationEnabled: (companyId: string, flag) =>
          delegationService.isEnabled(companyId, flag),
      },
    );
  const attendanceService =
    services.attendanceService ??
    new AttendanceService(
      new PrismaAttendanceUnitOfWork(app.prisma),
      {
        assertPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.assertPermission(pid, key, target),
        assertAnyScopePermission: (pid: string, key: string, cid: string) =>
          accessControl.assertAnyScopePermission(pid, key, cid),
        resolveReadableScopes: (pid: string, key: string, cid: string) =>
          accessControl.resolveReadableScopes(pid, key, cid),
        assertApprovalHierarchy: (params) => accessControl.assertApprovalHierarchy(params),
      },
      { scheduleResolver: scheduleService },
      selfApprovalPolicyService,
    );
  const monthlyAttendanceReportService = new MonthlyAttendanceReportService(
    app.prisma,
    accessControl,
  );
  await app.register(attendanceRoutes(attendanceService, monthlyAttendanceReportService), {
    prefix: '/api/v1',
  });
  const dashboardService = new DashboardService(app.prisma, accessControl);
  await app.register(dashboardRoutes(dashboardService), {
    prefix: '/api/v1',
  });
  clockInReminderService = new ClockInReminderService(app.prisma, {
    scheduleResolver: scheduleService,
    publisher: notificationPublisher,
  });
  const tvtReminderService = new TvtReminderService(new PrismaTvtReminderUnitOfWork(app.prisma), {
    hasPermission: (pid: string, key: string, target: ScopeTarget) =>
      accessControl.hasPermission(pid, key, target),
    assertPermission: (pid: string, key: string, target: ScopeTarget) =>
      accessControl.assertPermission(pid, key, target),
    resolveReadableScopes: (pid: string, key: string, companyId: string) =>
      accessControl.resolveReadableScopes(pid, key, companyId),
  });
  await app.register(tvtReminderRoutes(tvtReminderService), { prefix: '/api/v1' });
  const tvtService =
    services.tvtService ??
    new TvtService(new PrismaTvtUnitOfWork(app.prisma), (companyId, employeeId) =>
      opAssignment.getEffectiveOperations(companyId, employeeId),
    );
  await app.register(tvtRoutes(tvtService), { prefix: '/api/v1' });
  await app.register(attendanceWorkerPlugin, {
    worker: new AttendanceWorker(
      attendanceService,
      app.redis.duplicate({ maxRetriesPerRequest: null }),
      (msg, meta) => {
        app.log.info(meta ?? {}, msg);
      },
      tvtReminderService,
      tvtService,
    ),
  });
  // Machine inspection reconciliation — abandoned/ineligible assignments and
  // the initial-receipt backstop. Retry-safe; business logic in the service.
  // B2-3 reminder dispatch — durable rows fired by the worker; recipient
  // resolution delegates to the inspection service's live audience logic.
  const machineInspectionReminders = new MachineInspectionReminderService(app.prisma, {
    resolveTaskAudienceInTx: (tx, companyId, task) =>
      machineInspectionService.resolveTaskAudienceInTx(tx, companyId, task),
    piPdRecipientsInTx: (tx, companyId, projectId, siteId) =>
      machineInspectionService.resolvePiPdAudienceInTx(tx, companyId, projectId, siteId),
  });
  machineInspectionRemindersRef.current = machineInspectionReminders;
  const machineInspectionMaterialization = new MachineInspectionMaterializationService(
    app.prisma,
    machineInspectionService,
    machineInspectionPlanService,
    (msg, meta) => {
      app.log.info(meta ?? {}, msg);
    },
    undefined,
    machineInspectionReminders,
  );
  // Machine Health B3 — clearance surface: external examinations, hold
  // release, return to service, episodes, derived readiness, expiry monitor.
  const machineClearanceService = new MachineClearanceService(
    app.prisma,
    machineryAuthorizer,
    machineryOpAssert,
    selfApprovalPolicyService,
  );
  await app.register(machineClearanceRoutes(machineClearanceService), { prefix: '/api/v1' });
  // Machine Booking M1 — read-only availability browse (request/decision/
  // custody mutations ship in later milestones).
  const machineAvailabilityService = new MachineAvailabilityService(
    app.prisma,
    {
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    machineryBatchEvaluator,
    machineClearanceService,
  );
  await app.register(machineAvailabilityRoutes(machineAvailabilityService), {
    prefix: '/api/v1',
  });
  // Machine Booking M7 — scoped machine oversight + composed activity
  // history (read-only supervision; PI/PD project/site scoped, machinery
  // department-operation scoped through the shared M1 coverage rule).
  const machineOversightService = new MachineOversightService(
    app.prisma,
    machineAvailabilityService,
    machineClearanceService,
  );
  // Company self-approval policy — versioned, audited configuration gating
  // PI/PD/Admin self-decision authority across domains. Evaluated live at
  // decision time; every action defaults OFF.
  await app.register(selfApprovalPolicyRoutes(selfApprovalPolicyService), { prefix: '/api/v1' });
  await app.register(machineOversightRoutes(machineOversightService), { prefix: '/api/v1' });
  // Machine Booking M8 — Machinery department dashboard. Read-only scoped
  // aggregates; coverage through the shared M1 rule anchored on
  // MACHINERY_DASHBOARD_VIEW, extra effective-operation checks for the
  // operator/fuel sections, live domain notifications serve as the
  // realtime invalidation signal (no dedicated emitters).
  const machineDashboardService = new MachineDashboardService(
    app.prisma,
    machineAvailabilityService,
    machineClearanceService,
    {
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
    },
  );
  await app.register(machineDashboardRoutes(machineDashboardService), { prefix: '/api/v1' });
  // Machine Booking M7 — seven-day hourly schedule grid + category slot
  // search. Planning truth at response time; acceptance remains the only
  // authority for contested slots.
  const machineScheduleGridService = new MachineScheduleGridService(
    app.prisma,
    machineAvailabilityService,
    machineClearanceService,
  );
  await app.register(machineScheduleGridRoutes(machineScheduleGridService), { prefix: '/api/v1' });
  // Machine Booking M2 — requester workflow: draft create/edit, submit,
  // track, cancel. Mutations re-anchor identity + department operations on
  // every call; reviewer notifications flow through the durable outbox.
  const machineRequestService = new MachineRequestService(
    app.prisma,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    {
      readiness: {
        evaluateReadiness: (cid, mid, now, tx) =>
          machineClearanceService.evaluateReadiness(cid, mid, now, tx),
        evaluateForwardValidity: (cid, machine, horizonEnd, tx) =>
          machineClearanceService.evaluateForwardValidity(cid, machine, horizonEnd, tx),
      },
      competency: {
        evaluate: (cid, empId, competency, machine) =>
          machineCompetencyService.evaluate(cid, empId, competency, machine),
      },
    },
    selfApprovalPolicyService,
    signMachineMediaUrl,
  );
  await app.register(machineRequestRoutes(machineRequestService), { prefix: '/api/v1' });
  // Machine Booking M3 — reservation surfaces share the operation-access
  // surface (ALLOCATION_VIEW/CANCEL at the machinery/requesting dept) and
  // the API-permission site intersection.
  const machineAllocationService = new MachineAllocationService(
    app.prisma,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    {
      readiness: {
        evaluateReadiness: (cid, mid, now, tx) =>
          machineClearanceService.evaluateReadiness(cid, mid, now, tx),
        evaluateForwardValidity: (cid, machine, horizonEnd, tx) =>
          machineClearanceService.evaluateForwardValidity(cid, machine, horizonEnd, tx),
      },
      competency: {
        evaluate: (cid, empId, competency, machine) =>
          machineCompetencyService.evaluate(cid, empId, competency, machine),
      },
    },
    selfApprovalPolicyService,
  );
  await app.register(machineAllocationRoutes(machineAllocationService), {
    prefix: '/api/v1',
  });
  // Machine Booking M5 — monitoring/reminder automation. Same ops closure;
  // the service owns all decisions, the worker owns scheduling only.
  const machineBookingMonitorService = new MachineBookingMonitoringService(
    app.prisma,
    machineAllocationService,
    machineRequestService,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
  );
  app.decorate('machineBookingMonitorService', machineBookingMonitorService);
  await app.register(machineBookingMonitoringRoutes(machineBookingMonitorService), {
    prefix: '/api/v1',
  });
  await app.register(machineBookingMonitorWorkerPlugin, {
    worker: new MachineBookingMonitorWorker(
      app.prisma,
      machineBookingMonitorService,
      app.redis.duplicate({ maxRetriesPerRequest: null }),
      (msg, meta) => {
        app.log.info(meta ?? {}, msg);
      },
    ),
  });
  // Delivery-time revalidation for request notifications — a reviewer who
  // lost effective REQUEST_REVIEW between emit and relay gets no inbox row.
  notificationService.registerAccessRevalidator('MACHINE_REQUEST', async (cid, requestId, pid) =>
    machineRequestService.canPrincipalReadRequest(cid, requestId, pid),
  );
  // Reservation notifications re-check CURRENT allocation read authority —
  // ownership recorded on the request is not sufficient.
  notificationService.registerAccessRevalidator(
    'MACHINE_ALLOCATION',
    async (cid, allocationId, pid) =>
      machineAllocationService.canPrincipalReadAllocation(cid, allocationId, pid),
  );
  // Same revocation guard as the other machine-health aggregates.
  notificationService.registerAccessRevalidator(
    'MACHINE_EXTERNAL_EXAMINATION',
    async (companyId, examinationId, pid) => {
      const exam = await app.prisma.machineExternalExamination.findFirst({
        where: { id: examinationId, companyId },
        select: { machineId: true },
      });
      if (exam === null) return false;
      return machineService.canPrincipalAccessMachine(companyId, exam.machineId, pid);
    },
  );
  // Diesel/Fuel F1 — storage, stock accounting, receipts, counts,
  // adjustments, reversals, transfers, low-stock alerts. Same operation-access
  // closure as the other machinery services; the service owns all authority
  // resolution and the posting core.
  const machineFuelService = new MachineFuelService(
    app.prisma,
    {
      assertOperationAtDepartment: (actor, cid, deptId, opKey) =>
        opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
      effectiveOperationsAtDepartment: (cid, empId, deptId) =>
        opAssignment.getEffectiveOperationsAtDepartment(cid, empId, deptId),
      departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
        opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
      resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    },
    signMachineMediaUrl,
  );
  await app.register(machineFuelRoutes(machineFuelService), { prefix: '/api/v1' });
  // Diesel/Fuel F3 — machine level observations, external fills (never a
  // stock movement), consumption cycles with supersession provenance;
  // F4 — offline reconciliation cases. Same operation-access closure.
  const fuelOpsClosure = {
    assertOperationAtDepartment: (actor: never, cid: string, deptId: string, opKey: string) =>
      opAssignment.assertOperationAtDepartment(actor, cid, deptId, opKey),
    departmentsWhereOperationEffective: (
      actor: never,
      cid: string,
      opKey: string,
      deptIds: string[],
    ) => opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
    resolveReadableScopes: (pid: string, key: string, cid: string) =>
      accessControl.resolveReadableScopes(pid, key, cid),
  };
  const machineFuelConsumptionService = new MachineFuelConsumptionService(
    app.prisma,
    fuelOpsClosure as never,
  );
  const machineFuelReconciliationService = new MachineFuelReconciliationService(
    app.prisma,
    fuelOpsClosure as never,
    (actor, cid, input) => machineFuelService.postIssue(actor, cid, input as never),
  );
  await app.register(
    machineFuelConsumptionRoutes(machineFuelConsumptionService, machineFuelReconciliationService),
    { prefix: '/api/v1' },
  );
  // Delivery-time revalidation for every fuel aggregate — recipients whose
  // fuel read authority was revoked after emit never receive the inbox row.
  for (const aggType of [
    'MACHINE_FUEL_STORAGE',
    'MACHINE_FUEL_ALERT',
    'MACHINE_FUEL_RECEIPT',
    'MACHINE_FUEL_COUNT',
    'MACHINE_FUEL_ADJUSTMENT',
    'MACHINE_FUEL_REVERSAL',
    'MACHINE_FUEL_TRANSFER',
    'MACHINE_FUEL_REQUEST',
    'MACHINE_FUEL_ISSUE',
    'MACHINE_FUEL_FILL',
    'MACHINE_FUEL_RETURN',
    'MACHINE_FUEL_DISPUTE',
    'MACHINE_FUEL_CONSUMPTION_CYCLE',
    'MACHINE_FUEL_LEVEL_OBSERVATION',
    'MACHINE_FUEL_RECONCILIATION_CASE',
  ]) {
    notificationService.registerAccessRevalidator(aggType, (cid, aggregateId, pid) =>
      machineFuelService.canPrincipalReadFuelAggregate(cid, aggType, aggregateId, pid),
    );
  }
  // Low-stock reminder sweep — simple durable-interval worker; episodes are
  // database rows so a restart never loses state.
  const machineFuelAlertWorker = new MachineFuelAlertWorker(app.prisma);
  // Durable consumption-recalculation intents — every evidence posting writes
  // its job row in the same transaction; this worker drains the queue.
  const machineFuelRecomputeWorker = new MachineFuelRecomputeWorker(
    app.prisma,
    machineFuelConsumptionService,
  );
  // In tests the timers stay off — suites drive tick() explicitly so worker
  // passes are deterministic and never race a serializable API transaction.
  if (app.config.NODE_ENV !== 'test') {
    machineFuelAlertWorker.start();
    machineFuelRecomputeWorker.start();
    app.addHook('onClose', async () => {
      machineFuelAlertWorker.stop();
      machineFuelRecomputeWorker.stop();
    });
  }
  await app.register(machineInspectionWorkerPlugin, {
    worker: new MachineInspectionWorker(
      app.prisma,
      machineInspectionService,
      app.redis.duplicate({ maxRetriesPerRequest: null }),
      (msg, meta) => {
        app.log.info(meta ?? {}, msg);
      },
      machineInspectionMaterialization,
      machineInspectionReminders,
      machineClearanceService,
    ),
  });
  await app.register(mailRoutes(mailService), { prefix: '/api/v1' });
  await app.register(
    leaveRoutes(
      services.leaveService ??
        new LeaveService(
          new PrismaLeaveUnitOfWork(app.prisma),
          {
            assertPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.assertPermission(pid, key, target),
            hasPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.hasPermission(pid, key, target),
            assertAnyScopePermission: (pid: string, key: string, cid: string) =>
              accessControl.assertAnyScopePermission(pid, key, cid),
            assertApprovalHierarchy: (params) => accessControl.assertApprovalHierarchy(params),
          },
          (companyId: string, flag: 'leavePolicyManage') =>
            delegationService.isEnabled(companyId, flag),
          selfApprovalPolicyService,
        ),
    ),
    { prefix: '/api/v1' },
  );
  await app.register(scheduleRoutes(scheduleService), { prefix: '/api/v1' });
  await app.register(
    approvalRoutes(
      services.approvalService ??
        new ApprovalService(
          new PrismaApprovalUnitOfWork(app.prisma),
          {
            assertPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.assertPermission(pid, key, target),
            hasPermission: (pid: string, key: string, target: ScopeTarget) =>
              accessControl.hasPermission(pid, key, target),
          },
          undefined,
          // Domain completion hooks — run inside the decision's unit of work.
          [walletFundingDecisionHook()],
          selfApprovalPolicyService,
        ),
    ),
    { prefix: '/api/v1' },
  );
  await app.register(financeRoutes(financeService), { prefix: '/api/v1' });
  const walletService =
    services.walletService ??
    new WalletService(
      new PrismaWalletUnitOfWork(app.prisma),
      {
        assertPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.assertPermission(pid, key, target),
        hasPermission: (pid: string, key: string, target: ScopeTarget) =>
          accessControl.hasPermission(pid, key, target),
      },
      (companyId, employeeId) => opAssignment.getEffectiveOperations(companyId, employeeId),
      signMachineMediaUrl,
    );
  await app.register(walletRoutes(walletService), { prefix: '/api/v1' });
  const safetyService =
    services.safetyService ??
    new SafetyService(
      new PrismaSafetyUnitOfWork(app.prisma),
      (companyId, employeeId) => opAssignment.getEffectiveOperations(companyId, employeeId),
      documentService,
      (companyId, documentId) =>
        buildSignedLabourDocumentUrl(
          {
            baseUrl: app.config.APP_BASE_URL,
            secret: app.config.JWT_SECRET,
            ttlSeconds: 7 * 24 * 60 * 60,
          },
          `/api/v1/media/${documentId}`,
          { companyId, targetId: documentId, documentId },
        ),
      selfApprovalPolicyService,
    );
  await app.register(safetyRoutes(safetyService), { prefix: '/api/v1' });
  const safetyRecordService =
    services.safetyRecordService ??
    new SafetyRecordService(
      new PrismaSafetyUnitOfWork(app.prisma),
      (companyId, employeeId) => opAssignment.getEffectiveOperations(companyId, employeeId),
      documentService,
      selfApprovalPolicyService,
    );
  // Delivery-time revocation guard: a recipient who lost boundary/audience/
  // leadership since the record event was emitted never receives the pending
  // inbox row, realtime frame, or email intent. Detail/evidence APIs already
  // revalidate live; this closes the outbox delay window.
  notificationService.registerAccessRevalidator('SAFETY_RECORD', (companyId, recordId, pid) =>
    safetyRecordService.canPrincipalAccessRecord(companyId, recordId, pid),
  );
  await app.register(safetyRecordRoutes(safetyRecordService), { prefix: '/api/v1' });
  // Safety department dashboard — read-only scoped aggregates. Coverage
  // anchored on the SAFETY_DASHBOARD_VIEW operation with the same
  // op-∩-permission rule as the machinery dashboard; per-section domain
  // authority (hazard audience, labour ops, TVT view, machinery task
  // eligibility) is enforced inside the service.
  const safetyDashboardService = new SafetyDashboardService(app.prisma, {
    resolveReadableScopes: (pid, key, cid) => accessControl.resolveReadableScopes(pid, key, cid),
    departmentsWhereOperationEffective: (actor, cid, opKey, deptIds) =>
      opAssignment.departmentsWhereActorOperationEffective(actor, cid, opKey, deptIds),
    safetyService,
  });
  await app.register(safetyDashboardRoutes(safetyDashboardService), { prefix: '/api/v1' });
  const labourService =
    services.labourService ??
    new LabourService(
      new PrismaLabourUnitOfWork(app.prisma),
      (companyId, employeeId) => opAssignment.getEffectiveOperations(companyId, employeeId),
      async (companyId, documentId) => {
        const got = await documentService.getRawStream(companyId, documentId);
        const chunks: Buffer[] = [];
        for await (const chunk of got.stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        }
        return Buffer.concat(chunks);
      },
      async (actor, companyId, file) => {
        const uploaded = await documentService.uploadPreAuthorized(actor, companyId, {
          body: file.body,
          fileName: file.fileName,
          declaredContentType: file.declaredContentType,
          scope:
            file.siteId !== undefined
              ? { scopeType: 'SITE', siteId: file.siteId }
              : { scopeType: 'COMPANY' },
          autoApprove: true,
        });
        return {
          id: uploaded.id,
          originalFileName: uploaded.originalFileName,
          contentType: uploaded.contentType,
          sizeBytes: uploaded.sizeBytes ?? file.body.length,
        };
      },
      async (companyId, documentId) => {
        try {
          const got = await documentService.getRawStream(companyId, documentId);
          return {
            contentType: got.contentType,
            fileName: got.fileName,
            stream: got.stream,
          };
        } catch {
          return null;
        }
      },
      (params) =>
        buildSignedLabourPhotoUrl(
          { baseUrl: app.config.APP_BASE_URL, secret: app.config.JWT_SECRET },
          params,
        ),
      (params) => verifySignedLabourPhotoUrl(app.config.JWT_SECRET, params),
      (path, params) =>
        buildSignedLabourDocumentUrl(
          { baseUrl: app.config.APP_BASE_URL, secret: app.config.JWT_SECRET },
          path,
          params,
        ),
    );
  await app.register(labourRoutes(labourService), { prefix: '/api/v1' });
  await app.register(
    mediaRoutes({
      documentService,
      authorizer: accessControl,
      baseUrl: app.config.APP_BASE_URL,
      signingSecret: app.config.JWT_SECRET,
      assertCompanyMember: async (actorId, companyId) => {
        const now = new Date();
        const count = await app.prisma.roleAssignment.count({
          where: {
            principalId: actorId,
            companyId,
            revokedAt: null,
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
            ],
          },
        });
        if (count === 0) {
          throw new ForbiddenError('FORBIDDEN', 'Active company membership required');
        }
      },
    }),
    { prefix: '/api/v1' },
  );
  await app.register(onboardingReminderWorkerPlugin, {
    worker: new OnboardingReminderWorker(
      app.prisma,
      app.redis.duplicate({ maxRetriesPerRequest: null }),
      (msg, meta) => {
        app.log.info(meta ?? {}, msg);
      },
    ),
  });
  await app.register(
    auditRoutes(
      services.auditService ??
        new AuditService(app.prisma, {
          assertPermission: (pid: string, key: string, target: ScopeTarget) =>
            accessControl.assertPermission(pid, key, target),
        }),
    ),
    { prefix: '/api/v1' },
  );
  await app.register(
    platformRoutes(
      services.platformService ??
        new PlatformService(
          new PrismaPlatformUnitOfWork(app.prisma),
          app.config.APP_BASE_URL,
          (actor, principalId, meta) =>
            authService.createImpersonationSession(actor, principalId, meta),
          nodeEnv === 'production',
          // Atomic library provisioning: tenant + starter-library content
          // commit or roll back together inside the onboarding transaction.
          (tx, params) =>
            machineLibraryProvisioning
              .provisionCompanyLibraryInTx(tx as never, {
                companyId: params.companyId,
                actorPrincipalId: params.actorPrincipalId,
                mode: 'ONBOARDING',
              })
              .then(() => undefined),
        ),
      platformResolver,
    ),
    { prefix: '/api/v1' },
  );
  await app.register(healthRoutes, { prefix: '/api/v1' });
  await app.register(
    authRoutes({
      service: authService,
      rateLimit: {
        max: app.config.AUTH_RATE_LIMIT_MAX,
        timeWindow: app.config.AUTH_RATE_LIMIT_WINDOW_MS,
      },
      resolveEmployeePhoto: async (companyId, employeeId) => {
        const photos = await employeeDocumentService.resolveLatestPhotoUrls(companyId, [
          employeeId,
        ]);
        return photos.get(employeeId) ?? null;
      },
    }),
    { prefix: '/api/v1' },
  );

  return app;
}

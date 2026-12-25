-- Machinery booking M1 — availability browse foundation.
--
-- Adds the request/alternative/allocation lifecycle models (truth source for
-- availability + safe booking summaries), booking settings, operation-catalogue
-- V6 keys (REQUEST_HOLD/REQUEST_RESUME), and RoleAssignment grant provenance.
-- NO request/decision/custody mutation APIs ship in M1.
--
-- Concurrency design: planned reservation overlap is enforced by GiST
-- exclusion constraints on the buffered [effectiveStartAt,effectiveEndAt)
-- range; simultaneous physical custody is enforced by partial unique indexes
-- on open-custody states — independent of planned times, so an overdue active
-- machine still blocks a second custodian.

-- ---------- enums ----------
CREATE TYPE "RoleAssignmentSource" AS ENUM ('ADMIN', 'PLACEMENT', 'LEGACY');
CREATE TYPE "MachineRequestStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'ON_HOLD', 'CLARIFICATION_REQUIRED', 'ALTERNATIVE_PROPOSED', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED');
CREATE TYPE "MachineRequestSelectionMode" AS ENUM ('MACHINE', 'CATEGORY');
CREATE TYPE "MachineRequestPriority" AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');
CREATE TYPE "MachineRequestPurpose" AS ENUM ('FOUNDATION_WORK', 'EARTHWORK', 'MATERIAL_HANDLING', 'LIFTING', 'TRANSPORT', 'CONCRETE_WORK', 'MAINTENANCE_SUPPORT', 'OTHER');
CREATE TYPE "MachineRequestAlternativeStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'SUPERSEDED');
CREATE TYPE "MachineAllocationStatus" AS ENUM ('RESERVED', 'HANDED_OVER', 'IN_USE', 'COMPLETED', 'CANCELLED', 'NO_SHOW', 'RELEASED');
CREATE TYPE "MachineAllocationOperatorState" AS ENUM ('NONE_REQUIRED', 'REQUIRED_UNASSIGNED', 'ASSIGNED');

-- ---------- grant provenance ----------
-- LEGACY is the honest classification for pre-existing rows: their origin is
-- unknown, never relabeled as verified-manual. New writes stamp ADMIN or
-- PLACEMENT explicitly; provenance rows of different sources coexist for the
-- same principal/role/scope and are never merged or overwritten.
ALTER TABLE "RoleAssignment"
  ADD COLUMN "grantedVia" "RoleAssignmentSource" NOT NULL DEFAULT 'LEGACY';
CREATE INDEX "RoleAssignment_companyId_principalId_roleId_grantedVia_revokedAt_idx"
  ON "RoleAssignment"("companyId", "principalId", "roleId", "grantedVia", "revokedAt");

-- ---------- request ----------
CREATE TABLE "MachineRequest" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "code" VARCHAR(40) NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "headOfficeId" UUID,
  "requestingDepartmentId" UUID NOT NULL,
  "machineryDepartmentId" UUID NOT NULL,
  "requesterEmployeeId" UUID NOT NULL,
  "requesterPrincipalId" UUID NOT NULL,
  "responsibleEmployeeId" UUID,
  "supervisorEmployeeId" UUID,
  "selectionMode" "MachineRequestSelectionMode" NOT NULL,
  "machineId" UUID,
  "categoryId" UUID,
  "workTitle" VARCHAR(200) NOT NULL,
  "workDescription" VARCHAR(2000),
  "purpose" "MachineRequestPurpose" NOT NULL,
  "purposeDetails" VARCHAR(500),
  "requestedStartAt" TIMESTAMPTZ NOT NULL,
  "requestedEndAt" TIMESTAMPTZ NOT NULL,
  "estimatedProductiveMinutes" INTEGER,
  "workZone" VARCHAR(120),
  "workBlock" VARCHAR(120),
  "workFloor" VARCHAR(60),
  "workLandmark" VARCHAR(200),
  "gpsLat" DECIMAL(10,7),
  "gpsLng" DECIMAL(10,7),
  "gpsAccuracyM" DECIMAL(8,2),
  "workQuantity" DECIMAL(14,3),
  "workQuantityUnit" VARCHAR(40),
  "capacityRequirementJson" JSONB,
  "attachmentRequirementJson" JSONB,
  "operatorRequired" BOOLEAN NOT NULL DEFAULT FALSE,
  "priority" "MachineRequestPriority" NOT NULL DEFAULT 'NORMAL',
  "justification" VARCHAR(1000),
  "attachmentDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "remarks" VARCHAR(2000),
  "status" "MachineRequestStatus" NOT NULL DEFAULT 'DRAFT',
  "submittedAt" TIMESTAMPTZ,
  "decidedMachineId" UUID,
  "decidedStartAt" TIMESTAMPTZ,
  "decidedEndAt" TIMESTAMPTZ,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "idempotencyFingerprint" VARCHAR(64),
  "decisionIdempotencyKey" VARCHAR(80),
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY ("id"),
  UNIQUE ("id", "companyId"),
  UNIQUE ("companyId", "idempotencyKey"),
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("headOfficeId", "companyId") REFERENCES "HeadOffice"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("requestingDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("machineryDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("requesterEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("responsibleEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("supervisorEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("decidedMachineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("categoryId", "companyId") REFERENCES "MachineryCategory"("id", "companyId") ON DELETE RESTRICT,

  -- Selection-mode / lifecycle field combinations are database-checked, never
  -- only validated in the API layer.
  CHECK ("requestedEndAt" > "requestedStartAt"),
  CHECK ("estimatedProductiveMinutes" IS NULL OR
         ("estimatedProductiveMinutes" > 0 AND
          "estimatedProductiveMinutes" <=
            (EXTRACT(EPOCH FROM ("requestedEndAt" - "requestedStartAt")) / 60)::int)),
  CHECK (("gpsLat" IS NULL) = ("gpsLng" IS NULL)),
  CHECK (("workQuantity" IS NULL) = ("workQuantityUnit" IS NULL)),
  CHECK ("purpose" <> 'OTHER' OR "purposeDetails" IS NOT NULL),
  CHECK ("priority" NOT IN ('HIGH','URGENT') OR "justification" IS NOT NULL),
  CHECK ("selectionMode" <> 'MACHINE' OR "machineId" IS NOT NULL),
  CHECK ("selectionMode" <> 'CATEGORY' OR "categoryId" IS NOT NULL)
);
CREATE INDEX "MachineRequest_companyId_machineryDepartmentId_status_submittedAt_idx"
  ON "MachineRequest"("companyId", "machineryDepartmentId", "status", "submittedAt");
CREATE INDEX "MachineRequest_companyId_requestingDepartmentId_status_idx"
  ON "MachineRequest"("companyId", "requestingDepartmentId", "status");
CREATE INDEX "MachineRequest_companyId_requesterEmployeeId_status_idx"
  ON "MachineRequest"("companyId", "requesterEmployeeId", "status");
CREATE INDEX "MachineRequest_companyId_machineId_status_idx"
  ON "MachineRequest"("companyId", "machineId", "status");

-- ---------- immutable alternatives ----------
CREATE TABLE "MachineRequestAlternative" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "requestId" UUID NOT NULL,
  "machineId" UUID,
  "headOfficeId" UUID,
  "proposedStartAt" TIMESTAMPTZ NOT NULL,
  "proposedEndAt" TIMESTAMPTZ NOT NULL,
  "requirementDeltaJson" JSONB,
  "note" VARCHAR(1000) NOT NULL,
  "proposedByPrincipalId" UUID NOT NULL,
  "status" "MachineRequestAlternativeStatus" NOT NULL DEFAULT 'PENDING',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY ("id"),
  UNIQUE ("id", "companyId"),
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  FOREIGN KEY ("requestId", "companyId") REFERENCES "MachineRequest"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("headOfficeId", "companyId") REFERENCES "HeadOffice"("id", "companyId") ON DELETE RESTRICT,
  CHECK ("proposedEndAt" > "proposedStartAt")
);
CREATE INDEX "MachineRequestAlternative_companyId_requestId_status_idx"
  ON "MachineRequestAlternative"("companyId", "requestId", "status");

-- ---------- append-only request history ----------
CREATE TABLE "MachineRequestEvent" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "requestId" UUID NOT NULL,
  "headOfficeId" UUID,
  "actorPrincipalId" UUID,
  "action" VARCHAR(60) NOT NULL,
  "fromStatus" VARCHAR(30),
  "toStatus" VARCHAR(30),
  "payloadJson" JSONB,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY ("id"),
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  FOREIGN KEY ("requestId", "companyId") REFERENCES "MachineRequest"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("headOfficeId", "companyId") REFERENCES "HeadOffice"("id", "companyId") ON DELETE RESTRICT
);
CREATE INDEX "MachineRequestEvent_companyId_requestId_createdAt_idx"
  ON "MachineRequestEvent"("companyId", "requestId", "createdAt");

-- ---------- allocation / reservation / custody ----------
CREATE TABLE "MachineAllocation" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "code" VARCHAR(40) NOT NULL,
  "requestId" UUID,
  "alternativeId" UUID,
  "machineId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "headOfficeId" UUID,
  "requestingDepartmentId" UUID NOT NULL,
  "machineryDepartmentId" UUID NOT NULL,
  "reservedStartAt" TIMESTAMPTZ NOT NULL,
  "reservedEndAt" TIMESTAMPTZ NOT NULL,
  "bufferBeforeMinutes" INTEGER NOT NULL DEFAULT 0,
  "bufferAfterMinutes" INTEGER NOT NULL DEFAULT 0,
  "effectiveStartAt" TIMESTAMPTZ NOT NULL,
  "effectiveEndAt" TIMESTAMPTZ NOT NULL,
  "operatorEmployeeId" UUID,
  "operatorState" "MachineAllocationOperatorState" NOT NULL DEFAULT 'NONE_REQUIRED',
  "approvedByPrincipalId" UUID,
  "approvedAt" TIMESTAMPTZ,
  "handoverAt" TIMESTAMPTZ,
  "handoverByPrincipalId" UUID,
  "handoverToEmployeeId" UUID,
  "handoverNotes" VARCHAR(1000),
  "workStartedAt" TIMESTAMPTZ,
  "workFinishedAt" TIMESTAMPTZ,
  "returnedAt" TIMESTAMPTZ,
  "returnedByPrincipalId" UUID,
  "returnConfirmedAt" TIMESTAMPTZ,
  "actualReleaseAt" TIMESTAMPTZ,
  "extensionOfAllocationId" UUID,
  "requestedEndAtExtension" TIMESTAMPTZ,
  "noShowAt" TIMESTAMPTZ,
  "lateReturnFlaggedAt" TIMESTAMPTZ,
  "safetyBlocked" BOOLEAN NOT NULL DEFAULT FALSE,
  "status" "MachineAllocationStatus" NOT NULL DEFAULT 'RESERVED',
  "version" INTEGER NOT NULL DEFAULT 0,
  "idempotencyKey" VARCHAR(80),
  "decisionIdempotencyKey" VARCHAR(80),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY ("id"),
  UNIQUE ("id", "companyId"),
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  FOREIGN KEY ("requestId", "companyId") REFERENCES "MachineRequest"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("alternativeId", "companyId") REFERENCES "MachineRequestAlternative"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("headOfficeId", "companyId") REFERENCES "HeadOffice"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("requestingDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("machineryDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("operatorEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("handoverToEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("extensionOfAllocationId", "companyId") REFERENCES "MachineAllocation"("id", "companyId") ON DELETE RESTRICT,

  CHECK ("reservedEndAt" > "reservedStartAt"),
  CHECK ("effectiveEndAt" > "effectiveStartAt"),
  CHECK ("bufferBeforeMinutes" >= 0 AND "bufferAfterMinutes" >= 0)
);
CREATE INDEX "MachineAllocation_companyId_machineId_status_reservedStartAt_idx"
  ON "MachineAllocation"("companyId", "machineId", "status", "reservedStartAt");
CREATE INDEX "MachineAllocation_companyId_siteId_status_reservedStartAt_idx"
  ON "MachineAllocation"("companyId", "siteId", "status", "reservedStartAt");
CREATE INDEX "MachineAllocation_companyId_requestingDepartmentId_status_idx"
  ON "MachineAllocation"("companyId", "requestingDepartmentId", "status");
CREATE INDEX "MachineAllocation_companyId_machineryDepartmentId_status_idx"
  ON "MachineAllocation"("companyId", "machineryDepartmentId", "status");
CREATE INDEX "MachineAllocation_companyId_operatorEmployeeId_status_idx"
  ON "MachineAllocation"("companyId", "operatorEmployeeId", "status");

-- Planned-interval overlap guard (half-open [start,end) on the buffered
-- effective range). btree_gist was enabled by the leave-request migration —
-- re-asserted defensively for databases provisioned out of order.
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "MachineAllocation" ADD CONSTRAINT "machine_alloc_no_overlap"
EXCLUDE USING gist (
  "companyId" WITH =,
  "machineId" WITH =,
  tstzrange("effectiveStartAt", "effectiveEndAt", '[)') WITH &&
) WHERE ("status" IN ('RESERVED', 'HANDED_OVER', 'IN_USE'));

ALTER TABLE "MachineAllocation" ADD CONSTRAINT "machine_alloc_operator_no_overlap"
EXCLUDE USING gist (
  "companyId" WITH =,
  "operatorEmployeeId" WITH =,
  tstzrange("effectiveStartAt", "effectiveEndAt", '[)') WITH &&
) WHERE ("status" IN ('RESERVED', 'HANDED_OVER', 'IN_USE')
         AND "operatorEmployeeId" IS NOT NULL);

-- Physical-custody guards: at most one open custodian per machine and one
-- open operation per operator — independent of planned interval bounds, so an
-- overdue IN_USE machine still blocks a second handover.
CREATE UNIQUE INDEX "machine_one_open_custody" ON "MachineAllocation"
  ("companyId", "machineId")
  WHERE "status" IN ('HANDED_OVER', 'IN_USE');
CREATE UNIQUE INDEX "operator_one_open_custody" ON "MachineAllocation"
  ("companyId", "operatorEmployeeId")
  WHERE "status" IN ('HANDED_OVER', 'IN_USE') AND "operatorEmployeeId" IS NOT NULL;

-- ---------- append-only allocation history ----------
CREATE TABLE "MachineAllocationEvent" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "allocationId" UUID NOT NULL,
  "headOfficeId" UUID,
  "actorPrincipalId" UUID,
  "action" VARCHAR(60) NOT NULL,
  "fromStatus" VARCHAR(30),
  "toStatus" VARCHAR(30),
  "payloadJson" JSONB,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY ("id"),
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  FOREIGN KEY ("allocationId", "companyId") REFERENCES "MachineAllocation"("id", "companyId") ON DELETE RESTRICT,
  FOREIGN KEY ("headOfficeId", "companyId") REFERENCES "HeadOffice"("id", "companyId") ON DELETE RESTRICT
);
CREATE INDEX "MachineAllocationEvent_companyId_allocationId_createdAt_idx"
  ON "MachineAllocationEvent"("companyId", "allocationId", "createdAt");

-- ---------- booking settings singleton ----------
CREATE TABLE "MachineBookingSettings" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "bufferBeforeMinutes" INTEGER NOT NULL DEFAULT 15,
  "bufferAfterMinutes" INTEGER NOT NULL DEFAULT 15,
  "handoverGraceMinutes" INTEGER,
  "requestRoutingDepartmentId" UUID,
  "autoNoShowEnabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "noShowGraceMinutes" INTEGER,
  "autoExpireEnabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "requestExpireAfterHours" INTEGER,
  "maxRequestHorizonDays" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY ("id"),
  UNIQUE ("companyId"),
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CHECK ("bufferBeforeMinutes" >= 0 AND "bufferAfterMinutes" >= 0)
);

-- ---------- operation catalogue: bundle V6 request hold/resume ----------
-- Blocking reviewer decisions — non-leadership-inheritable per the reviewed
-- inheritance rules (REJECT precedent).
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_REQUEST_HOLD','MACHINERY','Request Hold','Machinery: Machine requests and booking inbox — Request Hold',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_REQUEST_RESUME','MACHINERY','Request Resume','Machinery: Machine requests and booking inbox — Request Resume',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;

-- Sequence entity keys for request/allocation codes (reserved for M2+).
ALTER TYPE "SequenceEntityKey" ADD VALUE 'MACHINE_REQUEST';
ALTER TYPE "SequenceEntityKey" ADD VALUE 'MACHINE_ALLOCATION';

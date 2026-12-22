import type { PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { AccessDeniedError } from '../access-control/errors.js';
import { OP_PURCHASE_VIEW } from './types.js';
import type { BatchMachineOperationEvaluator } from './types.js';

/**
 * Sensitive-evidence download guard for the GENERIC document routes.
 *
 * Machine documents live behind typed MachineDocument links — invisible to
 * the generic DocumentLink scope chain, so without this guard anyone with
 * DOCUMENT_READ at the document's captured scope could stream sensitive
 * invoice/rental/deposit evidence, bypassing the operation-gated domain rules.
 *
 * Rule: if the document is linked as a machine document whose type is
 * sensitive, the caller must either
 *   a) hold an active privileged-admin role (COMPANY_OWNER / HO_ADMIN — the
 *      explicit top-tier admin policy, never inferred from ordinary READ
 *      permission), or
 *   b) effectively hold the type's sensitiveOperationKey (defaulting to
 *      MACHINERY_PURCHASE_DETAILS_VIEW) at the machine's backing department.
 * EVERY sensitive machine link must pass independently — a permissive link
 * (e.g. a non-sensitive or accessible machine) never rescues a restrictive
 * one: most-restrictive-wins across all linked records. Photos are not
 * sensitive and never guarded here.
 */
export function makeMachineryDownloadGuard(
  prisma: PrismaClient,
  batchEvaluator: BatchMachineOperationEvaluator,
  privilegedAdmin: (principalId: string, companyId: string) => Promise<boolean>,
): (actor: ActorContext, companyId: string, documentId: string) => Promise<void> {
  return async (actor, companyId, documentId) => {
    const links = await prisma.machineDocument.findMany({
      where: { companyId, documentId },
      select: {
        machineId: true,
        documentType: {
          select: { sensitive: true, sensitiveOperationKey: true, key: true },
        },
        machine: { select: { departmentId: true } },
      },
      take: 50,
    });
    const sensitiveLinks = links.filter((l) => l.documentType.sensitive);
    if (sensitiveLinks.length === 0) return;

    if (await privilegedAdmin(actor.actorId, companyId)) return;

    for (const link of sensitiveLinks) {
      const opKey = link.documentType.sensitiveOperationKey ?? OP_PURCHASE_VIEW;
      const pass = await batchEvaluator(actor, companyId, opKey, [link.machine.departmentId]);
      if (!pass.has(link.machine.departmentId)) {
        throw new AccessDeniedError(
          `sensitive machine evidence — operation ${opKey} at the machine's backing department is required to download this document`,
        );
      }
    }
  };
}

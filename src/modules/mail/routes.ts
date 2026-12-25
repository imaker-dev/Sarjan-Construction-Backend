import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { ForbiddenError } from '../../common/errors/app-error.js';
import type { MailService } from './service.js';

const SendMailBody = Type.Object({
  to: Type.Union([Type.String({ format: 'email' }), Type.Array(Type.String({ format: 'email' }))]),
  cc: Type.Optional(
    Type.Union([Type.String({ format: 'email' }), Type.Array(Type.String({ format: 'email' }))]),
  ),
  bcc: Type.Optional(
    Type.Union([Type.String({ format: 'email' }), Type.Array(Type.String({ format: 'email' }))]),
  ),
  subject: Type.String({ minLength: 1, maxLength: 250 }),
  text: Type.Optional(Type.String()),
  html: Type.Optional(Type.String()),
});

export function mailRoutes(mailService: MailService) {
  return async function routes(app: FastifyInstance) {
    const platformAdminGuard = async (req: FastifyRequest) => {
      await app.authenticate(req);
      const actorId = (req.principal as { actorId?: string } | undefined)?.actorId;
      if (!actorId) throw new ForbiddenError('PLATFORM_ADMIN_REQUIRED');
      const assignment = await app.prisma.roleAssignment.findFirst({
        where: {
          principalId: actorId,
          revokedAt: null,
          company: { isPlatform: true },
          role: { key: 'PLATFORM_ADMIN' },
        },
        select: { id: true },
      });
      if (!assignment) {
        throw new ForbiddenError('Only platform administrators can access global mail endpoints');
      }
    };

    // View active mail server configuration details
    app.get(
      '/mail/config',
      {
        preHandler: [platformAdminGuard],
      },
      async () => {
        return mailService.getConfig();
      },
    );

    // Verify connectivity and authentication with SMTP mail server
    app.post(
      '/mail/verify',
      {
        preHandler: [platformAdminGuard],
      },
      async () => {
        const connected = await mailService.verifyConnection();
        return {
          connected,
          message: connected
            ? 'SMTP server connection and credentials verified successfully'
            : 'Failed to connect to SMTP server. Please verify network or password',
        };
      },
    );

    // Send a message via SMTP mail server
    app.post(
      '/mail/send',
      {
        preHandler: [platformAdminGuard],
        schema: {
          body: SendMailBody,
        },
      },
      async (req) => {
        const body = req.body as {
          to: string | string[];
          cc?: string | string[];
          bcc?: string | string[];
          subject: string;
          text?: string;
          html?: string;
        };

        const result = await mailService.sendMail(body);
        return result;
      },
    );
  };
}

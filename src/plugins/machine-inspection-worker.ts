import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import type { MachineInspectionWorker } from '../modules/machinery/inspection/worker.js';

declare module 'fastify' {
  interface FastifyInstance {
    machineInspectionWorker?: MachineInspectionWorker;
  }
}

/**
 * Machine inspection reconciliation worker lifecycle — same enablement rule
 * as the attendance worker: runs inside the app process only when
 * NOTIFICATIONS_WORKER is 'on' or 'auto' in production.
 */
export default fp(
  async function machineInspectionWorkerPlugin(
    app: FastifyInstance,
    opts: { worker?: MachineInspectionWorker },
  ) {
    const mode = app.config.NOTIFICATIONS_WORKER;
    const enabled = mode === 'on' || (mode === 'auto' && app.config.NODE_ENV === 'production');
    if (!enabled) return;
    const worker = opts.worker;
    if (worker === undefined) {
      throw new Error('machine inspection worker is enabled but no worker was provided');
    }
    app.addHook('onReady', async () => {
      await worker.start();
      app.log.info('machine inspection reconciliation worker started');
    });
    app.addHook('onClose', async () => {
      await worker.close();
    });
    app.decorate('machineInspectionWorker', worker);
  },
  { name: 'machine-inspection-worker', dependencies: ['config', 'redis'] },
);

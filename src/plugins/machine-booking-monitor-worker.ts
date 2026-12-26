import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import type { MachineBookingMonitorWorker } from '../modules/machinery/monitoring-worker.js';

declare module 'fastify' {
  interface FastifyInstance {
    machineBookingMonitorWorker?: MachineBookingMonitorWorker;
  }
}

/**
 * Machine booking monitor worker lifecycle — same enablement rule as the
 * inspection worker: runs inside the app process only when
 * NOTIFICATIONS_WORKER is 'on' or 'auto' in production.
 */
export default fp(
  async function machineBookingMonitorWorkerPlugin(
    app: FastifyInstance,
    opts: { worker?: MachineBookingMonitorWorker },
  ) {
    const mode = app.config.NOTIFICATIONS_WORKER;
    const enabled = mode === 'on' || (mode === 'auto' && app.config.NODE_ENV === 'production');
    if (!enabled) return;
    const worker = opts.worker;
    if (worker === undefined) {
      throw new Error('machine booking monitor worker is enabled but no worker was provided');
    }
    app.addHook('onReady', async () => {
      await worker.start();
      app.log.info('machine booking monitor worker started');
    });
    app.addHook('onClose', async () => {
      await worker.close();
    });
    app.decorate('machineBookingMonitorWorker', worker);
  },
  { name: 'machine-booking-monitor-worker', dependencies: ['config', 'redis'] },
);

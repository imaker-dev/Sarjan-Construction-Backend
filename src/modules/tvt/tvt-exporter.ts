import PDFDocument from 'pdfkit';
import type {
  TvtAttendanceMethod,
  TvtExpectationStatus,
  TvtMarkMethod,
  TvtReminderDispatchStatus,
  TvtSessionStatus,
  TvtStartMode,
} from './types.js';

export interface TvtExportRosterRow {
  displayName: string;
  employeeCode: string;
  labourId: string | null;
  status: TvtExpectationStatus;
  expected: boolean;
  method: TvtMarkMethod | null;
  markedAt: string;
  markedBy: string;
}

export interface TvtExportCorrectionRow {
  displayName: string;
  employeeCode: string;
  fromStatus: TvtExpectationStatus;
  toStatus: TvtExpectationStatus;
  reason: string;
  correctedBy: string;
  correctedAt: string;
}

export interface TvtExportReminderRow {
  offsetMinutes: number;
  dueAt: string;
  status: TvtReminderDispatchStatus;
  recipientCount: number;
  dispatchedAt: string;
}

export interface TvtExportPayload {
  sessionId: string;
  title: string;
  topic: string;
  description: string | null;
  status: TvtSessionStatus;
  scheduleId: string | null;
  siteLabel: string;
  projectLabel: string;
  timezone: string;
  businessDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  startMode: TvtStartMode | null;
  attendanceMethod: TvtAttendanceMethod | null;
  trainerName: string | null;
  meetingPoint: string | null;
  startedAt: string;
  startedBy: string;
  closedAt: string;
  closedBy: string;
  cancelledAt: string;
  cancelledBy: string;
  cancelReason: string | null;
  counts: {
    expectedCount: number;
    presentCount: number;
    absentCount: number;
    pendingCount: number;
    walkInCount: number;
  };
  roster: TvtExportRosterRow[];
  corrections: TvtExportCorrectionRow[];
  reminders: TvtExportReminderRow[];
}

export function buildTvtExportFileName(
  titleOrTopic: string,
  businessDate: string,
  ext: 'csv' | 'pdf',
): string {
  const slug =
    titleOrTopic
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || businessDate;
  return `tvt-session-${slug}.${ext}`;
}

function formatAttendanceCode(status: TvtExpectationStatus): string {
  if (status === 'PRESENT') return 'P';
  if (status === 'ABSENT') return 'A';
  return 'Unmarked';
}

/**
 * RFC 4180 CSV cell escaping + formula-injection neutralization.
 * Prefixes leading =, +, -, @, tab, or CR with an apostrophe before quoting.
 */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function csvLine(cells: readonly unknown[]): string {
  return cells.map(sanitizeCsvCell).join(',');
}

export function renderTvtExportCsv(data: TvtExportPayload): Buffer {
  const lines: string[] = [
    csvLine(['TVT Session Export']),
    csvLine(['Session ID', data.sessionId]),
    csvLine(['Title', data.title]),
    csvLine(['Topic', data.topic]),
    csvLine(['Description', data.description ?? '-']),
    csvLine(['Status', data.status]),
    csvLine(['Schedule ID', data.scheduleId ?? '-']),
    csvLine(['Site', data.siteLabel]),
    csvLine(['Project', data.projectLabel]),
    csvLine(['Timezone', data.timezone]),
    csvLine(['Business Date', data.businessDate]),
    csvLine(['Scheduled Start', data.scheduledStart]),
    csvLine(['Scheduled End', data.scheduledEnd]),
    csvLine(['Start Mode', data.startMode ?? '-']),
    csvLine(['Attendance Method', data.attendanceMethod ?? '-']),
    csvLine(['Trainer', data.trainerName ?? '-']),
    csvLine(['Meeting Point', data.meetingPoint ?? '-']),
    csvLine(['Started At', data.startedAt, 'Started By', data.startedBy]),
    csvLine(['Closed At', data.closedAt, 'Closed By', data.closedBy]),
    csvLine([
      'Cancelled At',
      data.cancelledAt,
      'Cancelled By',
      data.cancelledBy,
      'Reason',
      data.cancelReason ?? '-',
    ]),
    csvLine([
      'Summary Counts',
      `Expected: ${data.counts.expectedCount}`,
      `Present: ${data.counts.presentCount}`,
      `Absent: ${data.counts.absentCount}`,
      `Pending: ${data.counts.pendingCount}`,
      `Walk-in: ${data.counts.walkInCount}`,
    ]),
    '',
    csvLine([
      'Worker Name',
      'Employee Code',
      'Labour ID',
      'Status',
      'Type',
      'Method',
      'Marked At',
      'Marked By',
    ]),
  ];

  for (const row of data.roster) {
    lines.push(
      csvLine([
        row.displayName,
        row.employeeCode,
        row.labourId ?? '-',
        formatAttendanceCode(row.status),
        row.expected ? 'Expected' : 'Walk-in',
        row.method ?? '-',
        row.markedAt,
        row.markedBy,
      ]),
    );
  }

  if (data.corrections.length > 0) {
    lines.push('', csvLine(['Post-Close Corrections']));
    lines.push(
      csvLine([
        'Worker Name',
        'Employee Code',
        'From Status',
        'To Status',
        'Reason',
        'Corrected By',
        'Corrected At',
      ]),
    );
    for (const c of data.corrections) {
      lines.push(
        csvLine([
          c.displayName,
          c.employeeCode,
          c.fromStatus,
          c.toStatus,
          c.reason,
          c.correctedBy,
          c.correctedAt,
        ]),
      );
    }
  }

  if (data.reminders.length > 0) {
    lines.push('', csvLine(['Reminder Dispatches']));
    lines.push(csvLine(['Offset (min)', 'Due At', 'Status', 'Recipients', 'Dispatched At']));
    for (const r of data.reminders) {
      lines.push(
        csvLine([r.offsetMinutes, r.dueAt, r.status, r.recipientCount, r.dispatchedAt]),
      );
    }
  }

  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

export async function renderTvtExportPdf(data: TvtExportPayload): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 36 });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer | Uint8Array) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;

  const ensureSpace = (needed: number) => {
    if (doc.y + needed > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
    }
  };

  // Header Banner
  doc.rect(left, doc.y, width, 42).fill('#1E3A5F');
  const headerY = doc.y + 8;
  doc
    .font('Helvetica-Bold')
    .fontSize(13)
    .fillColor('#FFFFFF')
    .text(`TVT Session: ${data.title}`, left + 10, headerY, { width: width - 110 });
  doc
    .font('Helvetica-Bold')
    .fontSize(9)
    .fillColor('#E2E8F0')
    .text(data.status, left + width - 95, headerY + 2, { width: 85, align: 'right' });
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor('#CBD5E1')
    .text(`${data.siteLabel}  |  ${data.projectLabel}`, left + 10, headerY + 18, {
      width: width - 20,
    });
  doc.y = headerY + 38;

  // Metadata Grid
  doc.font('Helvetica').fontSize(8.5).fillColor('#1E293B');
  const metaRows: [string, string][] = [
    ['Date / Window', `${data.businessDate} (${data.scheduledStart} - ${data.scheduledEnd}) [${data.timezone}]`],
    ['Topic / Mode', `${data.topic}  |  Start: ${data.startMode ?? '-'}  |  Method: ${data.attendanceMethod ?? '-'}`],
    ['Trainer / Location', `Trainer: ${data.trainerName ?? '-'}  |  Point: ${data.meetingPoint ?? '-'}`],
    ['Lifecycle', `Started: ${data.startedAt} (${data.startedBy})  |  Closed: ${data.closedAt} (${data.closedBy})`],
  ];
  if (data.status === 'CANCELLED') {
    metaRows.push([
      'Cancellation',
      `${data.cancelledAt} (${data.cancelledBy}) — ${data.cancelReason ?? '-'}`,
    ]);
  }
  for (const [k, v] of metaRows) {
    doc.font('Helvetica-Bold').text(`${k}: `, left, doc.y, { continued: true });
    doc.font('Helvetica').text(v, { width });
  }

  // KPI Bar
  doc.moveDown(0.5);
  const kpiY = doc.y;
  const kpis = [
    ['Expected', String(data.counts.expectedCount)],
    ['Present', String(data.counts.presentCount)],
    ['Absent', String(data.counts.absentCount)],
    ['Pending', String(data.counts.pendingCount)],
    ['Walk-in', String(data.counts.walkInCount)],
  ];
  const boxW = width / kpis.length;
  kpis.forEach(([label, val], i) => {
    const x = left + i * boxW;
    doc.rect(x, kpiY, boxW - 4, 30).fillAndStroke('#F8FAFC', '#CBD5E1');
    doc.font('Helvetica').fontSize(7.5).fillColor('#64748B').text(label ?? '', x + 6, kpiY + 4);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F172A').text(val ?? '', x + 6, kpiY + 14);
  });
  doc.y = kpiY + 38;

  const drawTable = (title: string, headers: string[], ratios: number[], rows: string[][]) => {
    ensureSpace(44);
    doc.moveDown(0.4);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#1E3A5F').text(title, left);
    doc.moveDown(0.25);
    const colWidths = ratios.map((r) => Math.floor(width * r));
    const rowH = 18;

    const drawHeader = () => {
      ensureSpace(rowH + 4);
      const y = doc.y;
      doc.rect(left, y, width, rowH).fill('#1E3A5F');
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF');
      let x = left + 4;
      headers.forEach((h, i) => {
        doc.text(h, x, y + 5, { width: (colWidths[i] ?? 50) - 6, ellipsis: true, lineBreak: false });
        x += colWidths[i] ?? 50;
      });
      doc.y = y + rowH;
    };

    drawHeader();
    rows.forEach((row, idx) => {
      if (doc.y + rowH > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        drawHeader();
      }
      const y = doc.y;
      if (idx % 2 === 1) {
        doc.rect(left, y, width, rowH).fill('#F8FAFC');
      }
      doc.font('Helvetica').fontSize(7.5).fillColor('#0F172A');
      let x = left + 4;
      row.forEach((cell, i) => {
        doc.text(cell, x, y + 5, { width: (colWidths[i] ?? 50) - 6, ellipsis: true, lineBreak: false });
        x += colWidths[i] ?? 50;
      });
      doc.y = y + rowH;
    });
  };

  drawTable(
    'Roster Attendance',
    ['Worker Name', 'Emp Code', 'Labour ID', 'Status', 'Type', 'Method', 'Marked At', 'Marked By'],
    [0.2, 0.11, 0.11, 0.08, 0.1, 0.09, 0.16, 0.15],
    data.roster.map((r) => [
      r.displayName,
      r.employeeCode,
      r.labourId ?? '-',
      formatAttendanceCode(r.status),
      r.expected ? 'Expected' : 'Walk-in',
      r.method ?? '-',
      r.markedAt,
      r.markedBy,
    ]),
  );

  if (data.corrections.length > 0) {
    drawTable(
      'Post-Close Corrections',
      ['Worker', 'From', 'To', 'Reason', 'Corrected By', 'Corrected At'],
      [0.2, 0.1, 0.1, 0.28, 0.16, 0.16],
      data.corrections.map((c) => [
        `${c.displayName} (${c.employeeCode})`,
        c.fromStatus,
        c.toStatus,
        c.reason,
        c.correctedBy,
        c.correctedAt,
      ]),
    );
  }

  if (data.reminders.length > 0) {
    drawTable(
      'Reminder Dispatches',
      ['Offset (min)', 'Due At', 'Status', 'Recipients', 'Dispatched At'],
      [0.14, 0.24, 0.24, 0.14, 0.24],
      data.reminders.map((r) => [
        String(r.offsetMinutes),
        r.dueAt,
        r.status,
        String(r.recipientCount),
        r.dispatchedAt,
      ]),
    );
  }

  doc.end();
  return done;
}

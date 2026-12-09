import html2pdf from 'html2pdf.js';
import { PDFDocument } from 'pdf-lib';
import { ServiceTicket, getApproverPoAfeCcFromTicket } from './serviceTickets';
import { supabase } from '../lib/supabaseClient';

/** Escape a value for safe interpolation into the PDF HTML (these strings are rendered via innerHTML). */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** yyyy-mm-dd parses as UTC midnight in JS, which shifts the calendar day west of UTC (e.g. Americas). */
function parseDateForTicketPdf(dateStr: string): Date {
  const trimmed = dateStr.trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (ymd) {
    return new Date(parseInt(ymd[1], 10), parseInt(ymd[2], 10) - 1, parseInt(ymd[3], 10));
  }
  return new Date(trimmed);
}

function formatTicketDateMmDdYyyy(dateStr: string): string {
  const d = parseDateForTicketPdf(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  return `${(d.getMonth() + 1).toString().padStart(2, '0')}/${d.getDate().toString().padStart(2, '0')}/${d.getFullYear()}`;
}

interface PdfExportResult {
  blob: Blob;
  filename: string;
  storageUrl?: string;
}

// Map database rate types to column codes
const RATE_TYPE_MAP: { [key: string]: 'RT' | 'TT' | 'FT' | 'OT' } = {
  'Shop Time': 'RT',
  'Travel Time': 'TT', 
  'Field Time': 'FT',
  'Shop Overtime': 'OT',
  'Field Overtime': 'OT',
};

const getRateCode = (rateType?: string): 'RT' | 'TT' | 'FT' | 'OT' => {
  return RATE_TYPE_MAP[rateType || ''] || 'RT';
};

// Round UP to nearest 0.25 hour (never round down)
const roundToHalfHour = (hours: number): number => {
  return Math.ceil(hours * 4) / 4;
};

function sumEntryHours(ticket: ServiceTicket): number {
  return (ticket.entries ?? []).reduce((s, e) => s + (Number(e.hours) || 0), 0);
}

function sumHoursByRateType(ticket: ServiceTicket): number {
  const h = ticket.hoursByRateType;
  if (!h) return 0;
  return (
    (Number(h['Shop Time']) || 0) +
    (Number(h['Travel Time']) || 0) +
    (Number(h['Field Time']) || 0) +
    (Number(h['Shop Overtime']) || 0) +
    (Number(h['Field Overtime']) || 0)
  );
}

/**
 * Approved / edited tickets store frozen totals in hoursByRateType while entries may still be raw time logs.
 * Use frozen buckets for PDF when they disagree (same class of bug as invoice batch PDFs).
 */
function shouldUseFrozenHoursForServiceTicketPdf(ticket: ServiceTicket): boolean {
  const frozen = sumHoursByRateType(ticket);
  if (frozen <= 0) return !(ticket.entries && ticket.entries.length > 0);
  if (!ticket.entries?.length) return true;
  return Math.abs(sumEntryHours(ticket) - frozen) > 0.02;
}

type PdfDescriptionLine = { text: string; st: number; tt: number; ft: number; so: number; fo: number };

function buildPdfDescriptionLinesFromEntries(ticket: ServiceTicket): PdfDescriptionLine[] {
  const merged = new Map<string, PdfDescriptionLine>();
  [...ticket.entries].reverse().forEach((entry) => {
    const desc = entry.description || 'Work performed';
    const rateCode = getRateCode(entry.rate_type);
    const roundedHours = roundToHalfHour(Number(entry.hours) || 0);
    const existing = merged.get(desc);
    if (existing) {
      if (rateCode === 'RT') existing.st += roundedHours;
      else if (rateCode === 'TT') existing.tt += roundedHours;
      else if (rateCode === 'FT') existing.ft += roundedHours;
      if (entry.rate_type === 'Shop Overtime') existing.so += roundedHours;
      if (entry.rate_type === 'Field Overtime') existing.fo += roundedHours;
    } else {
      merged.set(desc, {
        text: desc,
        st: rateCode === 'RT' ? roundedHours : 0,
        tt: rateCode === 'TT' ? roundedHours : 0,
        ft: rateCode === 'FT' ? roundedHours : 0,
        so: entry.rate_type === 'Shop Overtime' ? roundedHours : 0,
        fo: entry.rate_type === 'Field Overtime' ? roundedHours : 0,
      });
    }
  });
  return [...merged.values()];
}

/** One table row with non-zero columns (matches standalone ticket PDF layout). */
function buildPdfDescriptionLinesFromHoursByRateType(ticket: ServiceTicket): PdfDescriptionLine[] {
  const hbr = ticket.hoursByRateType;
  const st = roundToHalfHour(Number(hbr['Shop Time']) || 0);
  const tt = roundToHalfHour(Number(hbr['Travel Time']) || 0);
  const ft = roundToHalfHour(Number(hbr['Field Time']) || 0);
  const so = roundToHalfHour(Number(hbr['Shop Overtime']) || 0);
  const fo = roundToHalfHour(Number(hbr['Field Overtime']) || 0);
  if (st + tt + ft + so + fo <= 0) return [];
  const ent = ticket.entries?.find((e) => e.description?.trim());
  const text = ent?.description?.trim() || ticket.entries?.[0]?.description?.trim() || 'Work performed';
  return [{ text, st, tt, ft, so, fo }];
}

function computeServiceTicketPdfHoursAndLines(ticket: ServiceTicket): {
  rtHours: number;
  ttHours: number;
  ftHours: number;
  shopOtHours: number;
  fieldOtHours: number;
  descriptionLines: PdfDescriptionLine[];
} {
  const useFrozen = shouldUseFrozenHoursForServiceTicketPdf(ticket);
  const hbr = ticket.hoursByRateType;

  if (useFrozen) {
    return {
      rtHours: roundToHalfHour(Number(hbr['Shop Time']) || 0),
      ttHours: roundToHalfHour(Number(hbr['Travel Time']) || 0),
      ftHours: roundToHalfHour(Number(hbr['Field Time']) || 0),
      shopOtHours: roundToHalfHour(Number(hbr['Shop Overtime']) || 0),
      fieldOtHours: roundToHalfHour(Number(hbr['Field Overtime']) || 0),
      descriptionLines: buildPdfDescriptionLinesFromHoursByRateType(ticket),
    };
  }

  return {
    rtHours: ticket.entries.reduce((sum, e) => sum + (getRateCode(e.rate_type) === 'RT' ? roundToHalfHour(Number(e.hours) || 0) : 0), 0),
    ttHours: ticket.entries.reduce((sum, e) => sum + (getRateCode(e.rate_type) === 'TT' ? roundToHalfHour(Number(e.hours) || 0) : 0), 0),
    ftHours: ticket.entries.reduce((sum, e) => sum + (getRateCode(e.rate_type) === 'FT' ? roundToHalfHour(Number(e.hours) || 0) : 0), 0),
    shopOtHours: ticket.entries.reduce(
      (sum, e) => sum + (e.rate_type === 'Shop Overtime' ? roundToHalfHour(Number(e.hours) || 0) : 0),
      0
    ),
    fieldOtHours: ticket.entries.reduce(
      (sum, e) => sum + (e.rate_type === 'Field Overtime' ? roundToHalfHour(Number(e.hours) || 0) : 0),
      0
    ),
    descriptionLines: buildPdfDescriptionLinesFromEntries(ticket),
  };
}

/** Wait for layout and images so html2canvas captures complete content.
 * html2canvas fails to render off-screen elements correctly. */
async function waitForPdfElementReady(element: HTMLElement | null): Promise<void> {
  if (!element) return;
  const img = element.querySelector('img');
  if (img && !img.complete) {
    await new Promise<void>((resolve) => {
      img.onload = () => resolve();
      img.onerror = () => resolve();
      setTimeout(resolve, 3000);
    });
  }
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

// Generate PDF from HTML that matches the Excel template exactly
export async function downloadPdfFromHtml(
  ticket: ServiceTicket,
  expenses: Array<{
    expense_type: string;
    description: string;
    quantity: number;
    rate: number;
    unit?: string;
  }> = []
): Promise<void> {
  const { rtHours, ttHours, ftHours, shopOtHours, fieldOtHours, descriptionLines: rawLines } =
    computeServiceTicketPdfHoursAndLines(ticket);

  // Use employee-specific rates from ticket
  const rtRate = ticket.rates.rt;
  const ttRate = ticket.rates.tt;
  const ftRate = ticket.rates.ft;
  const shopOtRate = ticket.rates.shop_ot;
  const fieldOtRate = ticket.rates.field_ot;

  const shopOtAmount = shopOtHours * shopOtRate;
  const fieldOtAmount = fieldOtHours * fieldOtRate;

  const rtAmount = rtHours * rtRate;
  const ttAmount = ttHours * ttRate;
  const ftAmount = ftHours * ftRate;
  const otAmount = shopOtAmount + fieldOtAmount;
  const expensesTotal = expenses.reduce((sum, e) => sum + (e.quantity * e.rate), 0);
  const grandTotal = rtAmount + ttAmount + ftAmount + otAmount + expensesTotal;

  const descriptionLines = [...rawLines];

  // Pad to 10 rows minimum
  while (descriptionLines.length < 10) {
    descriptionLines.push({ text: '', st: 0, tt: 0, ft: 0, so: 0, fo: 0 });
  }

  // Get employee name and email from first entry
  const employeeName = ticket.entries[0]?.user?.first_name && ticket.entries[0]?.user?.last_name
    ? `${ticket.entries[0].user.first_name} ${ticket.entries[0].user.last_name}`
    : ticket.userName || 'Unknown';
  const employeeEmail = ticket.entries[0]?.user?.email || '';

  const rawTicketDate = ticket.date || ticket.entries[0]?.date;
  const ticketDate = rawTicketDate
    ? formatTicketDateMmDdYyyy(rawTicketDate)
    : formatTicketDateMmDdYyyy(
        `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`
      );
  const { approver, poAfe, cc } = getApproverPoAfeCcFromTicket(ticket, ticket.customerInfo as any);
  const otherVal = ticket.projectOther ?? ticket.customerInfo.location_code ?? '';

  const html = `
    <div id="service-ticket" style="
      width: 8.5in;
      font-family: Arial, sans-serif;
      font-size: 9pt;
      color: #000;
      background: #fff;
      padding: 0.3in;
      box-sizing: border-box;
    ">
      <!-- Header -->
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <div style="width: 180px;">
          <img 
            src="/ionex-logo.png" 
            alt="IONEX Systems" 
            style="max-width: 180px; max-height: 60px; height: auto;" 
            onerror="this.onerror=null; this.src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22180%22 height=%2250%22><text x=%220%22 y=%2235%22 font-family=%22Arial%22 font-size=%2224%22 font-weight=%22bold%22 fill=%22%23cc0000%22>IONEX</text></svg>';"
          />
        </div>
        <div style="flex: 1; text-align: center;">
          <div style="font-size: 16pt; font-weight: bold; letter-spacing: 2px;">SERVICE TICKET</div>
        </div>
        <div style="width: 140px; text-align: right;">
          <div style="font-size: 8pt; color: #666;">Ticket:</div>
          <div style="font-size: 11pt; font-weight: bold; border: 1px solid #000; padding: 4px 8px; display: inline-block; background: #f5f5f5;">
            ${ticket.ticketNumber || ticket.id.substring(0, 8).toUpperCase()}
          </div>
        </div>
      </div>

      <!-- Customer Info and Service Info Row -->
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <!-- Service Info (Left) -->
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Service Info</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt;">
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 60px;">Job ID</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; border-right: 1px solid #ccc;">${ticket.projectNumber || ''}</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 60px;">Job Type</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">AUTO</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Tech</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${employeeName}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Email</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${employeeEmail}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Date</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticketDate}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Address</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">2-3650 19th Street NE</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">City</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Calgary, AB</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px;">Postal</td>
              <td colspan="3" style="padding: 2px 4px;">T2E 6V2</td>
            </tr>
          </table>
        </div>

        <!-- Customer Info (Right) -->
        <div style="flex: 1.2; border: 1px solid #000;">
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt; table-layout: fixed;">
            <colgroup>
              <col style="width: 100px;" />
              <col />
              <col style="width: 50px;" />
              <col />
            </colgroup>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 100px;">Customer Name</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc; font-weight: bold;">${ticket.customerInfo.name}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Billing Address</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.address || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">City/Province</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.city || ''}${ticket.customerInfo.state ? ', ' + ticket.customerInfo.state : ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Postal Code</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.zip_code || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Contact Name</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.contact_name || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Contact Email</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; border-right: 1px solid #ccc;">${ticket.customerInfo.email || ''}</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Phone</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.phone || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Service Location</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.service_location || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; width: 100px;">PO/AFE/CC (Cost Center)</td>
              <td style="padding: 2px 4px; border-right: 1px solid #ccc;">${poAfe}</td>
              <td style="padding: 2px 4px; width: 40px;">Coding</td>
              <td style="padding: 2px 4px;">${cc}</td>
            </tr>
            <tr style="border-top: 1px solid #ccc;">
              <td style="padding: 2px 4px; width: 100px;">Approver</td>
              <td style="padding: 2px 4px; border-right: 1px solid #ccc;">${approver}</td>
              <td style="padding: 2px 4px; width: 40px;">Other</td>
              <td style="padding: 2px 4px;">${otherVal}</td>
            </tr>
          </table>
        </div>
      </div>

      <!-- Service Description (table for aligned ST, FT, TT, SO, FO columns) -->
      <div style="border: 1px solid #000; margin-bottom: 10px;">
        <table style="width: 100%; border-collapse: collapse; table-layout: fixed;">
          <colgroup>
            <col style="width: auto;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
          </colgroup>
          <thead>
            <tr style="background: #e0e0e0; font-weight: bold; border-bottom: 1px solid #000;">
              <td style="padding: 3px 6px;">Service Description</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">ST</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">FT</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">TT</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">SO</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">FO</td>
            </tr>
          </thead>
          <tbody>
            ${descriptionLines.map(line => `
            <tr style="border-bottom: 1px solid #eee;">
              <td style="padding: 2px 4px; font-size: 8pt; height: 20px; vertical-align: top; box-sizing: border-box;">${line.text || '&nbsp;'}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.st || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.ft || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.tt || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.so || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.fo || ''}</td>
            </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr style="border-top: 2px solid #000; background: #f5f5f5; font-weight: bold;">
              <td style="padding: 4px 6px; text-align: right;">Total Time</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${rtHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${ftHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${ttHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${shopOtHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${fieldOtHours || ''}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <!-- Rates Row -->
      <div style="display: flex; gap: 20px; margin-bottom: 10px; font-size: 8pt;">
        <div><strong>Shop Time (ST) Rate:</strong> $${rtRate.toFixed(2)}</div>
        <div><strong>Field Time (FT) Rate:</strong> $${ftRate.toFixed(2)}</div>
        <div><strong>Travel Time (TT) Rate:</strong> $${ttRate.toFixed(2)}</div>
        <div><strong>Shop OT (SO) Rate:</strong> $${shopOtRate.toFixed(2)}</div>
        <div><strong>Field OT (FO) Rate:</strong> $${fieldOtRate.toFixed(2)}</div>
      </div>

      <!-- Travel/Expenses and Summary Row -->
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <!-- Travel/Expenses (single table, no spacer, so no gap below Total Expenses) -->
        <div style="flex: 1; border: 1px solid #000; display: flex; flex-direction: column;">
          <table style="width: 100%; border-collapse: collapse; table-layout: fixed; flex: 1;">
            <colgroup>
              <col style="width: auto;" />
              <col style="width: 60px;" />
              <col style="width: 40px;" />
              <col style="width: 60px;" />
            </colgroup>
            <thead>
              <tr style="background: #e0e0e0; font-weight: bold; border-bottom: 1px solid #000;">
                <td style="padding: 3px 6px;">Expenses</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">RATE</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">QTY</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">SUB</td>
              </tr>
            </thead>
            <tbody>
              ${expenses.length > 0 ? expenses.map((expense) => `
              <tr style="border-bottom: 1px solid #eee;">
                <td style="padding: 2px 4px; font-size: 8pt; height: 20px; vertical-align: top; box-sizing: border-box;">${expense.description}${expense.unit ? ` (${expense.unit})` : ''}</td>
                <td style="padding: 2px 4px; text-align: right; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">$${expense.rate.toFixed(2)}</td>
                <td style="padding: 2px 4px; text-align: center; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">${expense.quantity.toFixed(2)}</td>
                <td style="padding: 2px 4px; text-align: right; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">$${(expense.quantity * expense.rate).toFixed(2)}</td>
              </tr>
              `).join('') : ''}
              ${Array.from({ length: Math.max(0, 6 - expenses.length) }).map(() => `
              <tr style="border-bottom: 1px solid #eee;">
                <td style="padding: 2px 4px; height: 20px; vertical-align: top; box-sizing: border-box;">&nbsp;</td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
              </tr>
              `).join('')}
            </tbody>
            <tfoot>
              <tr style="border-top: 2px solid #000; font-weight: bold; background: #f0f0f0;">
                <td style="padding: 4px 6px; text-align: right; vertical-align: bottom;">Total Expenses</td>
                <td style="padding: 4px 4px; border-left: 1px solid #000; vertical-align: bottom;"></td>
                <td style="padding: 4px 4px; border-left: 1px solid #000; vertical-align: bottom;"></td>
                <td style="padding: 4px 6px; border-left: 1px solid #000; text-align: right; vertical-align: bottom; font-size: 10pt;">$${expensesTotal.toFixed(2)}</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <!-- Service Ticket Summary -->
        <div style="width: 200px; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Service Ticket Summary</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt;">
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total ST</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${rtAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total FT</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${ftAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total TT</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${ttAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total SO</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${shopOtAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total FO</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${fieldOtAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total Expenses</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${expensesTotal.toFixed(2)}</td>
            </tr>
            <tr style="background: #f0f0f0;">
              <td style="padding: 4px 6px; font-weight: bold;">TOTAL</td>
              <td style="padding: 4px 6px; text-align: right; font-weight: bold; font-size: 10pt;">$${grandTotal.toFixed(2)}</td>
            </tr>
          </table>
        </div>
      </div>

      <!-- Customer Approval / Coding Row -->
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Customer Approval / Coding</div>
          <div style="padding: 20px 6px; font-size: 8pt;">
          </div>
        </div>
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Customer Signature</div>
          <div style="padding: 20px 6px; font-size: 8pt;">
            <div style="border-bottom: 1px solid #000; margin-bottom: 4px; height: 20px;"></div>
            <div>Signature</div>
          </div>
        </div>
      </div>

      <!-- Footer -->
      <div style="text-align: center; font-size: 7pt; color: #666; margin-top: 10px; border-top: 1px solid #ccc; padding-top: 6px;">
        IONEX Systems | Calgary, Alberta | Email: accounting@ionexsystems.com
      </div>
    </div>
  `;

  // Create a temporary container - must be in viewport for html2canvas to capture correctly
  // (off-screen elements at -9999px cause missing/incomplete content in merged PDFs)
  const container = document.createElement('div');
  container.innerHTML = html;
  container.style.cssText = 'position:fixed;left:0;top:0;width:8.5in;z-index:-1;pointer-events:none;opacity:0.01';
  document.body.appendChild(container);

  const element = container.querySelector('#service-ticket');

  try {
    await waitForPdfElementReady(element as HTMLElement);
    const opt = {
      margin: 0,
      filename: `ServiceTicket_${ticket.ticketNumber || ticket.id.substring(0, 8)}.pdf`,
      image: { type: 'jpeg', quality: 0.85 },
      html2canvas: { 
        scale: 2,
        useCORS: true,
        logging: false,
      },
      jsPDF: { 
        unit: 'in', 
        format: 'letter', 
        orientation: 'portrait' as const
      }
    };

    await html2pdf().set(opt).from(element).save();
  } finally {
    document.body.removeChild(container);
  }
}

/**
 * Generate PDF and optionally upload to Supabase Storage
 * Returns the PDF blob and storage URL if uploaded
 */
export async function generateBatchSummaryPdf(
  groupTickets: ServiceTicket[],
  allExpenses: Array<{ expense_type: string; description: string; quantity: number; rate: number; unit?: string }>,
  labourNotes?: Record<string, string>,
  summaryNo?: string
): Promise<Blob> {
  const firstTicket = groupTickets[0];
  if (!firstTicket) throw new Error('No tickets in batch');

  // Group labour by type + rate, and additionally by service-location + PO/AFE + CC when
  // the customer is CNRL. The CNRL batch grouping (project + approver + period) leaves
  // location and coding free to vary within a batch, so splitting labour rows on those
  // axes gives the approver and AP a per-line-item hour breakout to reconcile against
  // the invoice. Non-CNRL customers keep the original one-row-per-labour-type layout
  // (empty location/poAfe/cc fields).
  const isCnrl = (firstTicket.customerInfo.name ?? '').toUpperCase().includes('CNRL');
  const labourMap = new Map<string, { label: string; hours: number; amount: number; rate: number; typeKey: string; location: string; poAfe: string; cc: string; ticketNumbers: Set<string> }>();

  const addLabour = (type: string, label: string, hours: number, rate: number, ticketNumber: string, location: string, poAfe: string, cc: string) => {
    if (hours > 0) {
      const splitPart = isCnrl ? `${location}|${poAfe}|${cc}` : '';
      const key = `${type}_${rate}_${splitPart}`;
      const existing = labourMap.get(key);
      if (existing) {
        existing.hours += hours;
        existing.amount += hours * rate;
        if (ticketNumber) existing.ticketNumbers.add(ticketNumber);
      } else {
        const ticketNumbers = new Set<string>();
        if (ticketNumber) ticketNumbers.add(ticketNumber);
        labourMap.set(key, {
          label, hours, amount: hours * rate, rate, typeKey: type,
          location: isCnrl ? location : '',
          poAfe: isCnrl ? poAfe : '',
          cc: isCnrl ? cc : '',
          ticketNumbers,
        });
      }
    }
  };

  const employeeNames = new Set<string>();
  const employeeEmails = new Set<string>();
  const dates = new Set<string>();

  for (const ticket of groupTickets) {
    const { rtHours: tRt, ttHours: tTt, ftHours: tFt, shopOtHours: tSo, fieldOtHours: tFo } = computeServiceTicketPdfHoursAndLines(ticket);
    const tNum = (ticket.ticketNumber || '').toString().trim();
    const ov = (ticket as ServiceTicket & { headerOverrides?: { service_location?: string; po_afe?: string; cc?: string; approver?: string } | null }).headerOverrides ?? undefined;
    const coding = getApproverPoAfeCcFromTicket(ticket, ov ?? undefined);
    const tLoc = (ov?.service_location ?? ticket.location ?? (ticket as ServiceTicket & { projectLocation?: string }).projectLocation ?? ticket.customerInfo.service_location ?? '').trim();
    const tPoAfe = coding.poAfe;
    const tCc = coding.cc;

    addLabour('ST', 'Shop Time (ST)', tRt, ticket.rates.rt, tNum, tLoc, tPoAfe, tCc);
    addLabour('TT', 'Travel Time (TT)', tTt, ticket.rates.tt, tNum, tLoc, tPoAfe, tCc);
    addLabour('FT', 'Field Time (FT)', tFt, ticket.rates.ft, tNum, tLoc, tPoAfe, tCc);
    addLabour('SO', 'Shop OT (SO)', tSo, ticket.rates.shop_ot, tNum, tLoc, tPoAfe, tCc);
    addLabour('FO', 'Field OT (FO)', tFo, ticket.rates.field_ot, tNum, tLoc, tPoAfe, tCc);

    const name = ticket.entries[0]?.user?.first_name && ticket.entries[0]?.user?.last_name
      ? `${ticket.entries[0].user.first_name} ${ticket.entries[0].user.last_name}`
      : ticket.userName || 'Unknown';
    const email = ticket.entries[0]?.user?.email || '';
    if (name) employeeNames.add(name);
    if (email) employeeEmails.add(email);

    const rawTicketDate = ticket.date || ticket.entries[0]?.date;
    if (rawTicketDate) dates.add(rawTicketDate);
  }

  const employeeName = employeeNames.size > 1 ? 'Multiple Technicians' : (Array.from(employeeNames)[0] || 'Unknown');
  const employeeEmail = employeeEmails.size > 1 ? 'Multiple Emails' : (Array.from(employeeEmails)[0] || '');

  let ticketDate = '';
  if (dates.size > 0) {
    const sortedDates = Array.from(dates).sort();
    if (sortedDates.length === 1) {
      ticketDate = formatTicketDateMmDdYyyy(sortedDates[0]);
    } else {
      ticketDate = `${formatTicketDateMmDdYyyy(sortedDates[0])} - ${formatTicketDateMmDdYyyy(sortedDates[sortedDates.length - 1])}`;
    }
  } else {
    ticketDate = formatTicketDateMmDdYyyy(
      `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`
    );
  }

  // Group expenses
  const expenseMap = new Map<string, { expense_type: string; description: string; quantity: number; rate: number; unit?: string }>();
  for (const expense of allExpenses) {
    // Key by type, description, and rate to group identical expenses
    const key = `${expense.expense_type}_${expense.description}_${expense.rate}`;
    const existing = expenseMap.get(key);
    if (existing) {
      existing.quantity += expense.quantity;
    } else {
      expenseMap.set(key, { ...expense });
    }
  }
  const groupedExpenses = Array.from(expenseMap.values());
  const expensesTotal = groupedExpenses.reduce((sum, e) => sum + (e.quantity * e.rate), 0);

  const sortTicketNumbersArr = (arr: string[]): string[] => arr.slice().sort((a, b) => {
    const an = parseInt(a.replace(/\D+/g, ''), 10);
    const bn = parseInt(b.replace(/\D+/g, ''), 10);
    if (!isNaN(an) && !isNaN(bn) && an !== bn) return an - bn;
    return a.localeCompare(b);
  });
  // Preserve the canonical type order (ST → TT → FT → SO → FO) and within a type
  // sort by service-location then PO/AFE then CC so the split rows cluster sensibly.
  const TYPE_ORDER: Record<string, number> = { ST: 0, TT: 1, FT: 2, SO: 3, FO: 4 };
  const labourLines = Array.from(labourMap.values())
    .map((l) => ({
      ...l,
      ticketNumbersList: sortTicketNumbersArr(Array.from(l.ticketNumbers)),
    }))
    .sort((a, b) => {
      const ta = TYPE_ORDER[a.typeKey] ?? 99;
      const tb = TYPE_ORDER[b.typeKey] ?? 99;
      if (ta !== tb) return ta - tb;
      const la = (a.location || '').localeCompare(b.location || '');
      if (la !== 0) return la;
      const pa = (a.poAfe || '').localeCompare(b.poAfe || '');
      if (pa !== 0) return pa;
      return (a.cc || '').localeCompare(b.cc || '');
    });
  const totalLabourHours = labourLines.reduce((sum, l) => sum + l.hours, 0);
  const totalLabourAmount = labourLines.reduce((sum, l) => sum + l.amount, 0);
  const grandTotal = totalLabourAmount + expensesTotal;

  // Sorted unique ticket numbers for the cover row — gives the approver a quick reference
  // matching the per-ticket PDFs that follow in the merged bundle.
  const ticketNumbers = [...new Set(
    groupTickets.map((t) => (t.ticketNumber || '').toString().trim()).filter((s) => s.length > 0)
  )].sort((a, b) => {
    const an = parseInt(a.replace(/\D+/g, ''), 10);
    const bn = parseInt(b.replace(/\D+/g, ''), 10);
    if (!isNaN(an) && !isNaN(bn) && an !== bn) return an - bn;
    return a.localeCompare(b);
  });

  // Per-coding labour split now lives inside the Labour Summary itself (one row per
  // (type, rate, location, poAfe, cc) tuple), so the standalone breakdown table was
  // retired.

  const html = buildBatchSummaryPdfHtml(
    firstTicket,
    groupedExpenses,
    employeeName,
    employeeEmail,
    ticketDate,
    labourLines,
    totalLabourHours,
    totalLabourAmount,
    expensesTotal,
    grandTotal,
    labourNotes,
    ticketNumbers,
    summaryNo
  );

  const container = document.createElement('div');
  container.innerHTML = html;
  container.style.cssText = 'position:fixed;left:0;top:0;width:8.5in;z-index:-1;pointer-events:none;opacity:0.01';
  document.body.appendChild(container);

  const element = container.querySelector('#service-ticket-summary');

  try {
    await waitForPdfElementReady(element as HTMLElement);
    const opt = {
      margin: 0,
      filename: 'summary.pdf',
      image: { type: 'jpeg', quality: 0.85 },
      html2canvas: { scale: 2, useCORS: true, logging: false },
      jsPDF: { unit: 'in', format: 'letter', orientation: 'portrait' as const },
      // Honour the explicit page-break markers in the HTML so multi-page summaries
      // pick up the continuation header + repeated sign-off boxes per page.
      pagebreak: { mode: ['css', 'legacy'] },
    };

    const rawBlob = await html2pdf().set(opt).from(element).outputPdf('blob') as Blob;
    const pdfBlob = await stripExtraBlankPages(rawBlob);
    return pdfBlob;
  } finally {
    document.body.removeChild(container);
  }
}

function buildBatchSummaryPdfHtml(
  ticket: ServiceTicket,
  expenses: Array<{ expense_type: string; description: string; quantity: number; rate: number; unit?: string }>,
  employeeName: string,
  employeeEmail: string,
  ticketDate: string,
  labourLines: Array<{ label: string; hours: number; amount: number; rate: number; typeKey: string; location: string; poAfe: string; cc: string; ticketNumbersList: string[] }>,
  totalLabourHours: number,
  totalLabourAmount: number,
  expensesTotal: number,
  grandTotal: number,
  labourNotes?: Record<string, string>,
  ticketNumbers: string[] = [],
  summaryNo?: string
): string {
  // Customer Info header now defers Service Location / PO/AFE/CC / Coding entirely
  // to the labour summary — only Approver/Other still come from the first ticket.
  const { approver } = getApproverPoAfeCcFromTicket(ticket);
  const otherVal = ticket.projectOther ?? ticket.customerInfo.location_code ?? '';
  // When any labour row carries location/coding metadata, hours have been split per
  // line item. The Customer Info Service Location / PO/AFE / Coding cells then point
  // to the labour summary instead of locking in a single value.
  const labourSplitOnCoding = labourLines.some((l) => (l.location || '').trim() !== '' || (l.poAfe || '').trim() !== '' || (l.cc || '').trim() !== '');

  // Chunk labour rows across pages. Split rows render taller (Location + PO/AFE/CC
  // + Tickets sub-lines) so capacity drops; pick a row count that leaves head-room
  // for the customer info header on page 1 and the sign-off boxes on every page.
  const rowsFirstPage = labourSplitOnCoding ? 7 : 14;
  const rowsContinuedPage = labourSplitOnCoding ? 13 : 22;
  const chunks: Array<typeof labourLines> = [];
  if (labourLines.length === 0) {
    chunks.push([]);
  } else {
    let i = 0;
    chunks.push(labourLines.slice(i, i + rowsFirstPage));
    i += rowsFirstPage;
    while (i < labourLines.length) {
      chunks.push(labourLines.slice(i, i + rowsContinuedPage));
      i += rowsContinuedPage;
    }
  }

  const renderHeader = (isContinued: boolean) => `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <div style="width: 180px;">
          <img
            src="/ionex-logo.png"
            alt="IONEX Systems"
            style="max-width: 180px; max-height: 60px; height: auto;"
            onerror="this.onerror=null; this.src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22180%22 height=%2250%22><text x=%220%22 y=%2235%22 font-family=%22Arial%22 font-size=%2224%22 font-weight=%22bold%22 fill=%22%23cc0000%22>IONEX</text></svg>';"
          />
        </div>
        <div style="flex: 1; text-align: center;">
          <div style="font-size: 16pt; font-weight: bold; letter-spacing: 2px;">SERVICE TICKET SUMMARY${isContinued ? ' &mdash; CONTINUED' : ''}</div>
          <div style="font-size: 8pt; color: #555; margin-top: 2px;">${isContinued
            ? 'Additional labour line items continued from the previous page.'
            : `Summary of all service tickets attached below${ticketNumbers.length > 0 ? ` &nbsp;·&nbsp; <span style="font-weight:600;">${ticketNumbers.length} ticket${ticketNumbers.length === 1 ? '' : 's'}:</span> ${ticketNumbers.join(', ')}` : ''}`}</div>
        </div>
        <div style="width: 140px; text-align: right;">
          ${summaryNo ? `
          <div style="font-size: 7.5pt; color: #555; text-transform: uppercase; letter-spacing: 1px;">Summary No.</div>
          <div style="font-size: 13pt; font-weight: bold; color: #000;">${escapeHtml(summaryNo)}</div>` : ''}
        </div>
      </div>`;

  const renderLabourTable = (chunk: typeof labourLines, isLastPage: boolean) => `
      <div style="border: 1px solid #000; margin-bottom: 10px;">
        <table style="width: 100%; border-collapse: collapse; table-layout: fixed;">
          <colgroup>
            <col style="width: auto;" />
            <col style="width: 80px;" />
            <col style="width: 80px;" />
            <col style="width: 80px;" />
          </colgroup>
          <thead>
            <tr style="background: #e0e0e0; font-weight: bold; border-bottom: 1px solid #000;">
              <td style="padding: 3px 6px;">Labour Type</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">Hours</td>
              <td style="padding: 3px; text-align: right; border-left: 1px solid #000;">Rate</td>
              <td style="padding: 3px; text-align: right; border-left: 1px solid #000;">Amount</td>
            </tr>
          </thead>
          <tbody>
            ${chunk.map(line => {
              const ticketsLine = line.ticketNumbersList.length > 0
                ? `<div style="font-size: 7.5pt; color: #555; margin-top: 1px;">Tickets: ${line.ticketNumbersList.join(', ')}</div>`
                : '';
              const codingParts: string[] = [];
              if ((line.location || '').trim()) codingParts.push(`Location: ${line.location}`);
              const poAfeCc = [line.poAfe, line.cc].map((p) => (p || '').trim()).filter(Boolean).join(' / ');
              if (poAfeCc) codingParts.push(`PO/AFE/CC: ${poAfeCc}`);
              const codingLine = codingParts.length > 0
                ? `<div style="font-size: 7.5pt; color: #444; margin-top: 1px; font-weight: 600;">${codingParts.join(' &middot; ')}</div>`
                : '';
              const noteLine = labourNotes?.[line.typeKey]
                ? `<div style="font-size: 7.5pt; color: #555; font-style: italic; margin-top: 1px;">${labourNotes[line.typeKey]}</div>`
                : '';
              return `
            <tr style="border-bottom: 1px solid #eee;">
              <td style="padding: 2px 4px; font-size: 8pt; vertical-align: top; box-sizing: border-box;">
                <div>${line.label}</div>
                ${codingLine}
                ${ticketsLine}
                ${noteLine}
              </td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; vertical-align: top; box-sizing: border-box;">${line.hours.toFixed(2)}</td>
              <td style="padding: 2px 4px; text-align: right; border-left: 1px solid #ccc; vertical-align: top; box-sizing: border-box;">$${line.rate.toFixed(2)}</td>
              <td style="padding: 2px 4px; text-align: right; border-left: 1px solid #ccc; vertical-align: top; box-sizing: border-box;">$${line.amount.toFixed(2)}</td>
            </tr>`;
            }).join('')}
            ${!labourSplitOnCoding && isLastPage ? Array.from({ length: Math.max(0, 5 - chunk.length) }).map(() => `
            <tr style="border-bottom: 1px solid #eee;">
              <td style="padding: 2px 4px; height: 20px; vertical-align: top; box-sizing: border-box;">&nbsp;</td>
              <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
              <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
              <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
            </tr>`).join('') : ''}
          </tbody>
          ${isLastPage ? `
          <tfoot>
            <tr style="border-top: 2px solid #000; background: #f5f5f5; font-weight: bold;">
              <td style="padding: 4px 6px; text-align: right;">Total Labour</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${totalLabourHours.toFixed(2)}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;"></td>
              <td style="padding: 4px 6px; text-align: right; border-left: 1px solid #000;">$${totalLabourAmount.toFixed(2)}</td>
            </tr>
          </tfoot>` : ''}
        </table>
      </div>`;

  const renderExpensesAndSummary = () => `
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <div style="flex: 1; border: 1px solid #000; display: flex; flex-direction: column;">
          <table style="width: 100%; border-collapse: collapse; flex: 1;">
            <colgroup>
              <col style="width: auto;" />
              <col style="width: 60px;" />
              <col style="width: 50px;" />
              <col style="width: 70px;" />
            </colgroup>
            <thead>
              <tr style="background: #e0e0e0; font-weight: bold; border-bottom: 1px solid #000;">
                <td style="padding: 3px 6px;">Expenses</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">RATE</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">QTY</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">SUB</td>
              </tr>
            </thead>
            <tbody>
              ${expenses.length > 0 ? expenses.map((expense) => `
              <tr style="border-bottom: 1px solid #eee;">
                <td style="padding: 2px 4px; font-size: 8pt; height: 20px; vertical-align: top; box-sizing: border-box;">${expense.description}${expense.unit ? ` (${expense.unit})` : ''}</td>
                <td style="padding: 2px 4px; text-align: right; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">$${expense.rate.toFixed(2)}</td>
                <td style="padding: 2px 4px; text-align: center; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">${expense.quantity.toFixed(2)}</td>
                <td style="padding: 2px 4px; text-align: right; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box; white-space: nowrap;">$${(expense.quantity * expense.rate).toFixed(2)}</td>
              </tr>`).join('') : ''}
              ${Array.from({ length: Math.max(0, 6 - expenses.length) }).map(() => `
              <tr style="border-bottom: 1px solid #eee;">
                <td style="padding: 2px 4px; height: 20px; vertical-align: top; box-sizing: border-box;">&nbsp;</td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
              </tr>`).join('')}
            </tbody>
            <tfoot>
              <tr style="border-top: 2px solid #000; font-weight: bold; background: #f0f0f0;">
                <td style="padding: 4px 6px; text-align: right; vertical-align: bottom;">Total Expenses</td>
                <td style="padding: 4px 4px; border-left: 1px solid #000; vertical-align: bottom;"></td>
                <td style="padding: 4px 4px; border-left: 1px solid #000; vertical-align: bottom;"></td>
                <td style="padding: 4px 6px; border-left: 1px solid #000; text-align: right; vertical-align: bottom; font-size: 10pt; white-space: nowrap;">$${expensesTotal.toFixed(2)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div style="width: 200px; border: 1px solid #000; display: flex; flex-direction: column;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Service Ticket Summary</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt; flex: 1;">
            <tr style="border-bottom: 1px solid #ccc; height: 33%;">
              <td style="padding: 6px; vertical-align: middle;">Total Labour</td>
              <td style="padding: 6px; text-align: right; font-weight: bold; vertical-align: middle; white-space: nowrap;">$${totalLabourAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc; height: 33%;">
              <td style="padding: 6px; vertical-align: middle;">Total Expenses</td>
              <td style="padding: 6px; text-align: right; font-weight: bold; vertical-align: middle; white-space: nowrap;">$${expensesTotal.toFixed(2)}</td>
            </tr>
            <tr style="background: #f0f0f0; height: 34%;">
              <td style="padding: 6px; font-weight: bold; font-size: 10pt; vertical-align: middle;">TOTAL</td>
              <td style="padding: 6px; text-align: right; font-weight: bold; font-size: 12pt; vertical-align: middle; white-space: nowrap;">$${grandTotal.toFixed(2)}</td>
            </tr>
          </table>
        </div>
      </div>`;

  const renderSignOff = () => `
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Customer Approval / Coding</div>
          <div style="padding: 20px 6px; font-size: 8pt;"></div>
        </div>
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Customer Signature</div>
          <div style="padding: 20px 6px; font-size: 8pt;"></div>
        </div>
      </div>`;

  const renderFooter = () => `
      <div style="text-align: center; font-size: 7pt; color: #666; margin-top: 15px; border-top: 1px solid #ccc; padding-top: 6px;">
        IONEX Systems | Calgary, Alberta | Email: accounting@ionexsystems.com
      </div>`;

  const renderCustomerInfo = () => `
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Service Info</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt;">
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 60px;">Job ID</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; border-right: 1px solid #ccc;">${ticket.projectNumber || ''}</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 60px;">Job Type</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">AUTO</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Tech</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${employeeName}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Email</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${employeeEmail}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Date</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticketDate}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Address</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">2-3650 19th Street NE</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">City</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Calgary, AB</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px;">Postal</td>
              <td colspan="3" style="padding: 2px 4px;">T2E 6V2</td>
            </tr>
          </table>
        </div>
        <div style="flex: 1.2; border: 1px solid #000;">
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt; table-layout: fixed;">
            <colgroup>
              <col style="width: 100px;" />
              <col />
              <col style="width: 50px;" />
              <col />
            </colgroup>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 100px;">Customer Name</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc; font-weight: bold;">${ticket.customerInfo.name}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Billing Address</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.address || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">City/Province</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.city || ''}${ticket.customerInfo.state ? ', ' + ticket.customerInfo.state : ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Postal Code</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.zip_code || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Contact Name</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.contact_name || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Contact Email</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; border-right: 1px solid #ccc;">${ticket.customerInfo.email || ''}</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Phone</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.phone || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Service Location</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc; font-style: italic; color: #555;">See labour summary</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; width: 100px;">PO/AFE/CC (Cost Center)</td>
              <td style="padding: 2px 4px; border-right: 1px solid #ccc; font-style: italic; color: #555;">See labour summary</td>
              <td style="padding: 2px 4px; width: 40px;">Coding</td>
              <td style="padding: 2px 4px; font-style: italic; color: #555;">See labour summary</td>
            </tr>
            <tr style="border-top: 1px solid #ccc;">
              <td style="padding: 2px 4px; width: 100px;">Approver</td>
              <td style="padding: 2px 4px; border-right: 1px solid #ccc;">${approver}</td>
              <td style="padding: 2px 4px; width: 40px;">Other</td>
              <td style="padding: 2px 4px;">${otherVal}</td>
            </tr>
          </table>
        </div>
      </div>`;

  const pageStyle = 'width: 8.5in; font-family: Arial, sans-serif; font-size: 9pt; color: #000; background: #fff; padding: 0.3in; box-sizing: border-box;';

  const pagesHtml = chunks.map((chunk, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === chunks.length - 1;
    const pageBreakStyle = isFirst ? '' : 'page-break-before: always;';
    return `
    <div style="${pageStyle} ${pageBreakStyle}">
      ${renderHeader(!isFirst)}
      ${isFirst ? renderCustomerInfo() : ''}
      ${renderLabourTable(chunk, isLast)}
      ${isLast ? renderExpensesAndSummary() : ''}
      ${renderSignOff()}
      ${renderFooter()}
    </div>`;
  }).join('');

  return `
    <div id="service-ticket-summary">${pagesHtml}</div>
  `;
}

export async function generateAndStorePdf(
  ticket: ServiceTicket,
  expenses: Array<{
    expense_type: string;
    description: string;
    quantity: number;
    rate: number;
    unit?: string;
  }> = [],
  options: {
    uploadToStorage?: boolean;
    downloadLocally?: boolean;
  } = { uploadToStorage: false, downloadLocally: true }
): Promise<PdfExportResult> {
  const { rtHours, ttHours, ftHours, shopOtHours, fieldOtHours, descriptionLines: rawLines } =
    computeServiceTicketPdfHoursAndLines(ticket);

  // Use employee-specific rates from ticket
  const rtRate = ticket.rates.rt;
  const ttRate = ticket.rates.tt;
  const ftRate = ticket.rates.ft;
  const shopOtRate = ticket.rates.shop_ot;
  const fieldOtRate = ticket.rates.field_ot;

  const shopOtAmount = shopOtHours * shopOtRate;
  const fieldOtAmount = fieldOtHours * fieldOtRate;

  const rtAmount = rtHours * rtRate;
  const ttAmount = ttHours * ttRate;
  const ftAmount = ftHours * ftRate;
  const otAmount = shopOtAmount + fieldOtAmount;
  const expensesTotal = expenses.reduce((sum, e) => sum + (e.quantity * e.rate), 0);
  const grandTotal = rtAmount + ttAmount + ftAmount + otAmount + expensesTotal;

  const descriptionLines = [...rawLines];

  // Pad to 10 rows minimum
  while (descriptionLines.length < 10) {
    descriptionLines.push({ text: '', st: 0, tt: 0, ft: 0, so: 0, fo: 0 });
  }

  // Get employee name and email from first entry
  const employeeName = ticket.entries[0]?.user?.first_name && ticket.entries[0]?.user?.last_name
    ? `${ticket.entries[0].user.first_name} ${ticket.entries[0].user.last_name}`
    : ticket.userName || 'Unknown';
  const employeeEmail = ticket.entries[0]?.user?.email || '';

  const rawTicketDate = ticket.date || ticket.entries[0]?.date;
  const ticketDate = rawTicketDate
    ? formatTicketDateMmDdYyyy(rawTicketDate)
    : formatTicketDateMmDdYyyy(
        `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`
      );
  const filename = `ServiceTicket_${ticket.ticketNumber || ticket.id.substring(0, 8)}.pdf`;

  // Build the same HTML as downloadPdfFromHtml (abbreviated for space)
  const headerOverrides = (ticket as ServiceTicket & { headerOverrides?: { approver_po_afe?: string } }).headerOverrides;
  const html = buildPdfHtml(ticket, expenses, descriptionLines, employeeName, employeeEmail, ticketDate, rtHours, ttHours, ftHours, shopOtHours, fieldOtHours, rtRate, ttRate, ftRate, shopOtRate, fieldOtRate, rtAmount, ttAmount, ftAmount, shopOtAmount, fieldOtAmount, expensesTotal, grandTotal, headerOverrides);

  // Create a temporary container - must be in viewport for html2canvas to capture correctly
  // (off-screen elements at -9999px cause missing/incomplete content in merged PDFs)
  const container = document.createElement('div');
  container.innerHTML = html;
  container.style.cssText = 'position:fixed;left:0;top:0;width:8.5in;z-index:-1;pointer-events:none;opacity:0.01';
  document.body.appendChild(container);

  const element = container.querySelector('#service-ticket');

  try {
    await waitForPdfElementReady(element as HTMLElement);
    const opt = {
      margin: 0,
      filename: filename,
      image: { type: 'jpeg', quality: 0.85 },
      html2canvas: { 
        scale: 2,
        useCORS: true,
        logging: false,
      },
      jsPDF: { 
        unit: 'in', 
        format: 'letter', 
        orientation: 'portrait' as const
      }
    };

    // Generate PDF as blob; strip any trailing blank page that html2pdf.js
    // sometimes adds when content marginally overflows the page boundary.
    const rawBlob = await html2pdf().set(opt).from(element).outputPdf('blob') as Blob;
    const pdfBlob = await stripExtraBlankPages(rawBlob);
    
    let storageUrl: string | undefined;
    
    // Upload to Supabase Storage if requested
    if (options.uploadToStorage) {
      const storagePath = `service-tickets/${new Date().getFullYear()}/${ticket.ticketNumber || ticket.id}/${filename}`;
      
      const { error } = await supabase.storage
        .from('service-ticket-pdfs')
        .upload(storagePath, pdfBlob, {
          contentType: 'application/pdf',
          upsert: true,
        });
      
      if (error) {
        console.error('Error uploading PDF to storage:', error);
      } else {
        // Get public URL
        const { data: urlData } = supabase.storage
          .from('service-ticket-pdfs')
          .getPublicUrl(storagePath);
        storageUrl = urlData?.publicUrl;
      }
    }
    
    // Download locally if requested
    if (options.downloadLocally) {
      const url = URL.createObjectURL(pdfBlob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
    }
    
    return {
      blob: pdfBlob,
      filename,
      storageUrl,
    };
  } finally {
    document.body.removeChild(container);
  }
}

/**
 * Strip trailing blank pages from a PDF blob.
 * html2pdf.js produces an extra empty page when content slightly overflows the
 * page boundary. Service ticket PDFs are always exactly 1 page, so any page
 * beyond the first is blank and should be removed before merging.
 */
async function stripExtraBlankPages(blob: Blob): Promise<Blob> {
  const bytes = await blob.arrayBuffer();
  const pdf = await PDFDocument.load(bytes);
  while (pdf.getPageCount() > 1) {
    pdf.removePage(pdf.getPageCount() - 1);
  }
  const trimmedBytes = await pdf.save();
  return new Blob([trimmedBytes as BlobPart], { type: 'application/pdf' });
}

/**
 * Merge multiple PDF blobs into a single PDF.
 * Uses pdf-lib to copy pages from each source into a new document.
 */
export async function mergePdfBlobs(blobs: Blob[]): Promise<Blob> {
  const mergedPdf = await PDFDocument.create();
  for (const blob of blobs) {
    const bytes = await blob.arrayBuffer();
    const pdf = await PDFDocument.load(bytes);
    const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
    copiedPages.forEach((p) => mergedPdf.addPage(p));
  }
  const mergedBytes = await mergedPdf.save();
  return new Blob([mergedBytes as BlobPart], { type: 'application/pdf' });
}

/**
 * Helper function to build the PDF HTML content
 */
function buildPdfHtml(
  ticket: ServiceTicket,
  expenses: Array<{ expense_type: string; description: string; quantity: number; rate: number; unit?: string }>,
  descriptionLines: { text: string; st: number; tt: number; ft: number; so: number; fo: number }[],
  employeeName: string,
  employeeEmail: string,
  ticketDate: string,
  rtHours: number,
  ttHours: number,
  ftHours: number,
  shopOtHours: number,
  fieldOtHours: number,
  rtRate: number,
  ttRate: number,
  ftRate: number,
  shopOtRate: number,
  fieldOtRate: number,
  rtAmount: number,
  ttAmount: number,
  ftAmount: number,
  shopOtAmount: number,
  fieldOtAmount: number,
  expensesTotal: number,
  grandTotal: number,
  headerOverrides?: { approver_po_afe?: string; approver?: string; po_afe?: string; cc?: string; other?: string } | null
): string {
  // Use per-ticket header overrides when present; fall back to ticket's merged data (from applyHeaderOverridesToTicket)
  // This fixes the bug where only the first ticket had PO/AFE/CC (Cost Center), Approver, Coding, Other filled in merged exports
  const ov = headerOverrides;
  const { approver, poAfe, cc } = getApproverPoAfeCcFromTicket(ticket, ov ?? undefined);
  const otherVal = (ov?.other != null && String(ov.other).trim() !== '')
    ? String(ov.other).trim()
    : (ticket.projectOther ?? ticket.customerInfo.location_code ?? '');
  return `
    <div id="service-ticket" style="
      width: 8.5in;
      font-family: Arial, sans-serif;
      font-size: 9pt;
      color: #000;
      background: #fff;
      padding: 0.3in;
      box-sizing: border-box;
    ">
      <!-- Header -->
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <div style="width: 180px;">
          <img 
            src="/ionex-logo.png" 
            alt="IONEX Systems" 
            style="max-width: 180px; max-height: 60px; height: auto;" 
            onerror="this.onerror=null; this.src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22180%22 height=%2250%22><text x=%220%22 y=%2235%22 font-family=%22Arial%22 font-size=%2224%22 font-weight=%22bold%22 fill=%22%23cc0000%22>IONEX</text></svg>';"
          />
        </div>
        <div style="flex: 1; text-align: center;">
          <div style="font-size: 16pt; font-weight: bold; letter-spacing: 2px;">SERVICE TICKET</div>
        </div>
        <div style="width: 140px; text-align: right;">
          <div style="font-size: 8pt; color: #666;">Ticket:</div>
          <div style="font-size: 11pt; font-weight: bold; border: 1px solid #000; padding: 4px 8px; display: inline-block; background: #f5f5f5;">
            ${ticket.ticketNumber || ticket.id.substring(0, 8).toUpperCase()}
          </div>
        </div>
      </div>

      <!-- Customer Info and Service Info Row -->
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <!-- Service Info (Left) -->
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Service Info</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt;">
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 60px;">Job ID</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; border-right: 1px solid #ccc;">${ticket.projectNumber || ''}</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 60px;">Job Type</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">AUTO</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Tech</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${employeeName}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Email</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${employeeEmail}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Date</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticketDate}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Address</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">2-3650 19th Street NE</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">City</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Calgary, AB</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px;">Postal</td>
              <td colspan="3" style="padding: 2px 4px;">T2E 6V2</td>
            </tr>
          </table>
        </div>

        <!-- Customer Info (Right) -->
        <div style="flex: 1.2; border: 1px solid #000;">
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt; table-layout: fixed;">
            <colgroup>
              <col style="width: 100px;" />
              <col />
              <col style="width: 50px;" />
              <col />
            </colgroup>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; width: 100px;">Customer Name</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc; font-weight: bold;">${ticket.customerInfo.name}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Billing Address</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.address || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">City/Province</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.city || ''}${ticket.customerInfo.state ? ', ' + ticket.customerInfo.state : ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Postal Code</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.zip_code || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Contact Name</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.contact_name || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Contact Email</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc; border-right: 1px solid #ccc;">${ticket.customerInfo.email || ''}</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Phone</td>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.phone || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; border-bottom: 1px solid #ccc;">Service Location</td>
              <td colspan="3" style="padding: 2px 4px; border-bottom: 1px solid #ccc;">${ticket.customerInfo.service_location || ''}</td>
            </tr>
            <tr>
              <td style="padding: 2px 4px; width: 100px;">PO/AFE/CC (Cost Center)</td>
              <td style="padding: 2px 4px; border-right: 1px solid #ccc;">${poAfe}</td>
              <td style="padding: 2px 4px; width: 40px;">Coding</td>
              <td style="padding: 2px 4px;">${cc}</td>
            </tr>
            <tr style="border-top: 1px solid #ccc;">
              <td style="padding: 2px 4px; width: 100px;">Approver</td>
              <td style="padding: 2px 4px; border-right: 1px solid #ccc;">${approver}</td>
              <td style="padding: 2px 4px; width: 40px;">Other</td>
              <td style="padding: 2px 4px;">${otherVal}</td>
            </tr>
          </table>
        </div>
      </div>

      <!-- Service Description (table for aligned ST, FT, TT, SO, FO columns) -->
      <div style="border: 1px solid #000; margin-bottom: 10px;">
        <table style="width: 100%; border-collapse: collapse; table-layout: fixed;">
          <colgroup>
            <col style="width: auto;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
            <col style="width: 40px;" />
          </colgroup>
          <thead>
            <tr style="background: #e0e0e0; font-weight: bold; border-bottom: 1px solid #000;">
              <td style="padding: 3px 6px;">Service Description</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">ST</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">FT</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">TT</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">SO</td>
              <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">FO</td>
            </tr>
          </thead>
          <tbody>
            ${descriptionLines.map(line => `
            <tr style="border-bottom: 1px solid #eee;">
              <td style="padding: 2px 4px; font-size: 8pt; height: 20px; vertical-align: top; box-sizing: border-box;">${line.text || '&nbsp;'}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.st || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.ft || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.tt || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.so || ''}</td>
              <td style="padding: 2px; text-align: center; border-left: 1px solid #ccc; height: 20px; vertical-align: middle; box-sizing: border-box;">${line.fo || ''}</td>
            </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr style="border-top: 2px solid #000; background: #f5f5f5; font-weight: bold;">
              <td style="padding: 4px 6px; text-align: right;">Total Time</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${rtHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${ftHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${ttHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${shopOtHours || ''}</td>
              <td style="padding: 4px; text-align: center; border-left: 1px solid #000;">${fieldOtHours || ''}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <!-- Rates Row -->
      <div style="display: flex; gap: 20px; margin-bottom: 10px; font-size: 8pt;">
        <div><strong>Shop Time (ST) Rate:</strong> $${rtRate.toFixed(2)}</div>
        <div><strong>Field Time (FT) Rate:</strong> $${ftRate.toFixed(2)}</div>
        <div><strong>Travel Time (TT) Rate:</strong> $${ttRate.toFixed(2)}</div>
        <div><strong>Shop OT (SO) Rate:</strong> $${shopOtRate.toFixed(2)}</div>
        <div><strong>Field OT (FO) Rate:</strong> $${fieldOtRate.toFixed(2)}</div>
      </div>

      <!-- Travel/Expenses and Summary Row -->
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <!-- Travel/Expenses (single table, no spacer, so no gap below Total Expenses) -->
        <div style="flex: 1; border: 1px solid #000; display: flex; flex-direction: column;">
          <table style="width: 100%; border-collapse: collapse; table-layout: fixed; flex: 1;">
            <colgroup>
              <col style="width: auto;" />
              <col style="width: 60px;" />
              <col style="width: 40px;" />
              <col style="width: 60px;" />
            </colgroup>
            <thead>
              <tr style="background: #e0e0e0; font-weight: bold; border-bottom: 1px solid #000;">
                <td style="padding: 3px 6px;">Expenses</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">RATE</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">QTY</td>
                <td style="padding: 3px; text-align: center; border-left: 1px solid #000;">SUB</td>
              </tr>
            </thead>
            <tbody>
              ${expenses.length > 0 ? expenses.map((expense) => `
              <tr style="border-bottom: 1px solid #eee;">
                <td style="padding: 2px 4px; font-size: 8pt; height: 20px; vertical-align: top; box-sizing: border-box;">${expense.description}${expense.unit ? ` (${expense.unit})` : ''}</td>
                <td style="padding: 2px 4px; text-align: right; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">$${expense.rate.toFixed(2)}</td>
                <td style="padding: 2px 4px; text-align: center; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">${expense.quantity.toFixed(2)}</td>
                <td style="padding: 2px 4px; text-align: right; font-size: 8pt; height: 20px; border-left: 1px solid #ccc; vertical-align: middle; box-sizing: border-box;">$${(expense.quantity * expense.rate).toFixed(2)}</td>
              </tr>
              `).join('') : ''}
              ${Array.from({ length: Math.max(0, 6 - expenses.length) }).map(() => `
              <tr style="border-bottom: 1px solid #eee;">
                <td style="padding: 2px 4px; height: 20px; vertical-align: top; box-sizing: border-box;">&nbsp;</td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
                <td style="padding: 2px; height: 20px; border-left: 1px solid #ccc; box-sizing: border-box;"></td>
              </tr>
              `).join('')}
            </tbody>
            <tfoot>
              <tr style="border-top: 2px solid #000; font-weight: bold; background: #f0f0f0;">
                <td style="padding: 4px 6px; text-align: right; vertical-align: bottom;">Total Expenses</td>
                <td style="padding: 4px 4px; border-left: 1px solid #000; vertical-align: bottom;"></td>
                <td style="padding: 4px 4px; border-left: 1px solid #000; vertical-align: bottom;"></td>
                <td style="padding: 4px 6px; border-left: 1px solid #000; text-align: right; vertical-align: bottom; font-size: 10pt;">$${expensesTotal.toFixed(2)}</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <!-- Service Ticket Summary -->
        <div style="width: 200px; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Service Ticket Summary</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 8pt;">
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total ST</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${rtAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total FT</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${ftAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total TT</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${ttAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total SO</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${shopOtAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total FO</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${fieldOtAmount.toFixed(2)}</td>
            </tr>
            <tr style="border-bottom: 1px solid #ccc;">
              <td style="padding: 3px 6px;">Total Expenses</td>
              <td style="padding: 3px 6px; text-align: right; font-weight: bold;">$${expensesTotal.toFixed(2)}</td>
            </tr>
            <tr style="background: #f0f0f0;">
              <td style="padding: 4px 6px; font-weight: bold;">TOTAL</td>
              <td style="padding: 4px 6px; text-align: right; font-weight: bold; font-size: 10pt;">$${grandTotal.toFixed(2)}</td>
            </tr>
          </table>
        </div>
      </div>

      <!-- Customer Approval / Coding Row -->
      <div style="display: flex; gap: 10px; margin-bottom: 10px;">
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Customer Approval / Coding</div>
          <div style="padding: 20px 6px; font-size: 8pt;">
          </div>
        </div>
        <div style="flex: 1; border: 1px solid #000;">
          <div style="background: #e0e0e0; padding: 3px 6px; font-weight: bold; border-bottom: 1px solid #000;">Customer Signature</div>
          <div style="padding: 20px 6px; font-size: 8pt;">
            <div style="border-bottom: 1px solid #000; margin-bottom: 4px; height: 20px;"></div>
            <div>Signature</div>
          </div>
        </div>
      </div>

      <!-- Footer -->
      <div style="text-align: center; font-size: 7pt; color: #666; margin-top: 10px; border-top: 1px solid #ccc; padding-top: 6px;">
        IONEX Systems | Calgary, Alberta | Email: accounting@ionexsystems.com
      </div>
    </div>
  `;
}

import { ApiError } from '../lib/errors.js';
import { requestBinary, requestJson } from '../lib/http.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { googleRuntimeSync } from './google-workspace-config.js';
import type { OAuthConnector, ConnectorOperation } from './oauth-connectors.js';

/**
 * Google Sheets + Google Drive connector.
 *
 * Every operation below calls the official Google API endpoint with the
 * tenant's own OAuth access token. Nothing is simulated: success is only
 * reported from a successful Google API response.
 */

export interface GoogleOperation extends ConnectorOperation {
  outputSchema: Record<string, any>;
  risk: 'read' | 'write' | 'destructive' | 'sharing';
  requiresApproval: boolean;
  execute(credentials: Record<string, any>, args: Record<string, any>): Promise<unknown>;
}

interface GoogleConnector extends OAuthConnector {
  operations: GoogleOperation[];
}

const SHEETS_SCOPE = 'spreadsheets';
const DRIVE_SCOPE = '/auth/drive';

function runtime() {
  return googleRuntimeSync();
}

function assertApi(kind: 'sheets' | 'drive') {
  const rt = runtime();
  if (kind === 'sheets' && !rt.sheetsApiEnabled) {
    throw ApiError.badRequest('The Google Sheets API is disabled in the platform Google Workspace configuration.');
  }
  if (kind === 'drive' && !rt.driveApiEnabled) {
    throw ApiError.badRequest('The Google Drive API is disabled in the platform Google Workspace configuration.');
  }
  return rt;
}

function tokens(credentials: Record<string, any>): string {
  const value = credentials.access_token;
  if (!value) throw ApiError.badRequest('This Google connection has no access token. Reconnect the Google account.');
  return String(value);
}

function googleError(response: { status: number; text: string; data: any }, label: string) {
  const message =
    response.data?.error?.message ??
    response.data?.error_description ??
    response.data?.error ??
    response.text?.slice(0, 300) ??
    `HTTP ${response.status}`;
  if (response.status === 401) {
    return new ApiError(409, `Google rejected the access token (401). Reconnect the Google account. ${message}`, 'integration_expired', undefined, 'integration_expired');
  }
  if (response.status === 403) {
    return ApiError.forbidden(`${label} permission denied (403): ${message}`, 'google_permission_denied');
  }
  if (response.status === 404) {
    return ApiError.notFound(`${label} not found (404): ${message}`);
  }
  return ApiError.upstream(`${label} returned HTTP ${response.status}: ${message}`);
}

async function googleJson(
  label: string,
  url: string,
  options: { method?: string; access: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = { access: '' },
): Promise<any> {
  const response = await requestJson(url, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${options.access}`,
      accept: 'application/json',
      ...(options.headers ?? {}),
    },
    body: options.body,
    timeoutMs: options.timeoutMs ?? 30_000,
  });
  if (!response.ok) throw googleError(response, label);
  return response.data ?? {};
}

function driveBase(): string {
  return `${runtime().apiBaseUrl.replace(/\/+$/, '')}/drive/v3`;
}

function sheetsBase(): string {
  return `${runtime().sheetsBaseUrl.replace(/\/+$/, '')}/v4`;
}

function esc(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function driveFileView(file: any) {
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size ? Number(file.size) : null,
    modifiedTime: file.modifiedTime ?? null,
    createdTime: file.createdTime ?? null,
    webViewLink: file.webViewLink ?? null,
    parents: file.parents ?? [],
    iconLink: file.iconLink ?? null,
    trashed: file.trashed ?? false,
    isFolder: file.mimeType === 'application/vnd.google-apps.folder',
    isGoogleSheet: file.mimeType === 'application/vnd.google-apps.spreadsheet',
  };
}

function normValues(values: unknown): any[][] {
  if (!Array.isArray(values)) return [[values === undefined || values === null ? '' : values]];
  if (values.length && Array.isArray(values[0])) {
    return (values as any[][]).map((row) => (Array.isArray(row) ? row.map((cell) => (cell === null || cell === undefined ? '' : cell)) : [row]));
  }
  return [values.map((cell) => (cell === null || cell === undefined ? '' : cell))];
}

function colToIndex(letters: string): number {
  let index = 0;
  for (const char of letters.toUpperCase()) {
    index = index * 26 + (char.charCodeAt(0) - 64);
  }
  return index - 1;
}

function indexToCol(index: number): string {
  let n = index + 1;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

interface ParsedA1 {
  sheetTitle: string | null;
  startRowIndex?: number;
  endRowIndex?: number;
  startColumnIndex?: number;
  endColumnIndex?: number;
}

/** Parses A1 notation (Sheet1!A1:D5, A1:B, A:D, 1:5) into a GridRange. */
export function parseA1(range: string): ParsedA1 {
  const value = String(range ?? '').trim();
  if (!value) throw ApiError.badRequest('A range in A1 notation is required, for example Sheet1!A1:D10');
  let sheetTitle: string | null = null;
  let cells = value;
  const bang = value.lastIndexOf('!');
  if (bang >= 0) {
    sheetTitle = value.slice(0, bang).trim();
    if (sheetTitle.startsWith("'") && sheetTitle.endsWith("'")) sheetTitle = sheetTitle.slice(1, -1).replace(/''/g, "'");
    cells = value.slice(bang + 1).trim();
  }
  const result: ParsedA1 = { sheetTitle };
  const match = /^(\$?[A-Za-z]{0,3})(\$?\d{0,7})(?::(\$?[A-Za-z]{0,3})(\$?\d{0,7}))?$/.exec(cells);
  if (!match) throw ApiError.badRequest(`Invalid A1 range: ${range}`);
  const [, colStart, rowStart, colEnd, rowEnd] = match;
  const clean = (v: string | undefined) => (v ?? '').replace(/\$/g, '');
  if (!clean(colStart) && !clean(rowStart) && !clean(colEnd) && !clean(rowEnd)) {
    throw ApiError.badRequest(`Invalid A1 range: ${range}`);
  }
  if (clean(colStart)) result.startColumnIndex = colToIndex(clean(colStart));
  if (clean(colEnd)) result.endColumnIndex = colToIndex(clean(colEnd)) + 1;
  else if (clean(colStart) && match[3] === undefined && match[4] === undefined && clean(rowStart)) {
    // Single cell, e.g. A1: one cell only.
    result.endColumnIndex = (result.startColumnIndex ?? 0) + 1;
  }
  if (clean(rowStart)) result.startRowIndex = Number(clean(rowStart)) - 1;
  if (clean(rowEnd)) result.endRowIndex = Number(clean(rowEnd));
  else if (clean(rowStart)) result.endRowIndex = (result.startRowIndex ?? 0) + 1;
  if (clean(colStart) && !clean(colEnd) && clean(rowStart) && !clean(rowEnd) && match[3] === undefined) {
    result.endColumnIndex = (result.startColumnIndex ?? 0) + 1;
    result.endRowIndex = (result.startRowIndex ?? 0) + 1;
  }
  return result;
}

async function spreadsheetMetadata(spreadsheetId: string, access: string): Promise<any> {
  const id = encodeURIComponent(spreadsheetId);
  return googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${id}?includeGridData=false`, { access });
}

async function resolveSheet(spreadsheetId: string, access: string, ref: string | number): Promise<any> {
  const metadata = await spreadsheetMetadata(spreadsheetId, access);
  const sheets: any[] = metadata.sheets ?? [];
  const byId = typeof ref === 'number' || /^\d+$/.test(String(ref)) ? sheets.find((sheet) => Number(sheet.properties?.sheetId) === Number(ref)) : null;
  const byTitle = sheets.find((sheet) => sheet.properties?.title === String(ref));
  const ci = byTitle ?? sheets.find((sheet) => String(sheet.properties?.title).toLowerCase() === String(ref).toLowerCase());
  const found = byId ?? ci;
  if (!found) {
    const names = sheets.map((sheet) => sheet.properties?.title).join(', ');
    throw ApiError.badRequest(`Worksheet "${ref}" was not found. Available worksheets: ${names || 'none'}`);
  }
  return { metadata, sheet: found, sheetId: Number(found.properties.sheetId), title: String(found.properties.title) };
}

function gridRangeFromParsed(parsed: ParsedA1, sheet: any, sheetId: number) {
  const grid = sheet.properties?.gridProperties ?? {};
  const startRowIndex = parsed.startRowIndex ?? 0;
  const startColumnIndex = parsed.startColumnIndex ?? 0;
  const endRowIndex = parsed.endRowIndex ?? Number(grid.rowCount ?? 1000);
  const endColumnIndex = parsed.endColumnIndex ?? Number(grid.columnCount ?? 26);
  return { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex };
}

function color(value: unknown): { red: number; green: number; blue: number } | undefined {
  if (!value) return undefined;
  if (typeof value === 'object') {
    const v: any = value;
    return { red: Number(v.red ?? 0), green: Number(v.green ?? 0), blue: Number(v.blue ?? 0) };
  }
  const hex = String(value).replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return {
      red: parseInt(hex.slice(0, 2), 16) / 255,
      green: parseInt(hex.slice(2, 4), 16) / 255,
      blue: parseInt(hex.slice(4, 6), 16) / 255,
    };
  }
  const named: Record<string, string> = {
    red: 'FF0000', green: '00AA00', blue: '0000FF', yellow: 'FFFF00', orange: 'FFA500',
    white: 'FFFFFF', black: '000000', gray: '808080', grey: '808080', purple: '800080',
  };
  if (named[String(value).toLowerCase()]) return color(named[String(value).toLowerCase()]);
  throw ApiError.badRequest(`Invalid colour "${value}". Use #RRGGBB or {red, green, blue} values from 0 to 1.`);
}

function borderStyle(spec: any, colorValue?: unknown) {
  if (!spec) return undefined;
  const style = typeof spec === 'object' ? spec : { style: spec === true ? 'SOLID' : String(spec) };
  return {
    style: String(style.style ?? 'SOLID').toUpperCase(),
    ...(colorValue ? { colorStyle: { rgbColor: color(colorValue) } } : color(style.color) ? { colorStyle: { rgbColor: color(style.color) } } : {}),
  };
}

const fileFields = 'files(id,name,mimeType,size,modifiedTime,createdTime,webViewLink,iconLink,parents,trashed)';

const operations: GoogleOperation[] = [
  /* ------------------------------- Spreadsheets ------------------------------ */
  {
    key: 'sheets_create',
    name: 'Google Sheets — Create spreadsheet',
    description: 'Create a new Google spreadsheet, optionally with named worksheets and a header row.',
    risk: 'write',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Spreadsheet title, e.g. December Sales' },
        headers: { type: 'array', items: { type: 'string' }, description: 'Optional column headers written to row 1 of the first worksheet' },
        worksheets: { type: 'array', items: { type: 'string' }, description: 'Optional worksheet names to create' },
      },
      required: ['title'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        title: { type: 'string' },
        spreadsheetUrl: { type: 'string' },
        sheets: { type: 'array', items: { type: 'object' } },
        headersWritten: { type: 'boolean' },
      },
    },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const sheets = Array.isArray(args.worksheets)
        ? args.worksheets.map((name: unknown) => ({ properties: { title: String(name) } }))
        : undefined;
      const created = await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets`, {
        method: 'POST',
        access,
        body: {
          properties: { title: String(args.title) },
          ...(sheets?.length ? { sheets } : {}),
        },
      });
      const spreadsheetId = String(created.spreadsheetId);
      const firstSheet = created.sheets?.[0]?.properties?.title ?? 'Sheet1';
      let headersWritten = false;
      if (Array.isArray(args.headers) && args.headers.length) {
        const range = encodeURIComponent(`${String(firstSheet).replace(/'/g, "''")}!A1`);
        await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          access,
          body: { values: [args.headers.map((h: unknown) => String(h))] },
        });
        headersWritten = true;
      }
      return {
        spreadsheetId,
        title: created.properties?.title ?? String(args.title),
        spreadsheetUrl: created.spreadsheetUrl ?? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
        sheets: (created.sheets ?? []).map((sheet: any) => ({
          sheetId: sheet.properties?.sheetId,
          title: sheet.properties?.title,
          index: sheet.properties?.index,
          rowCount: sheet.properties?.gridProperties?.rowCount,
          columnCount: sheet.properties?.gridProperties?.columnCount,
        })),
        headersWritten,
      };
    },
  },
  {
    key: 'sheets_list',
    name: 'Google Sheets — List spreadsheets',
    description: 'List Google spreadsheets the connected Google account can open.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum spreadsheets to return (default 20)' } },
    },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' }, spreadsheets: { type: 'array', items: { type: 'object' } } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 100);
      const q = encodeURIComponent("mimeType='application/vnd.google-apps.spreadsheet' and trashed=false");
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files?q=${q}&pageSize=${limit}&orderBy=modifiedTime%20desc&fields=${encodeURIComponent(fileFields)}`,
        { access },
      );
      const spreadsheets = (data.files ?? []).map(driveFileView);
      return { count: spreadsheets.length, spreadsheets };
    },
  },
  {
    key: 'sheets_search',
    name: 'Google Sheets — Search spreadsheets',
    description: 'Search Google spreadsheets by name or content.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to find in spreadsheet names or content' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' }, spreadsheets: { type: 'array', items: { type: 'object' } } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 50);
      const query = `mimeType='application/vnd.google-apps.spreadsheet' and trashed=false and (name contains '${esc(String(args.query))}' or fullText contains '${esc(String(args.query))}')`;
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files?q=${encodeURIComponent(query)}&pageSize=${limit}&fields=${encodeURIComponent(fileFields)}`,
        { access },
      );
      const spreadsheets = (data.files ?? []).map(driveFileView);
      return { count: spreadsheets.length, spreadsheets };
    },
  },
  {
    key: 'sheets_get',
    name: 'Google Sheets — Get spreadsheet',
    description: 'Retrieve spreadsheet metadata (title, URL, worksheets, grid size).',
    risk: 'read',
    requiresApproval: false,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' } }, required: ['spreadsheetId'] },
    outputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, title: { type: 'string' }, sheets: { type: 'array', items: { type: 'object' } } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const metadata = await spreadsheetMetadata(String(args.spreadsheetId), access);
      return {
        spreadsheetId: metadata.spreadsheetId,
        title: metadata.properties?.title ?? null,
        spreadsheetUrl: metadata.spreadsheetUrl ?? null,
        locale: metadata.properties?.locale ?? null,
        timeZone: metadata.properties?.timeZone ?? null,
        sheets: (metadata.sheets ?? []).map((sheet: any) => ({
          sheetId: sheet.properties?.sheetId,
          title: sheet.properties?.title,
          index: sheet.properties?.index,
          sheetType: sheet.properties?.sheetType,
          rowCount: sheet.properties?.gridProperties?.rowCount,
          columnCount: sheet.properties?.gridProperties?.columnCount,
          frozenRowCount: sheet.properties?.gridProperties?.frozenRowCount ?? 0,
          frozenColumnCount: sheet.properties?.gridProperties?.frozenColumnCount ?? 0,
        })),
      };
    },
  },
  {
    key: 'sheets_rename',
    name: 'Google Sheets — Rename spreadsheet',
    description: 'Rename a Google spreadsheet (uses the Drive API).',
    risk: 'write',
    requiresApproval: true,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, name: { type: 'string' } }, required: ['spreadsheetId', 'name'] },
    outputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, name: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const data = await googleJson('Google Drive', `${driveBase()}/files/${encodeURIComponent(String(args.spreadsheetId))}?fields=id,name,webViewLink`, {
        method: 'PATCH',
        access,
        body: { name: String(args.name) },
      });
      return { spreadsheetId: data.id, name: data.name, webViewLink: data.webViewLink ?? null };
    },
  },
  {
    key: 'sheets_copy',
    name: 'Google Sheets — Copy spreadsheet',
    description: 'Copy a Google spreadsheet to a new file in the connected Google Drive.',
    risk: 'write',
    requiresApproval: false,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, name: { type: 'string' } }, required: ['spreadsheetId'] },
    outputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, name: { type: 'string' }, webViewLink: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const data = await googleJson('Google Drive', `${driveBase()}/files/${encodeURIComponent(String(args.spreadsheetId))}/copy?fields=id,name,webViewLink`, {
        method: 'POST',
        access,
        body: args.name ? { name: String(args.name) } : {},
      });
      return { spreadsheetId: data.id, name: data.name, webViewLink: data.webViewLink ?? null };
    },
  },
  {
    key: 'sheets_delete',
    name: 'Google Sheets — Delete spreadsheet',
    description: 'Permanently delete a Google spreadsheet. Requires explicit approval.',
    risk: 'destructive',
    requiresApproval: true,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' } }, required: ['spreadsheetId'] },
    outputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, deleted: { type: 'boolean' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      await googleJson('Google Drive', `${driveBase()}/files/${encodeURIComponent(String(args.spreadsheetId))}`, {
        method: 'DELETE',
        access,
      });
      return { spreadsheetId: String(args.spreadsheetId), deleted: true };
    },
  },
  /* -------------------------------- Worksheets ------------------------------- */
  {
    key: 'sheets_list_worksheets',
    name: 'Google Sheets — List worksheets',
    description: 'List the worksheets (tabs) in a spreadsheet with their ids and sizes.',
    risk: 'read',
    requiresApproval: false,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' } }, required: ['spreadsheetId'] },
    outputSchema: { type: 'object', properties: { worksheets: { type: 'array', items: { type: 'object' } } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const metadata = await spreadsheetMetadata(String(args.spreadsheetId), tokens(credentials));
      return {
        spreadsheetId: metadata.spreadsheetId,
        worksheets: (metadata.sheets ?? []).map((sheet: any) => ({
          sheetId: sheet.properties?.sheetId,
          title: sheet.properties?.title,
          index: sheet.properties?.index,
          rowCount: sheet.properties?.gridProperties?.rowCount,
          columnCount: sheet.properties?.gridProperties?.columnCount,
        })),
      };
    },
  },
  {
    key: 'sheets_create_worksheet',
    name: 'Google Sheets — Create worksheet',
    description: 'Add a new worksheet (tab) to a spreadsheet.',
    risk: 'write',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        title: { type: 'string' },
        rowCount: { type: 'integer', minimum: 1, maximum: 1000000 },
        columnCount: { type: 'integer', minimum: 1, maximum: 10000 },
      },
      required: ['spreadsheetId', 'title'],
    },
    outputSchema: { type: 'object', properties: { sheetId: { type: 'integer' }, title: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const properties: Record<string, any> = { title: String(args.title) };
      if (args.rowCount || args.columnCount) {
        properties.gridProperties = {
          ...(args.rowCount ? { rowCount: Number(args.rowCount) } : {}),
          ...(args.columnCount ? { columnCount: Number(args.columnCount) } : {}),
        };
      }
      const data = await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(String(args.spreadsheetId))}:batchUpdate`, {
        method: 'POST',
        access,
        body: { requests: [{ addSheet: { properties } }] },
      });
      const reply = data.replies?.[0]?.addSheet?.properties;
      return { sheetId: reply?.sheetId, title: reply?.title ?? String(args.title), index: reply?.index };
    },
  },
  {
    key: 'sheets_rename_worksheet',
    name: 'Google Sheets — Rename worksheet',
    description: 'Rename a worksheet (tab). Identify it by current title or numeric sheetId.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string', description: 'Current worksheet title or numeric sheetId' },
        newTitle: { type: 'string' },
      },
      required: ['spreadsheetId', 'sheet', 'newTitle'],
    },
    outputSchema: { type: 'object', properties: { sheetId: { type: 'integer' }, title: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: resolved.sheetId, title: String(args.newTitle) },
                fields: 'title',
              },
            },
          ],
        },
      });
      return { sheetId: resolved.sheetId, title: String(args.newTitle) };
    },
  },
  {
    key: 'sheets_delete_worksheet',
    name: 'Google Sheets — Delete worksheet',
    description: 'Delete a worksheet (tab) by title or sheetId. Requires explicit approval.',
    risk: 'destructive',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string', description: 'Worksheet title or numeric sheetId' },
      },
      required: ['spreadsheetId', 'sheet'],
    },
    outputSchema: { type: 'object', properties: { sheetId: { type: 'integer' }, deleted: { type: 'boolean' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: { requests: [{ deleteSheet: { sheetId: resolved.sheetId } }] },
      });
      return { sheetId: resolved.sheetId, deleted: true };
    },
  },
  {
    key: 'sheets_get_worksheet',
    name: 'Google Sheets — Get worksheet metadata',
    description: 'Read one worksheet metadata: sheetId, size, frozen rows/columns.',
    risk: 'read',
    requiresApproval: false,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, sheet: { type: 'string' } }, required: ['spreadsheetId', 'sheet'] },
    outputSchema: { type: 'object', properties: { sheetId: { type: 'integer' }, title: { type: 'string' }, rowCount: { type: 'integer' }, columnCount: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const resolved = await resolveSheet(String(args.spreadsheetId), tokens(credentials), String(args.sheet));
      const grid = resolved.sheet.properties?.gridProperties ?? {};
      return {
        sheetId: resolved.sheetId,
        title: resolved.title,
        index: resolved.sheet.properties?.index,
        rowCount: grid.rowCount,
        columnCount: grid.columnCount,
        frozenRowCount: grid.frozenRowCount ?? 0,
        frozenColumnCount: grid.frozenColumnCount ?? 0,
      };
    },
  },
  /* ---------------------------------- Data ---------------------------------- */
  {
    key: 'sheets_read',
    name: 'Google Sheets — Read cells or range',
    description: 'Read cell values from a range such as Sheet1!A1:D20 or a single cell B2.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        range: { type: 'string', description: 'A1 notation, e.g. Sheet1!A1:D20' },
        majorDimension: { type: 'string', enum: ['ROWS', 'COLUMNS'] },
        valueRenderOption: { type: 'string', enum: ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'] },
      },
      required: ['spreadsheetId', 'range'],
    },
    outputSchema: { type: 'object', properties: { range: { type: 'string' }, values: { type: 'array', items: { type: 'array' } } } },
    async execute(credentials, args) {
      assertApi('sheets');
      parseA1(String(args.range));
      const range = encodeURIComponent(String(args.range));
      const params = new URLSearchParams();
      if (args.majorDimension) params.set('majorDimension', String(args.majorDimension));
      if (args.valueRenderOption) params.set('valueRenderOption', String(args.valueRenderOption));
      const qs = params.toString();
      const data = await googleJson(
        'Google Sheets',
        `${sheetsBase()}/spreadsheets/${encodeURIComponent(String(args.spreadsheetId))}/values/${range}${qs ? `?${qs}` : ''}`,
        { access: tokens(credentials) },
      );
      return { range: data.range ?? String(args.range), majorDimension: data.majorDimension ?? 'ROWS', values: data.values ?? [] };
    },
  },
  {
    key: 'sheets_update',
    name: 'Google Sheets — Update cell range',
    description: 'Write or update values in a range. Requires approval by default.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        range: { type: 'string', description: 'A1 notation, e.g. Sheet1!A2:D2' },
        values: { type: 'array', description: 'A single row (array of cells) or a 2D array of rows', items: {} },
        valueInputOption: { type: 'string', enum: ['USER_ENTERED', 'RAW'] },
      },
      required: ['spreadsheetId', 'range', 'values'],
    },
    outputSchema: { type: 'object', properties: { updatedRange: { type: 'string' }, updatedRows: { type: 'integer' }, updatedCells: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      parseA1(String(args.range));
      const option = args.valueInputOption === 'RAW' ? 'RAW' : 'USER_ENTERED';
      const data = await googleJson(
        'Google Sheets',
        `${sheetsBase()}/spreadsheets/${encodeURIComponent(String(args.spreadsheetId))}/values/${encodeURIComponent(String(args.range))}?valueInputOption=${option}`,
        { method: 'PUT', access: tokens(credentials), body: { values: normValues(args.values) } },
      );
      return {
        spreadsheetId: data.spreadsheetId,
        updatedRange: data.updatedRange,
        updatedRows: data.updatedRows ?? 0,
        updatedColumns: data.updatedColumns ?? 0,
        updatedCells: data.updatedCells ?? 0,
      };
    },
  },
  {
    key: 'sheets_append',
    name: 'Google Sheets — Append row',
    description: 'Append one or more rows after the last row of data in a worksheet.',
    risk: 'write',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        range: { type: 'string', description: 'Worksheet or range to append to, e.g. Sheet1!A1' },
        values: { type: 'array', description: 'A row (array of cell values) or a 2D array of rows', items: {} },
        valueInputOption: { type: 'string', enum: ['USER_ENTERED', 'RAW'] },
        insertDataOption: { type: 'string', enum: ['INSERT_ROWS', 'OVERWRITE'] },
      },
      required: ['spreadsheetId', 'range', 'values'],
    },
    outputSchema: { type: 'object', properties: { tableRange: { type: 'string' }, updatedRange: { type: 'string' }, updatedRows: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      parseA1(String(args.range));
      const option = args.valueInputOption === 'RAW' ? 'RAW' : 'USER_ENTERED';
      const insert = args.insertDataOption === 'OVERWRITE' ? 'OVERWRITE' : 'INSERT_ROWS';
      const data = await googleJson(
        'Google Sheets',
        `${sheetsBase()}/spreadsheets/${encodeURIComponent(String(args.spreadsheetId))}/values/${encodeURIComponent(String(args.range))}:append?valueInputOption=${option}&insertDataOption=${insert}`,
        { method: 'POST', access: tokens(credentials), body: { values: normValues(args.values) } },
      );
      const updates = data.updates ?? {};
      return {
        appended: true,
        tableRange: data.tableRange ?? null,
        updatedRange: updates.updatedRange ?? null,
        updatedRows: updates.updatedRows ?? 0,
        updatedCells: updates.updatedCells ?? 0,
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${String(args.spreadsheetId)}/edit`,
      };
    },
  },
  {
    key: 'sheets_search_records',
    name: 'Google Sheets — Search records',
    description: 'Read a table and return rows whose cells contain the search text. Uses the first row as column headers.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        query: { type: 'string', description: 'Text to match (case-insensitive) in any cell of a row' },
        sheet: { type: 'string', description: 'Worksheet title (defaults to the first worksheet)' },
        range: { type: 'string', description: 'Optional A1 range, e.g. Sheet1!A1:F500' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['spreadsheetId', 'query'],
    },
    outputSchema: { type: 'object', properties: { headers: { type: 'array' }, matches: { type: 'array', items: { type: 'object' } }, count: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      let range = args.range ? String(args.range) : null;
      if (!range) {
        const resolved = await resolveSheet(spreadsheetId, access, args.sheet ? String(args.sheet) : 0);
        range = `${resolved.title}!A1:ZZ10000`;
      }
      const data = await googleJson(
        'Google Sheets',
        `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`,
        { access },
      );
      const rows: any[][] = data.values ?? [];
      const headers = (rows[0] ?? []).map((cell: unknown) => String(cell));
      const needle = String(args.query).toLowerCase();
      const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 100);
      const matches: any[] = [];
      for (let i = 1; i < rows.length && matches.length < limit; i += 1) {
        const row = rows[i] ?? [];
        if (!row.some((cell) => String(cell).toLowerCase().includes(needle))) continue;
        const record: Record<string, unknown> = {};
        headers.forEach((header, index) => {
          record[header || `Column ${index + 1}`] = row[index] ?? '';
        });
        matches.push({ rowNumber: i + 1, values: row, record });
      }
      return { range: data.range ?? range, headers, count: matches.length, matches };
    },
  },
  {
    key: 'sheets_clear',
    name: 'Google Sheets — Clear range',
    description: 'Clear values from a range while keeping formatting.',
    risk: 'destructive',
    requiresApproval: true,
    schema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, range: { type: 'string' } }, required: ['spreadsheetId', 'range'] },
    outputSchema: { type: 'object', properties: { clearedRange: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      parseA1(String(args.range));
      const data = await googleJson(
        'Google Sheets',
        `${sheetsBase()}/spreadsheets/${encodeURIComponent(String(args.spreadsheetId))}/values/${encodeURIComponent(String(args.range))}:clear`,
        { method: 'POST', access: tokens(credentials), body: {} },
      );
      return { clearedRange: data.clearedRange ?? String(args.range) };
    },
  },
  {
    key: 'sheets_insert_rows',
    name: 'Google Sheets — Insert rows',
    description: 'Insert empty rows at a 0-based row index in a worksheet.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string' },
        startIndex: { type: 'integer', minimum: 0, description: '0-based row index where insertion starts' },
        count: { type: 'integer', minimum: 1, maximum: 10000 },
      },
      required: ['spreadsheetId', 'sheet', 'startIndex', 'count'],
    },
    outputSchema: { type: 'object', properties: { inserted: { type: 'boolean' }, startIndex: { type: 'integer' }, count: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const startIndex = Number(args.startIndex);
      const count = Math.min(Math.max(Number(args.count), 1), 10000);
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              insertDimension: {
                range: { sheetId: resolved.sheetId, dimension: 'ROWS', startIndex, endIndex: startIndex + count },
                inheritFromBefore: startIndex > 0,
              },
            },
          ],
        },
      });
      return { inserted: true, sheetId: resolved.sheetId, startIndex, count };
    },
  },
  {
    key: 'sheets_delete_rows',
    name: 'Google Sheets — Delete rows',
    description: 'Delete rows from a worksheet by 0-based index. Requires explicit approval.',
    risk: 'destructive',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string' },
        startIndex: { type: 'integer', minimum: 0 },
        count: { type: 'integer', minimum: 1, maximum: 10000 },
      },
      required: ['spreadsheetId', 'sheet', 'startIndex', 'count'],
    },
    outputSchema: { type: 'object', properties: { deleted: { type: 'boolean' }, startIndex: { type: 'integer' }, count: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const startIndex = Number(args.startIndex);
      const count = Math.min(Math.max(Number(args.count), 1), 10000);
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              deleteDimension: {
                range: { sheetId: resolved.sheetId, dimension: 'ROWS', startIndex, endIndex: startIndex + count },
              },
            },
          ],
        },
      });
      return { deleted: true, sheetId: resolved.sheetId, startIndex, count };
    },
  },
  {
    key: 'sheets_sort',
    name: 'Google Sheets — Sort range',
    description: 'Sort a range of rows by one column in ascending or descending order.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string' },
        range: { type: 'string', description: 'Range to sort, e.g. Sheet1!A1:D100' },
        column: { type: 'integer', minimum: 0, description: '0-based column offset inside the range to sort by (0 = first column)' },
        order: { type: 'string', enum: ['ASCENDING', 'DESCENDING'] },
      },
      required: ['spreadsheetId', 'sheet', 'range', 'column'],
    },
    outputSchema: { type: 'object', properties: { sorted: { type: 'boolean' }, range: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const parsed = parseA1(String(args.range));
      const gridRange = gridRangeFromParsed(parsed, resolved.sheet, resolved.sheetId);
      const order = args.order === 'DESCENDING' ? 'DESCENDING' : 'ASCENDING';
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              sortRange: {
                range: gridRange,
                sortSpecs: [{ dimensionIndex: Number(args.column), sortOrder: order }],
              },
            },
          ],
        },
      });
      return { sorted: true, range: String(args.range), sheetId: resolved.sheetId, order };
    },
  },
  {
    key: 'sheets_format',
    name: 'Google Sheets — Format cells',
    description:
      'Apply formatting to a range: bold, italic, font size, background colour, text colour, borders, number/date format, alignment and wrapping.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string', description: 'Worksheet title or sheetId' },
        range: { type: 'string', description: 'A1 range, e.g. A1:D1' },
        bold: { type: 'boolean' },
        italic: { type: 'boolean' },
        underline: { type: 'boolean' },
        fontSize: { type: 'integer', minimum: 6, maximum: 200 },
        backgroundColor: { type: 'string', description: 'Hex colour (#RRGGBB) or rgb object' },
        textColor: { type: 'string', description: 'Hex colour (#RRGGBB) or rgb object' },
        borders: {
          type: 'object',
          description: 'Borders on any side: {top, bottom, left, right} with style (SOLID) and colour',
          properties: {
            top: { type: 'string' },
            bottom: { type: 'string' },
            left: { type: 'string' },
            right: { type: 'string' },
            style: { type: 'string' },
            color: { type: 'string' },
          },
        },
        numberFormat: {
          type: 'object',
          description: 'Number or date format, e.g. {type:"CURRENCY", pattern:"$#,##0.00"} or {type:"DATE", pattern:"yyyy-mm-dd"}',
          properties: { type: { type: 'string' }, pattern: { type: 'string' } },
        },
        horizontalAlignment: { type: 'string', enum: ['LEFT', 'CENTER', 'RIGHT'] },
        verticalAlignment: { type: 'string', enum: ['TOP', 'MIDDLE', 'BOTTOM'] },
        wrapStrategy: { type: 'string', enum: ['OVERFLOW_CELL', 'LEGACY_WRAP', 'WRAP', 'CLIP'] },
      },
      required: ['spreadsheetId', 'sheet', 'range'],
    },
    outputSchema: { type: 'object', properties: { formatted: { type: 'boolean' }, range: { type: 'string' }, fields: { type: 'array', items: { type: 'string' } } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const parsed = parseA1(String(args.range));
      const gridRange = gridRangeFromParsed(parsed, resolved.sheet, resolved.sheetId);
      const format: Record<string, any> = {};
      const fields: string[] = [];
      const textFormat: Record<string, any> = {};
      const textFields: string[] = [];
      if (args.bold !== undefined) { textFormat.bold = Boolean(args.bold); textFields.push('bold'); }
      if (args.italic !== undefined) { textFormat.italic = Boolean(args.italic); textFields.push('italic'); }
      if (args.underline !== undefined) { textFormat.underline = Boolean(args.underline); textFields.push('underline'); }
      if (args.fontSize !== undefined) { textFormat.fontSize = Number(args.fontSize); textFields.push('fontSize'); }
      if (args.textColor !== undefined) { textFormat.foregroundColorStyle = { rgbColor: color(args.textColor) }; textFields.push('foregroundColorStyle'); }
      if (textFields.length) {
        format.textFormat = textFormat;
        fields.push('userEnteredFormat.textFormat');
      }
      if (args.backgroundColor !== undefined) {
        format.backgroundColorStyle = { rgbColor: color(args.backgroundColor) };
        fields.push('userEnteredFormat.backgroundColorStyle');
      }
      if (args.borders && typeof args.borders === 'object') {
        const borders: Record<string, any> = {};
        for (const side of ['top', 'bottom', 'left', 'right']) {
          const sideValue = (args.borders as any)[side];
          if (sideValue === undefined) continue;
          if (sideValue === false || sideValue === null || sideValue === 'NONE') {
            borders[side] = { style: 'NONE' };
          } else {
            borders[side] = borderStyle((args.borders as any).style ?? 'SOLID', (args.borders as any).color ?? sideValue) ?? { style: 'SOLID' };
          }
          fields.push(`userEnteredFormat.borders.${side}`);
        }
        format.borders = borders;
      }
      if (args.numberFormat && typeof args.numberFormat === 'object') {
        format.numberFormat = {
          type: String((args.numberFormat as any).type ?? 'NUMBER').toUpperCase(),
          pattern: String((args.numberFormat as any).pattern ?? ''),
        };
        fields.push('userEnteredFormat.numberFormat');
      }
      if (args.horizontalAlignment) {
        format.horizontalAlignment = String(args.horizontalAlignment).toUpperCase();
        fields.push('userEnteredFormat.horizontalAlignment');
      }
      if (args.verticalAlignment) {
        format.verticalAlignment = String(args.verticalAlignment).toUpperCase();
        fields.push('userEnteredFormat.verticalAlignment');
      }
      if (args.wrapStrategy) {
        format.wrapStrategy = String(args.wrapStrategy).toUpperCase();
        fields.push('userEnteredFormat.wrapStrategy');
      }
      if (!fields.length) throw ApiError.badRequest('Provide at least one formatting option (bold, italic, fontSize, backgroundColor, textColor, borders, numberFormat, alignment or wrapStrategy)');
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              repeatCell: {
                range: gridRange,
                cell: { userEnteredFormat: format },
                fields: fields.join(','),
              },
            },
          ],
        },
      });
      return { formatted: true, range: String(args.range), sheetId: resolved.sheetId, fields };
    },
  },
  {
    key: 'sheets_set_column_width',
    name: 'Google Sheets — Set column width',
    description: 'Set the pixel width of one or more columns.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string' },
        startColumn: { type: 'integer', minimum: 0, description: '0-based first column index (0 = column A)' },
        count: { type: 'integer', minimum: 1, maximum: 500 },
        width: { type: 'integer', minimum: 10, maximum: 2000, description: 'Width in pixels' },
      },
      required: ['spreadsheetId', 'sheet', 'startColumn', 'width'],
    },
    outputSchema: { type: 'object', properties: { updated: { type: 'boolean' }, startColumn: { type: 'integer' }, count: { type: 'integer' }, width: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const startIndex = Number(args.startColumn);
      const count = Math.min(Math.max(Number(args.count ?? 1), 1), 500);
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              updateDimensionProperties: {
                range: { sheetId: resolved.sheetId, dimension: 'COLUMNS', startIndex, endIndex: startIndex + count },
                properties: { pixelSize: Number(args.width) },
                fields: 'pixelSize',
              },
            },
          ],
        },
      });
      return { updated: true, sheetId: resolved.sheetId, startColumn: startIndex, count, width: Number(args.width) };
    },
  },
  {
    key: 'sheets_set_row_height',
    name: 'Google Sheets — Set row height',
    description: 'Set the pixel height of one or more rows.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string' },
        startRow: { type: 'integer', minimum: 0, description: '0-based first row index (0 = row 1)' },
        count: { type: 'integer', minimum: 1, maximum: 5000 },
        height: { type: 'integer', minimum: 10, maximum: 2000, description: 'Height in pixels' },
      },
      required: ['spreadsheetId', 'sheet', 'startRow', 'height'],
    },
    outputSchema: { type: 'object', properties: { updated: { type: 'boolean' }, startRow: { type: 'integer' }, height: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const startIndex = Number(args.startRow);
      const count = Math.min(Math.max(Number(args.count ?? 1), 1), 5000);
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              updateDimensionProperties: {
                range: { sheetId: resolved.sheetId, dimension: 'ROWS', startIndex, endIndex: startIndex + count },
                properties: { pixelSize: Number(args.height) },
                fields: 'pixelSize',
              },
            },
          ],
        },
      });
      return { updated: true, sheetId: resolved.sheetId, startRow: startIndex, count, height: Number(args.height) };
    },
  },
  {
    key: 'sheets_freeze',
    name: 'Google Sheets — Freeze rows and columns',
    description: 'Freeze a number of header rows and/or columns in a worksheet.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string' },
        sheet: { type: 'string' },
        frozenRows: { type: 'integer', minimum: 0, maximum: 1000 },
        frozenColumns: { type: 'integer', minimum: 0, maximum: 200 },
      },
      required: ['spreadsheetId', 'sheet'],
    },
    outputSchema: { type: 'object', properties: { frozenRows: { type: 'integer' }, frozenColumns: { type: 'integer' } } },
    async execute(credentials, args) {
      assertApi('sheets');
      const access = tokens(credentials);
      const spreadsheetId = String(args.spreadsheetId);
      const resolved = await resolveSheet(spreadsheetId, access, String(args.sheet));
      const rows = Number(args.frozenRows ?? resolved.sheet.properties?.gridProperties?.frozenRowCount ?? 0);
      const cols = Number(args.frozenColumns ?? resolved.sheet.properties?.gridProperties?.frozenColumnCount ?? 0);
      await googleJson('Google Sheets', `${sheetsBase()}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        access,
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: resolved.sheetId, gridProperties: { frozenRowCount: rows, frozenColumnCount: cols } },
                fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount',
              },
            },
          ],
        },
      });
      return { sheetId: resolved.sheetId, frozenRows: rows, frozenColumns: cols };
    },
  },
  /* ---------------------------------- Drive --------------------------------- */
  {
    key: 'drive_list',
    name: 'Google Drive — List files',
    description: 'List files and folders in the connected Google Drive, optionally inside one folder.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        folderId: { type: 'string', description: 'Folder id to list. Omit to list recent files, or use "root" for My Drive root.' },
        query: { type: 'string', description: 'Optional extra Drive query, e.g. name contains "invoice"' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: { type: 'object', properties: { files: { type: 'array', items: { type: 'object' } }, nextPageToken: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const limit = Math.min(Math.max(Number(args.limit ?? 25), 1), 100);
      const clauses = ['trashed=false'];
      if (args.folderId) clauses.push(`'${esc(String(args.folderId))}' in parents`);
      if (args.query) clauses.push(`(${String(args.query)})`);
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files?q=${encodeURIComponent(clauses.join(' and '))}&pageSize=${limit}&orderBy=folder,name&fields=${encodeURIComponent(fileFields)}`,
        { access },
      );
      return { count: (data.files ?? []).length, files: (data.files ?? []).map(driveFileView), nextPageToken: data.nextPageToken ?? null };
    },
  },
  {
    key: 'drive_search',
    name: 'Google Drive — Search files',
    description: 'Search Google Drive files by name or content, optionally filtered by MIME type or folder.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        mimeType: { type: 'string', description: 'Optional exact MIME type filter, e.g. application/vnd.google-apps.spreadsheet' },
        folderId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' }, files: { type: 'array', items: { type: 'object' } } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const limit = Math.min(Math.max(Number(args.limit ?? 25), 1), 100);
      const clauses = ['trashed=false', `(name contains '${esc(String(args.query))}' or fullText contains '${esc(String(args.query))}')`];
      if (args.mimeType) clauses.push(`mimeType='${esc(String(args.mimeType))}'`);
      if (args.folderId) clauses.push(`'${esc(String(args.folderId))}' in parents`);
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files?q=${encodeURIComponent(clauses.join(' and '))}&pageSize=${limit}&fields=${encodeURIComponent(fileFields)}`,
        { access },
      );
      return { count: (data.files ?? []).length, files: (data.files ?? []).map(driveFileView) };
    },
  },
  {
    key: 'drive_browse',
    name: 'Google Drive — Browse folder',
    description: 'Browse a Drive folder. Returns subfolders and files; folderId defaults to the Drive root.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        folderId: { type: 'string', description: 'Folder id; omit or "root" for My Drive' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    outputSchema: { type: 'object', properties: { folderId: { type: 'string' }, folders: { type: 'array' }, files: { type: 'array' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const folderId = args.folderId ? String(args.folderId) : 'root';
      const limit = Math.min(Math.max(Number(args.limit ?? 100), 1), 200);
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files?q=${encodeURIComponent(`'${esc(folderId)}' in parents and trashed=false`)}&pageSize=${limit}&orderBy=folder,name&fields=${encodeURIComponent(fileFields)}`,
        { access },
      );
      const files = (data.files ?? []).map(driveFileView);
      return {
        folderId,
        folders: files.filter((file: any) => file.isFolder),
        files: files.filter((file: any) => !file.isFolder),
      };
    },
  },
  {
    key: 'drive_create_folder',
    name: 'Google Drive — Create folder',
    description: 'Create a new folder in Google Drive.',
    risk: 'write',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        parentId: { type: 'string', description: 'Parent folder id; omit for My Drive root' },
      },
      required: ['name'],
    },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, webViewLink: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const body: Record<string, any> = { name: String(args.name), mimeType: 'application/vnd.google-apps.folder' };
      if (args.parentId) body.parents = [String(args.parentId)];
      const data = await googleJson('Google Drive', `${driveBase()}/files?fields=id,name,webViewLink`, {
        method: 'POST',
        access,
        body,
      });
      return { id: data.id, name: data.name, webViewLink: data.webViewLink ?? null };
    },
  },
  {
    key: 'drive_upload',
    name: 'Google Drive — Upload file',
    description: 'Upload a new file to Google Drive from text or base64 content.',
    risk: 'write',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        content: { type: 'string', description: 'File content as UTF-8 text' },
        contentBase64: { type: 'string', description: 'File content as base64 (use instead of content for binary files)' },
        mimeType: { type: 'string', description: 'MIME type, default text/plain' },
        parentId: { type: 'string' },
        description: { type: 'string' },
      },
      required: ['name'],
    },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, webViewLink: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const mimeType = String(args.mimeType ?? 'text/plain');
      const buffer = args.contentBase64 ? Buffer.from(String(args.contentBase64), 'base64') : Buffer.from(String(args.content ?? ''), 'utf8');
      if (buffer.length > 10 * 1024 * 1024) throw ApiError.badRequest('Upload is limited to 10 MB. Use the Google Drive web interface for larger files.');
      const boundary = `lumo_${Date.now().toString(36)}`;
      const metadata: Record<string, any> = { name: String(args.name), mimeType };
      if (args.parentId) metadata.parents = [String(args.parentId)];
      if (args.description) metadata.description = String(args.description);
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
        buffer,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      // Send the multipart body as raw bytes so binary files are not corrupted.
      const target = await assertSafeUrl(
        `${runtime().apiBaseUrl.replace(/\/+$/, '')}/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink`,
      );
      const response = await fetch(target.toString(), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${access}`,
          'content-type': `multipart/related; boundary=${boundary}`,
          accept: 'application/json',
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!response.ok) throw googleError({ status: response.status, text, data }, 'Google Drive');
      return { id: data?.id, name: data?.name, mimeType: data?.mimeType, size: data?.size ? Number(data.size) : buffer.length, webViewLink: data?.webViewLink ?? null };
    },
  },
  {
    key: 'drive_download',
    name: 'Google Drive — Download file',
    description: 'Download a Drive file. Google Docs/Sheets/Slides are exported to a requested format.',
    risk: 'read',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        mimeType: { type: 'string', description: 'Export MIME type for Google Docs/Sheets/Slides, e.g. text/csv or application/pdf' },
      },
      required: ['fileId'],
    },
    outputSchema: { type: 'object', properties: { fileId: { type: 'string' }, mimeType: { type: 'string' }, sizeBytes: { type: 'integer' }, contentBase64: { type: 'string' }, text: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const fileId = encodeURIComponent(String(args.fileId));
      const meta = await googleJson('Google Drive', `${driveBase()}/files/${fileId}?fields=id,name,mimeType,size,webViewLink`, { access });
      const isGoogleApp = String(meta.mimeType ?? '').startsWith('application/vnd.google-apps.');
      let url: string;
      let effectiveMime = String(meta.mimeType ?? 'application/octet-stream');
      if (isGoogleApp) {
        effectiveMime = String(args.mimeType ?? (meta.mimeType === 'application/vnd.google-apps.spreadsheet' ? 'text/csv' : meta.mimeType === 'application/vnd.google-apps.document' ? 'text/plain' : 'application/pdf'));
        url = `${driveBase()}/files/${fileId}/export?mimeType=${encodeURIComponent(effectiveMime)}`;
      } else {
        url = `${driveBase()}/files/${fileId}?alt=media`;
        if (args.mimeType) effectiveMime = String(args.mimeType);
      }
      const response = await requestBinary(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${access}` },
        timeoutMs: 60_000,
      });
      if (!response.ok) {
        throw ApiError.upstream(`Google Drive download failed (${response.status}): ${response.buffer.toString('utf8').slice(0, 300)}`);
      }
      if (response.buffer.length > 5 * 1024 * 1024) {
        throw ApiError.badRequest(`This file is ${response.buffer.length} bytes, above the 5 MB tool limit. Open it in Google Drive instead: ${meta.webViewLink ?? 'https://drive.google.com'}`);
      }
      const isText = /^(text\/|application\/(json|csv|xml|javascript))/.test(effectiveMime);
      return {
        fileId: meta.id,
        name: meta.name,
        mimeType: effectiveMime,
        sizeBytes: response.buffer.length,
        webViewLink: meta.webViewLink ?? null,
        ...(isText ? { text: response.buffer.toString('utf8') } : {}),
        contentBase64: response.buffer.toString('base64'),
      };
    },
  },
  {
    key: 'drive_rename',
    name: 'Google Drive — Rename file',
    description: 'Rename a Drive file or folder.',
    risk: 'write',
    requiresApproval: true,
    schema: { type: 'object', properties: { fileId: { type: 'string' }, name: { type: 'string' } }, required: ['fileId', 'name'] },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const data = await googleJson('Google Drive', `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}?fields=id,name,webViewLink`, {
        method: 'PATCH',
        access: tokens(credentials),
        body: { name: String(args.name) },
      });
      return { id: data.id, name: data.name, webViewLink: data.webViewLink ?? null };
    },
  },
  {
    key: 'drive_move',
    name: 'Google Drive — Move file',
    description: 'Move a Drive file or folder into another folder.',
    risk: 'write',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        folderId: { type: 'string', description: 'Destination folder id' },
      },
      required: ['fileId', 'folderId'],
    },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, parents: { type: 'array' }, webViewLink: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const fileId = encodeURIComponent(String(args.fileId));
      const current = await googleJson('Google Drive', `${driveBase()}/files/${fileId}?fields=id,name,parents`, { access });
      const existing: string[] = current.parents ?? [];
      const destination = String(args.folderId);
      const params = new URLSearchParams();
      params.set('addParents', destination);
      const remove = existing.filter((id) => id !== destination);
      if (remove.length) params.set('removeParents', remove.join(','));
      params.set('fields', 'id,name,parents,webViewLink');
      const data = await googleJson('Google Drive', `${driveBase()}/files/${fileId}?${params.toString()}`, {
        method: 'PATCH',
        access,
        body: {},
      });
      return { id: data.id, name: data.name, parents: data.parents ?? [destination], webViewLink: data.webViewLink ?? null };
    },
  },
  {
    key: 'drive_copy',
    name: 'Google Drive — Copy file',
    description: 'Copy a Drive file into a new file.',
    risk: 'write',
    requiresApproval: false,
    schema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        name: { type: 'string' },
        folderId: { type: 'string' },
      },
      required: ['fileId'],
    },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, webViewLink: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const body: Record<string, any> = {};
      if (args.name) body.name = String(args.name);
      if (args.folderId) body.parents = [String(args.folderId)];
      const data = await googleJson('Google Drive', `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}/copy?fields=id,name,webViewLink`, {
        method: 'POST',
        access: tokens(credentials),
        body,
      });
      return { id: data.id, name: data.name, webViewLink: data.webViewLink ?? null };
    },
  },
  {
    key: 'drive_delete',
    name: 'Google Drive — Delete file',
    description: 'Move a Drive file to trash (default) or permanently delete it. Requires explicit approval.',
    risk: 'destructive',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        permanent: { type: 'boolean', description: 'Set true to permanently delete instead of moving to trash' },
      },
      required: ['fileId'],
    },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, deleted: { type: 'boolean' }, permanent: { type: 'boolean' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const fileId = encodeURIComponent(String(args.fileId));
      if (args.permanent === true) {
        await googleJson('Google Drive', `${driveBase()}/files/${fileId}`, { method: 'DELETE', access });
        return { id: String(args.fileId), deleted: true, permanent: true };
      }
      await googleJson('Google Drive', `${driveBase()}/files/${fileId}?fields=id,trashed`, {
        method: 'PATCH',
        access,
        body: { trashed: true },
      });
      return { id: String(args.fileId), deleted: true, permanent: false };
    },
  },
  {
    key: 'drive_get',
    name: 'Google Drive — Get file metadata',
    description: 'Retrieve metadata for one Drive file (name, type, size, owner, link, parents).',
    risk: 'read',
    requiresApproval: false,
    schema: { type: 'object', properties: { fileId: { type: 'string' } }, required: ['fileId'] },
    outputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, mimeType: { type: 'string' }, webViewLink: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}?fields=id,name,mimeType,size,modifiedTime,createdTime,webViewLink,iconLink,parents,trashed,description,owners(emailAddress,displayName),shared,sharingUser(emailAddress)`,
        { access: tokens(credentials) },
      );
      return { ...driveFileView(data), owners: data.owners ?? [], shared: data.shared ?? false, description: data.description ?? null };
    },
  },
  {
    key: 'drive_list_permissions',
    name: 'Google Drive — List permissions',
    description: 'List sharing permissions on a Drive file.',
    risk: 'read',
    requiresApproval: false,
    schema: { type: 'object', properties: { fileId: { type: 'string' } }, required: ['fileId'] },
    outputSchema: { type: 'object', properties: { permissions: { type: 'array', items: { type: 'object' } } } },
    async execute(credentials, args) {
      assertApi('drive');
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}/permissions?fields=permissions(id,type,role,emailAddress,domain,displayName,deleted)`,
        { access: tokens(credentials) },
      );
      return { permissions: data.permissions ?? [] };
    },
  },
  {
    key: 'drive_share',
    name: 'Google Drive — Share file',
    description: 'Add a sharing permission to a Drive file. Requires explicit approval. Never grants public access unless type "anyone" is explicitly requested.',
    risk: 'sharing',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        role: { type: 'string', enum: ['reader', 'commenter', 'writer', 'organizer'] },
        type: { type: 'string', enum: ['user', 'group', 'domain', 'anyone'] },
        emailAddress: { type: 'string', description: 'Required for type user or group' },
        domain: { type: 'string', description: 'Required for type domain' },
        message: { type: 'string' },
        sendNotificationEmail: { type: 'boolean' },
        allowFileDiscovery: { type: 'boolean', description: 'For type "anyone": allow the file to be found in search' },
      },
      required: ['fileId', 'role', 'type'],
    },
    outputSchema: { type: 'object', properties: { permissionId: { type: 'string' }, role: { type: 'string' }, type: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const access = tokens(credentials);
      const type = String(args.type);
      const body: Record<string, any> = { role: String(args.role), type };
      if (type === 'user' || type === 'group') {
        if (!args.emailAddress) throw ApiError.badRequest('emailAddress is required when sharing with a user or group');
        body.emailAddress = String(args.emailAddress);
      }
      if (type === 'domain') {
        if (!args.domain) throw ApiError.badRequest('domain is required when sharing with a domain');
        body.domain = String(args.domain);
      }
      if (type === 'anyone') body.allowFileDiscovery = args.allowFileDiscovery === true;
      const params = new URLSearchParams();
      if (args.sendNotificationEmail !== undefined) params.set('sendNotificationEmail', String(Boolean(args.sendNotificationEmail)));
      if (args.message) params.set('emailMessage', String(args.message));
      params.set('fields', 'id,type,role,emailAddress,domain,allowFileDiscovery');
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}/permissions?${params.toString()}`,
        { method: 'POST', access, body },
      );
      return { permissionId: data.id, type: data.type, role: data.role, emailAddress: data.emailAddress ?? null, domain: data.domain ?? null, allowFileDiscovery: data.allowFileDiscovery ?? null };
    },
  },
  {
    key: 'drive_update_permission',
    name: 'Google Drive — Update permission',
    description: 'Change the role of an existing sharing permission. Requires explicit approval.',
    risk: 'sharing',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        permissionId: { type: 'string' },
        role: { type: 'string', enum: ['reader', 'commenter', 'writer', 'organizer'] },
      },
      required: ['fileId', 'permissionId', 'role'],
    },
    outputSchema: { type: 'object', properties: { permissionId: { type: 'string' }, role: { type: 'string' } } },
    async execute(credentials, args) {
      assertApi('drive');
      const data = await googleJson(
        'Google Drive',
        `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}/permissions/${encodeURIComponent(String(args.permissionId))}?fields=id,type,role,emailAddress`,
        { method: 'PATCH', access: tokens(credentials), body: { role: String(args.role) } },
      );
      return { permissionId: data.id, role: data.role, type: data.type, emailAddress: data.emailAddress ?? null };
    },
  },
  {
    key: 'drive_remove_permission',
    name: 'Google Drive — Remove permission',
    description: 'Revoke an existing sharing permission. Requires explicit approval.',
    risk: 'sharing',
    requiresApproval: true,
    schema: {
      type: 'object',
      properties: { fileId: { type: 'string' }, permissionId: { type: 'string' } },
      required: ['fileId', 'permissionId'],
    },
    outputSchema: { type: 'object', properties: { permissionId: { type: 'string' }, removed: { type: 'boolean' } } },
    async execute(credentials, args) {
      assertApi('drive');
      await googleJson(
        'Google Drive',
        `${driveBase()}/files/${encodeURIComponent(String(args.fileId))}/permissions/${encodeURIComponent(String(args.permissionId))}`,
        { method: 'DELETE', access: tokens(credentials) },
      );
      return { permissionId: String(args.permissionId), removed: true };
    },
  },
];

export const googleOperations: GoogleOperation[] = operations;

export const googleWorkspaceConnector: GoogleConnector = {
  operations,
  async test(credentials) {
    const access = tokens(credentials);
    const rt = runtime();
    // Real Google API call with the tenant token: userinfo proves the token is
    // valid and identifies the connected account.
    const user = await googleJson('Google', `${rt.apiBaseUrl}/oauth2/v3/userinfo`, { access });
    let driveMessage = 'disabled in platform configuration';
    if (rt.driveApiEnabled) {
      const about = await googleJson('Google Drive', `${driveBase()}/about?fields=user(emailAddress,displayName)`, { access });
      driveMessage = about.user ? 'ok' : 'unexpected response';
    }
    const sheetsMessage = rt.sheetsApiEnabled ? 'enabled (verified on each Sheets call)' : 'disabled in platform configuration';
    return `Connected as ${user.email ?? 'Google account'}. Drive API: ${driveMessage}. Sheets API: ${sheetsMessage}.`;
  },
  async execute(credentials, operation, args) {
    const found = operations.find((item) => item.key === operation);
    if (!found) throw ApiError.badRequest(`Unsupported Google Workspace operation: ${operation}`);
    return found.execute(credentials, args ?? {});
  },
};

export const GOOGLE_WORKSPACE_OPERATION_COUNT = operations.length;

export function googleToolKey(operationKey: string): string {
  return `google_${operationKey}`.toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 64);
}

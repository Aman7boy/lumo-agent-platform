import { ApiError } from '../lib/errors.js';
import { requestJson } from '../lib/http.js';

/**
 * Real, documented operations for OAuth-connected integrations. Each operation
 * maps to a public provider endpoint and is exposed to agents through the
 * normal tool engine (schema validation, approval, metering and logging).
 *
 * Only capabilities listed here are advertised; nothing is claimed beyond what
 * this file actually calls.
 */

export interface ConnectorOperation {
  key: string;
  name: string;
  description: string;
  schema: Record<string, any>;
  outputSchema?: Record<string, any>;
  risk?: 'read' | 'write' | 'destructive' | 'sharing';
  requiresApproval?: boolean;
}

export interface OAuthConnector {
  operations: ConnectorOperation[];
  test(credentials: Record<string, any>): Promise<string>;
  execute(credentials: Record<string, any>, operation: string, args: Record<string, any>): Promise<unknown>;
}

function token(credentials: Record<string, any>): string {
  const value = credentials.access_token;
  if (!value) throw ApiError.badRequest('This connection has no access token. Reconnect it.');
  return String(value);
}

async function okOrThrow(response: { ok: boolean; status: number; text: string }, label: string) {
  if (!response.ok) {
    throw ApiError.upstream(`${label} returned ${response.status}: ${response.text.slice(0, 300)}`);
  }
  return response;
}

function encodeMessage(to: string, subject: string, body: string): string {
  const message = [
    `To: ${to}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'MIME-Version: 1.0',
    `Subject: ${subject}`,
    '',
    body,
  ].join('\r\n');
  return Buffer.from(message, 'utf8').toString('base64url');
}

const gmail: OAuthConnector = {
  operations: [
    {
      key: 'send_email',
      name: 'Send Gmail message',
      description: 'Send a plain-text email from the connected Gmail account.',
      schema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient email address' },
          subject: { type: 'string', description: 'Email subject' },
          body: { type: 'string', description: 'Plain-text email body' },
        },
        required: ['to', 'subject', 'body'],
      },
    },
    {
      key: 'search_messages',
      name: 'Search Gmail',
      description: 'Search the mailbox using Gmail query syntax and return matching message summaries.',
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Gmail search query, e.g. from:alice@example.com' },
          limit: { type: 'integer', minimum: 1, maximum: 10 },
        },
        required: ['query'],
      },
    },
  ],
  async test(credentials) {
    const access = token(credentials);
    const response = await requestJson('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { authorization: `Bearer ${access}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Gmail');
    return `Connected as ${response.data?.emailAddress ?? 'Gmail account'}`;
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    if (operation === 'send_email') {
      const response = await requestJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${access}` },
        body: { raw: encodeMessage(String(args.to), String(args.subject), String(args.body)) },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'Gmail');
      return { sent: true, id: response.data?.id, threadId: response.data?.threadId };
    }
    if (operation === 'search_messages') {
      const limit = Math.min(Number(args.limit ?? 5), 10);
      const query = encodeURIComponent(String(args.query ?? ''));
      const list = await requestJson(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${limit}&q=${query}`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 20000 },
      );
      await okOrThrow(list, 'Gmail');
      const ids: string[] = (list.data?.messages ?? []).map((message: any) => message.id).slice(0, limit);
      const messages: any[] = [];
      for (const id of ids) {
        const detail = await requestJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
          { headers: { authorization: `Bearer ${access}` }, timeoutMs: 15000 },
        );
        if (!detail.ok) continue;
        const headers: any[] = detail.data?.payload?.headers ?? [];
        messages.push({
          id,
          snippet: detail.data?.snippet,
          subject: headers.find((header) => header.name === 'Subject')?.value ?? null,
          from: headers.find((header) => header.name === 'From')?.value ?? null,
          date: headers.find((header) => header.name === 'Date')?.value ?? null,
        });
      }
      return { count: messages.length, messages };
    }
    throw ApiError.badRequest('Unsupported Gmail operation');
  },
};

const googleDrive: OAuthConnector = {
  operations: [
    {
      key: 'list_files',
      name: 'List Google Drive files',
      description: 'List or search files in the connected Google Drive.',
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: "Optional Drive query, e.g. name contains 'invoice'" },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
    {
      key: 'get_file',
      name: 'Get Google Drive file',
      description: 'Read metadata for one file by id.',
      schema: { type: 'object', properties: { fileId: { type: 'string' } }, required: ['fileId'] },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://www.googleapis.com/drive/v3/about?fields=user', {
      headers: { authorization: `Bearer ${token(credentials)}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Google Drive');
    return `Connected as ${response.data?.user?.emailAddress ?? 'Google account'}`;
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    if (operation === 'list_files') {
      const limit = Math.min(Number(args.limit ?? 20), 50);
      const query = args.query ? `&q=${encodeURIComponent(String(args.query))}` : '';
      const response = await requestJson(
        `https://www.googleapis.com/drive/v3/files?pageSize=${limit}&fields=files(id,name,mimeType,size,modifiedTime,webViewLink)${query}`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 20000 },
      );
      await okOrThrow(response, 'Google Drive');
      return response.data?.files ?? [];
    }
    if (operation === 'get_file') {
      const response = await requestJson(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(String(args.fileId))}?fields=id,name,mimeType,size,modifiedTime,webViewLink`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 15000 },
      );
      await okOrThrow(response, 'Google Drive');
      return response.data;
    }
    throw ApiError.badRequest('Unsupported Google Drive operation');
  },
};

const googleSheets: OAuthConnector = {
  operations: [
    {
      key: 'read_range',
      name: 'Read Google Sheets range',
      description: 'Read values from a spreadsheet range, e.g. Sheet1!A1:D20.',
      schema: {
        type: 'object',
        properties: {
          spreadsheetId: { type: 'string' },
          range: { type: 'string', description: 'A1 notation, e.g. Sheet1!A1:D20' },
        },
        required: ['spreadsheetId', 'range'],
      },
    },
    {
      key: 'append_row',
      name: 'Append Google Sheets row',
      description: 'Append one row of values to a sheet.',
      schema: {
        type: 'object',
        properties: {
          spreadsheetId: { type: 'string' },
          range: { type: 'string', description: 'A1 notation, e.g. Sheet1!A1' },
          values: { type: 'array', items: { type: 'string' }, description: 'Cell values in order' },
        },
        required: ['spreadsheetId', 'range', 'values'],
      },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { authorization: `Bearer ${token(credentials)}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Google');
    return `Connected as ${response.data?.email ?? 'Google account'}`;
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    const spreadsheetId = encodeURIComponent(String(args.spreadsheetId));
    if (operation === 'read_range') {
      const range = encodeURIComponent(String(args.range));
      const response = await requestJson(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 20000 },
      );
      await okOrThrow(response, 'Google Sheets');
      return { range: response.data?.range, values: response.data?.values ?? [] };
    }
    if (operation === 'append_row') {
      const range = encodeURIComponent(String(args.range));
      const values = Array.isArray(args.values) ? args.values : [String(args.values ?? '')];
      const response = await requestJson(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=USER_ENTERED`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${access}` },
          body: { values: [values] },
          timeoutMs: 20000,
        },
      );
      await okOrThrow(response, 'Google Sheets');
      return { appended: true, updates: response.data?.updates ?? null };
    }
    throw ApiError.badRequest('Unsupported Google Sheets operation');
  },
};

const googleCalendar: OAuthConnector = {
  operations: [
    {
      key: 'list_events',
      name: 'List calendar events',
      description: 'List upcoming events on the primary Google Calendar.',
      schema: {
        type: 'object',
        properties: {
          timeMin: { type: 'string', description: 'ISO timestamp; defaults to now' },
          limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
      },
    },
    {
      key: 'create_event',
      name: 'Create calendar event',
      description: 'Create an event on the primary Google Calendar.',
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          start: { type: 'string', description: 'ISO timestamp with timezone' },
          end: { type: 'string', description: 'ISO timestamp with timezone' },
          description: { type: 'string' },
        },
        required: ['summary', 'start', 'end'],
      },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1', {
      headers: { authorization: `Bearer ${token(credentials)}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Google Calendar');
    return 'Calendar access verified.';
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    if (operation === 'list_events') {
      const limit = Math.min(Number(args.limit ?? 10), 25);
      const timeMin = encodeURIComponent(String(args.timeMin ?? new Date().toISOString()));
      const response = await requestJson(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=${limit}&timeMin=${timeMin}`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 20000 },
      );
      await okOrThrow(response, 'Google Calendar');
      return (response.data?.items ?? []).map((event: any) => ({
        id: event.id,
        summary: event.summary,
        start: event.start?.dateTime ?? event.start?.date,
        end: event.end?.dateTime ?? event.end?.date,
        htmlLink: event.htmlLink,
      }));
    }
    if (operation === 'create_event') {
      const response = await requestJson('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        method: 'POST',
        headers: { authorization: `Bearer ${access}` },
        body: {
          summary: String(args.summary),
          description: args.description ? String(args.description) : undefined,
          start: { dateTime: String(args.start) },
          end: { dateTime: String(args.end) },
        },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'Google Calendar');
      return { created: true, id: response.data?.id, htmlLink: response.data?.htmlLink };
    }
    throw ApiError.badRequest('Unsupported Google Calendar operation');
  },
};

const microsoft: OAuthConnector = {
  operations: [
    {
      key: 'send_email',
      name: 'Send Outlook email',
      description: 'Send an email through Microsoft Graph from the connected account.',
      schema: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          subject: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['to', 'subject', 'body'],
      },
    },
    {
      key: 'list_files',
      name: 'List OneDrive files',
      description: 'List items in the root of the connected OneDrive.',
      schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    },
    {
      key: 'list_events',
      name: 'List Microsoft calendar events',
      description: 'List upcoming events from the connected Microsoft calendar.',
      schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 25 } } },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://graph.microsoft.com/v1.0/me', {
      headers: { authorization: `Bearer ${token(credentials)}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Microsoft Graph');
    return `Connected as ${response.data?.mail ?? response.data?.userPrincipalName ?? 'Microsoft account'}`;
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    const headers = { authorization: `Bearer ${access}` };
    if (operation === 'send_email') {
      const response = await requestJson('https://graph.microsoft.com/v1.0/me/sendMail', {
        method: 'POST',
        headers,
        body: {
          message: {
            subject: String(args.subject),
            body: { contentType: 'Text', content: String(args.body) },
            toRecipients: [{ emailAddress: { address: String(args.to) } }],
          },
          saveToSentItems: true,
        },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'Microsoft Graph');
      return { sent: true };
    }
    if (operation === 'list_files') {
      const limit = Math.min(Number(args.limit ?? 20), 50);
      const response = await requestJson(`https://graph.microsoft.com/v1.0/me/drive/root/children?$top=${limit}`, {
        headers,
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'Microsoft Graph');
      return (response.data?.value ?? []).map((item: any) => ({
        id: item.id,
        name: item.name,
        size: item.size,
        webUrl: item.webUrl,
        modified: item.lastModifiedDateTime,
      }));
    }
    if (operation === 'list_events') {
      const limit = Math.min(Number(args.limit ?? 10), 25);
      const response = await requestJson(
        `https://graph.microsoft.com/v1.0/me/events?$top=${limit}&$orderby=start/dateTime`,
        { headers, timeoutMs: 20000 },
      );
      await okOrThrow(response, 'Microsoft Graph');
      return (response.data?.value ?? []).map((event: any) => ({
        id: event.id,
        subject: event.subject,
        start: event.start?.dateTime,
        end: event.end?.dateTime,
        webLink: event.webLink,
      }));
    }
    throw ApiError.badRequest('Unsupported Microsoft operation');
  },
};

const slack: OAuthConnector = {
  operations: [
    {
      key: 'post_message',
      name: 'Post Slack message',
      description: 'Post a message to a Slack channel using the connected bot token.',
      schema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Channel id or name, e.g. C01234567' },
          text: { type: 'string' },
        },
        required: ['channel', 'text'],
      },
    },
    {
      key: 'list_channels',
      name: 'List Slack channels',
      description: 'List public channels the connected Slack app can see.',
      schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } } },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://slack.com/api/auth.test', {
      method: 'POST',
      headers: { authorization: `Bearer ${token(credentials)}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Slack');
    if (!response.data?.ok) throw ApiError.upstream(`Slack rejected the token: ${response.data?.error ?? 'unknown error'}`);
    return `Connected to ${response.data?.team ?? 'Slack'}`;
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    if (operation === 'post_message') {
      const response = await requestJson('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { authorization: `Bearer ${access}` },
        body: { channel: String(args.channel), text: String(args.text) },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'Slack');
      if (!response.data?.ok) throw ApiError.upstream(`Slack error: ${response.data?.error ?? 'unknown'}`);
      return { posted: true, channel: response.data?.channel, ts: response.data?.ts };
    }
    if (operation === 'list_channels') {
      const limit = Math.min(Number(args.limit ?? 100), 200);
      const response = await requestJson(
        `https://slack.com/api/conversations.list?limit=${limit}&types=public_channel&exclude_archived=true`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 20000 },
      );
      await okOrThrow(response, 'Slack');
      if (!response.data?.ok) throw ApiError.upstream(`Slack error: ${response.data?.error ?? 'unknown'}`);
      return (response.data?.channels ?? []).map((channel: any) => ({
        id: channel.id,
        name: channel.name,
        members: channel.num_members,
        topic: channel.topic?.value ?? null,
      }));
    }
    throw ApiError.badRequest('Unsupported Slack operation');
  },
};

const notion: OAuthConnector = {
  operations: [
    {
      key: 'search',
      name: 'Search Notion',
      description: 'Search pages and databases shared with the integration.',
      schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
    {
      key: 'retrieve_page',
      name: 'Retrieve Notion page',
      description: 'Read one Notion page (or database) by id.',
      schema: { type: 'object', properties: { pageId: { type: 'string' } }, required: ['pageId'] },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://api.notion.com/v1/users/me', {
      headers: { authorization: `Bearer ${token(credentials)}`, 'notion-version': '2022-06-28' },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'Notion');
    return `Connected to Notion as ${response.data?.name ?? 'integration'}`;
  },
  async execute(credentials, operation, args) {
    const headers = { authorization: `Bearer ${token(credentials)}`, 'notion-version': '2022-06-28' };
    if (operation === 'search') {
      const response = await requestJson('https://api.notion.com/v1/search', {
        method: 'POST',
        headers,
        body: { query: String(args.query ?? ''), page_size: 10 },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'Notion');
      return (response.data?.results ?? []).map((item: any) => ({
        id: item.id,
        type: item.object,
        title: item.properties?.title?.title?.[0]?.plain_text ?? item.title?.[0]?.plain_text ?? 'Untitled',
        url: item.url,
      }));
    }
    if (operation === 'retrieve_page') {
      const response = await requestJson(`https://api.notion.com/v1/pages/${encodeURIComponent(String(args.pageId))}`, {
        headers,
        timeoutMs: 15000,
      });
      await okOrThrow(response, 'Notion');
      return { id: response.data?.id, url: response.data?.url, properties: response.data?.properties };
    }
    throw ApiError.badRequest('Unsupported Notion operation');
  },
};

const github: OAuthConnector = {
  operations: [
    {
      key: 'list_repos',
      name: 'List GitHub repositories',
      description: 'List repositories the connected GitHub account can access.',
      schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    },
    {
      key: 'list_issues',
      name: 'List GitHub issues',
      description: 'List issues in a repository.',
      schema: {
        type: 'object',
        properties: {
          owner: { type: 'string' },
          repo: { type: 'string' },
          state: { type: 'string', enum: ['open', 'closed', 'all'] },
        },
        required: ['owner', 'repo'],
      },
    },
    {
      key: 'create_issue',
      name: 'Create GitHub issue',
      description: 'Open a new issue in a repository.',
      schema: {
        type: 'object',
        properties: {
          owner: { type: 'string' },
          repo: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['owner', 'repo', 'title'],
      },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token(credentials)}`, accept: 'application/vnd.github+json', 'user-agent': 'integration-center' },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'GitHub');
    return `Connected as ${response.data?.login ?? 'GitHub account'}`;
  },
  async execute(credentials, operation, args) {
    const headers = {
      authorization: `Bearer ${token(credentials)}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'integration-center',
    };
    if (operation === 'list_repos') {
      const limit = Math.min(Number(args.limit ?? 30), 100);
      const response = await requestJson(`https://api.github.com/user/repos?per_page=${limit}&sort=updated`, {
        headers,
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'GitHub');
      return (response.data ?? []).map((repo: any) => ({
        fullName: repo.full_name,
        private: repo.private,
        url: repo.html_url,
        updatedAt: repo.updated_at,
      }));
    }
    const owner = encodeURIComponent(String(args.owner));
    const repo = encodeURIComponent(String(args.repo));
    if (operation === 'list_issues') {
      const state = ['open', 'closed', 'all'].includes(String(args.state)) ? String(args.state) : 'open';
      const response = await requestJson(`https://api.github.com/repos/${owner}/${repo}/issues?state=${state}&per_page=25`, {
        headers,
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'GitHub');
      return (response.data ?? []).map((issue: any) => ({
        number: issue.number,
        title: issue.title,
        state: issue.state,
        url: issue.html_url,
        user: issue.user?.login,
      }));
    }
    if (operation === 'create_issue') {
      const response = await requestJson(`https://api.github.com/repos/${owner}/${repo}/issues`, {
        method: 'POST',
        headers,
        body: { title: String(args.title), body: args.body ? String(args.body) : undefined },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'GitHub');
      return { created: true, number: response.data?.number, url: response.data?.html_url };
    }
    throw ApiError.badRequest('Unsupported GitHub operation');
  },
};

const hubspot: OAuthConnector = {
  operations: [
    {
      key: 'list_contacts',
      name: 'List HubSpot contacts',
      description: 'List contacts from the connected HubSpot account.',
      schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    },
    {
      key: 'create_contact',
      name: 'Create HubSpot contact',
      description: 'Create a CRM contact with an email address.',
      schema: {
        type: 'object',
        properties: {
          email: { type: 'string' },
          firstname: { type: 'string' },
          lastname: { type: 'string' },
        },
        required: ['email'],
      },
    },
  ],
  async test(credentials) {
    const response = await requestJson('https://api.hubapi.com/crm/v3/objects/contacts?limit=1', {
      headers: { authorization: `Bearer ${token(credentials)}` },
      timeoutMs: 15000,
    });
    await okOrThrow(response, 'HubSpot');
    return 'HubSpot CRM access verified.';
  },
  async execute(credentials, operation, args) {
    const access = token(credentials);
    if (operation === 'list_contacts') {
      const limit = Math.min(Number(args.limit ?? 20), 50);
      const response = await requestJson(
        `https://api.hubapi.com/crm/v3/objects/contacts?limit=${limit}&properties=email,firstname,lastname`,
        { headers: { authorization: `Bearer ${access}` }, timeoutMs: 20000 },
      );
      await okOrThrow(response, 'HubSpot');
      return (response.data?.results ?? []).map((contact: any) => ({
        id: contact.id,
        email: contact.properties?.email,
        name: [contact.properties?.firstname, contact.properties?.lastname].filter(Boolean).join(' '),
      }));
    }
    if (operation === 'create_contact') {
      const response = await requestJson('https://api.hubapi.com/crm/v3/objects/contacts', {
        method: 'POST',
        headers: { authorization: `Bearer ${access}` },
        body: {
          properties: {
            email: String(args.email),
            ...(args.firstname ? { firstname: String(args.firstname) } : {}),
            ...(args.lastname ? { lastname: String(args.lastname) } : {}),
          },
        },
        timeoutMs: 20000,
      });
      await okOrThrow(response, 'HubSpot');
      return { created: true, id: response.data?.id };
    }
    throw ApiError.badRequest('Unsupported HubSpot operation');
  },
};

import { googleWorkspaceConnector } from './google-connectors.js';

export const OAUTH_CONNECTORS: Record<string, OAuthConnector> = {
  gmail,
  google_workspace: googleWorkspaceConnector,
  google_drive: googleDrive,
  google_sheets: googleSheets,
  google_calendar: googleCalendar,
  outlook: microsoft,
  microsoft365: microsoft,
  slack,
  notion,
  github,
  hubspot,
};

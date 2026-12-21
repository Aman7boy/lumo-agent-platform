import { dbOne, dbQuery, withTenant } from '../db/index.js';
import { decryptSecret } from '../lib/crypto.js';
import { requestJson } from '../lib/http.js';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { BRAND } from '../../shared/brand.js';
import { runAgentTurn } from './chat.js';
import { resolveExternalConversation } from './conversations.js';
import { queueTelegramAttachment } from './ocr/index.js';
import { availableOcrLanguages } from './ocr/engine.js';
import { transcribeForOrg, validateAudioFormat, resolveVoiceProcessingLimits } from './stt.js';

export interface TelegramBotContext {
  deploymentId: string;
  orgId: string;
  agentId: string;
  botToken: string;
  chatId: string;
  userId: string | null;
}

/** The 13 main menu categories. */
export const MENU_ITEMS = [
  { id: 'ocr', label: '🔍 OCR & Scan', description: 'Extract text from images and documents' },
  { id: 'read_docs', label: '📄 Read Documents', description: 'Browse and read files' },
  { id: 'create_docs', label: '📝 Create Documents', description: 'Generate reports and files' },
  { id: 'read_db', label: '📊 Read Database', description: 'Query organization data' },
  { id: 'write_db', label: '✏️ Write & Update Database', description: 'Create and update records' },
  { id: 'excel', label: '📈 Excel & Reports', description: 'Generate spreadsheets and reports' },
  { id: 'translate', label: '🌐 Translation', description: 'Translate text and documents' },
  { id: 'voice', label: '🎤 Voice Message', description: 'Send a voice message to transcribe and process' },
  { id: 'search', label: '🔎 Search & Analyze', description: 'Find and analyze data' },
  { id: 'automations', label: '⚙️ Automations', description: 'View and trigger workflows' },
  { id: 'approvals', label: '✅ Approvals', description: 'Review pending actions' },
  { id: 'history', label: '📋 Activity History', description: 'Recent operations and logs' },
  { id: 'help', label: '❓ Help & Settings', description: 'Configuration and support' },
] as const;

export type MenuAction = (typeof MENU_ITEMS)[number]['id'];

function telegramApiBase(): string {
  return (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/+$/, '');
}

/** Send a message to Telegram with an inline keyboard. */
export async function sendTelegramMenu(
  token: string,
  chatId: string,
  text: string,
  keyboard: { text: string; callback_data: string }[][],
): Promise<void> {
  await requestJson(`${telegramApiBase()}/bot${token}/sendMessage`, {
    method: 'POST',
    body: {
      chat_id: chatId,
      text,
      reply_markup: { inline_keyboard: keyboard },
      parse_mode: 'HTML',
    },
    timeoutMs: 20000,
  });
}

/** Send a plain text message to Telegram. */
export async function sendTelegramText(token: string, chatId: string, text: string): Promise<void> {
  await requestJson(`${telegramApiBase()}/bot${token}/sendMessage`, {
    method: 'POST',
    body: { chat_id: chatId, text: text.slice(0, 4000) },
    timeoutMs: 20000,
  });
}

/** Answer a callback query (acknowledge button press). */
export async function answerCallbackQuery(token: string, callbackQueryId: string, text?: string): Promise<void> {
  await requestJson(`${telegramApiBase()}/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    body: { callback_query_id: callbackQueryId, text: text ?? '' },
    timeoutMs: 10000,
  }).catch(() => {});
}

/** Build the main menu keyboard (13 items in 2 columns). */
export function buildMainMenuKeyboard(): { text: string; callback_data: string }[][] {
  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < MENU_ITEMS.length; i += 2) {
    const row = [MENU_ITEMS[i]];
    if (i + 1 < MENU_ITEMS.length) row.push(MENU_ITEMS[i + 1]);
    rows.push(row.map((item) => ({ text: item.label, callback_data: `menu:${item.id}` })));
  }
  return rows;
}

/** Build a back/cancel keyboard row. */
export function buildBackKeyboard(): { text: string; callback_data: string }[][] {
  return [[{ text: '🔙 Back to Menu', callback_data: 'menu:main' }]];
}

/** Build a confirm/cancel keyboard. */
export function buildConfirmKeyboard(actionId: string): { text: string; callback_data: string }[][] {
  return [
    [
      { text: '✅ Confirm', callback_data: `confirm:${actionId}` },
      { text: '❌ Cancel', callback_data: 'menu:main' },
    ],
  ];
}

/** Build a paginated keyboard. */
export function buildPaginatedKeyboard(
  items: { id: string; label: string }[],
  page: number,
  pageSize: number,
  prefix: string,
): { text: string; callback_data: string }[][] {
  const start = page * pageSize;
  const pageItems = items.slice(start, start + pageSize);
  const rows = pageItems.map((item) => [{ text: item.label, callback_data: `${prefix}:${item.id}` }]);
  const navRow: { text: string; callback_data: string }[] = [];
  if (page > 0) navRow.push({ text: '⬅️ Prev', callback_data: `${prefix}:page:${page - 1}` });
  if (start + pageSize < items.length) navRow.push({ text: 'Next ➡️', callback_data: `${prefix}:page:${page + 1}` });
  if (navRow.length) rows.push(navRow);
  rows.push([{ text: '🔙 Back to Menu', callback_data: 'menu:main' }]);
  return rows;
}

/** Handle the /start command - show main menu. */
export async function handleStart(ctx: TelegramBotContext): Promise<void> {
  const text = `Welcome to ${BRAND.name}! 👋\n\nSelect an option from the menu below:`;
  await sendTelegramMenu(ctx.botToken, ctx.chatId, text, buildMainMenuKeyboard());
}

/** Handle main menu callback. */
export async function handleMenuCallback(ctx: TelegramBotContext, action: string): Promise<void> {
  switch (action) {
    case 'main':
      await handleStart(ctx);
      break;
    case 'ocr':
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '🔍 <b>OCR & Scan</b>\n\nSend a photo or document to extract text.\nSupported: JPG, PNG, PDF, TIFF, WEBP\n\nOr use the options below:',
        [
          [{ text: '📸 Scan Photo', callback_data: 'ocr:photo' }],
          [{ text: '📄 Scan Document', callback_data: 'ocr:document' }],
          [{ text: '🌍 Language: Auto', callback_data: 'ocr:lang' }],
          [{ text: '🔙 Back to Menu', callback_data: 'menu:main' }],
        ],
      );
      break;
    case 'read_docs':
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '📄 <b>Read Documents</b>\n\nBrowse and read your organization documents.',
        [
          [{ text: '📁 List Documents', callback_data: 'docs:list' }],
          [{ text: '🔍 Search Documents', callback_data: 'docs:search' }],
          [{ text: '📊 Document Summary', callback_data: 'docs:summary' }],
          [{ text: '🔙 Back to Menu', callback_data: 'menu:main' }],
        ],
      );
      break;
    case 'create_docs':
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '📝 <b>Create Documents</b>\n\nDescribe the document you want to create.',
        [
          [{ text: '📄 PDF Report', callback_data: 'create:pdf' }],
          [{ text: '📝 Word Document', callback_data: 'create:docx' }],
          [{ text: '📊 Excel Workbook', callback_data: 'create:xlsx' }],
          [{ text: '📋 CSV Export', callback_data: 'create:csv' }],
          [{ text: '🔙 Back to Menu', callback_data: 'menu:main' }],
        ],
      );
      break;
    case 'read_db':
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '📊 <b>Read Database</b>\n\nAsk me anything about your data in natural language.\n\nExample: "Show total registered customers"\n\nType your question:');
      break;
    case 'write_db':
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '✏️ <b>Write & Update Database</b>\n\nSelect an action:',
        [
          [{ text: '➕ Create Customer', callback_data: 'write:create_customer' }],
          [{ text: '✏️ Update Customer', callback_data: 'write:update_customer' }],
          [{ text: '📋 Register Complaint', callback_data: 'write:complaint' }],
          [{ text: '💳 Add Payment', callback_data: 'write:payment' }],
          [{ text: '✅ Update Invoice', callback_data: 'write:invoice' }],
          [{ text: '🔙 Back to Menu', callback_data: 'menu:main' }],
        ],
      );
      break;
    case 'excel':
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '📈 <b>Excel & Reports</b>\n\nDescribe the report you want to generate.\n\nExample: "Monthly sales report for January"\n\nType your request:');
      break;
    case 'translate':
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '🌐 <b>Translation</b>\n\nSelect target language:',
        [
          [{ text: '🇬🇧 English', callback_data: 'translate:eng' }],
          [{ text: '🇪🇹 Amharic', callback_data: 'translate:amh' }],
          [{ text: '🇪🇹 Afaan Oromoo', callback_data: 'translate:orm' }],
          [{ text: '🇪🇹 Tigrinya', callback_data: 'translate:tir' }],
          [{ text: '🔙 Back to Menu', callback_data: 'menu:main' }],
        ],
      );
      break;
    case 'voice':
      // Check if STT provider is configured for this org
      try {
        const { resolveSttProvider } = await import('./stt.js');
        const configuredProvider = await resolveSttProvider(ctx.orgId);
        if (!configuredProvider) {
          await sendTelegramText(ctx.botToken, ctx.chatId,
            '🎤 <b>Voice Message</b>\n\nNo STT provider configured.\n\nConfigure a speech recognition provider in organization settings first.\n\nSend /help for guidance, or type a text message instead.');
        } else {
          await sendTelegramText(ctx.botToken, ctx.chatId,
            '🎤 <b>Voice Message</b>\n\nSend a voice message and I will transcribe it using the configured STT provider.\n\nSupported formats: OGG, MP3, WAV, WebM\n\nSupported languages: English, Amharic, Afaan Oromoo, Tigrinya\n\nMaximum duration: 5 minutes\nMaximum file size: 25MB\n\nYou can also type a text message instead.');
        }
      } catch (error) {
        await sendTelegramText(ctx.botToken, ctx.chatId, `Error checking STT configuration: ${(error as Error).message}`);
      }
      break;
    case 'search':
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '🔎 <b>Search & Analyze</b>\n\nWhat would you like to search for?\n\nType your search query:');
      break;
    case 'automations':
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '⚙️ <b>Automations</b>',
        [
          [{ text: '📋 List Workflows', callback_data: 'auto:list' }],
          [{ text: '▶️ Trigger Workflow', callback_data: 'auto:trigger' }],
          [{ text: '📊 Execution Status', callback_data: 'auto:status' }],
          [{ text: '🔙 Back to Menu', callback_data: 'menu:main' }],
        ],
      );
      break;
    case 'approvals':
      await handleApprovals(ctx);
      break;
    case 'history':
      await handleActivityHistory(ctx);
      break;
    case 'help':
      await sendTelegramText(ctx.botToken, ctx.chatId,
        `❓ <b>Help & Settings</b>\n\n${BRAND.name} Telegram Bot\n\nCommands:\n/start - Show main menu\n/help - Show this help\n/cancel - Cancel current operation\n\nFor support, contact your organization administrator.`);
      break;
    default:
      await sendTelegramText(ctx.botToken, ctx.chatId, 'Unknown option. Use /start to see the menu.');
  }
}

/** Handle approvals submenu. */
async function handleApprovals(ctx: TelegramBotContext): Promise<void> {
  try {
    const approvals = await withTenant({ orgId: ctx.orgId }, async (q) => {
      const { rows } = await q.query(
        `SELECT te.id, te.tool_key, te.arguments, te.created_at
         FROM tool_executions te
         WHERE te.org_id = $1 AND te.status = 'pending_approval'
         ORDER BY te.created_at DESC LIMIT 10`,
        [ctx.orgId],
      );
      return rows;
    });

    if (!approvals.length) {
      await sendTelegramText(ctx.botToken, ctx.chatId, '✅ No pending approvals.');
      await handleMenuCallback(ctx, 'main');
      return;
    }

    const text = `✅ <b>Pending Approvals (${approvals.length})</b>\n\n` +
      approvals.map((a: any, i: number) =>
        `${i + 1}. ${a.tool_key}\n   ${JSON.stringify(a.arguments).slice(0, 100)}\n   ${new Date(a.created_at).toLocaleString()}`
      ).join('\n\n');

    const keyboard = approvals.map((a: any) => [
      { text: `✅ Approve ${a.tool_key}`, callback_data: `approve:${a.id}` },
      { text: `❌ Reject`, callback_data: `reject:${a.id}` },
    ]);
    keyboard.push([{ text: '🔙 Back to Menu', callback_data: 'menu:main' }]);

    await sendTelegramMenu(ctx.botToken, ctx.chatId, text, keyboard);
  } catch (error) {
    await sendTelegramText(ctx.botToken, ctx.chatId, `Error loading approvals: ${(error as Error).message}`);
  }
}

/** Handle activity history submenu. */
async function handleActivityHistory(ctx: TelegramBotContext): Promise<void> {
  try {
    const logs = await withTenant({ orgId: ctx.orgId }, async (q) => {
      const { rows } = await q.query(
        `SELECT te.tool_key, te.status, te.created_at, a.name AS agent_name
         FROM tool_executions te LEFT JOIN agents a ON a.id = te.agent_id
         WHERE te.org_id = $1 ORDER BY te.created_at DESC LIMIT 15`,
        [ctx.orgId],
      );
      return rows;
    });

    if (!logs.length) {
      await sendTelegramText(ctx.botToken, ctx.chatId, '📋 No recent activity.');
      await handleMenuCallback(ctx, 'main');
      return;
    }

    const text = `📋 <b>Recent Activity</b>\n\n` +
      logs.map((l: any) =>
        `• ${l.tool_key} — ${l.status}\n  ${l.agent_name ?? 'Agent'} · ${new Date(l.created_at).toLocaleString()}`
      ).join('\n');

    await sendTelegramMenu(ctx.botToken, ctx.chatId, text, buildBackKeyboard());
  } catch (error) {
    await sendTelegramText(ctx.botToken, ctx.chatId, `Error loading history: ${(error as Error).message}`);
  }
}

/** Handle a callback query from Telegram. */
export async function handleCallbackQuery(
  ctx: TelegramBotContext,
  callbackQueryId: string,
  data: string,
): Promise<void> {
  await answerCallbackQuery(ctx.botToken, callbackQueryId);

  const [prefix, ...rest] = data.split(':');
  const action = rest.join(':');

  switch (prefix) {
    case 'menu':
      await handleMenuCallback(ctx, action);
      break;
    case 'approve':
      await handleApprovalAction(ctx, action, true);
      break;
    case 'reject':
      await handleApprovalAction(ctx, action, false);
      break;
    case 'ocr':
      await handleOcrAction(ctx, action);
      break;
    case 'docs':
      await handleDocsAction(ctx, action);
      break;
    case 'create':
      await handleCreateAction(ctx, action);
      break;
    case 'write':
      await handleWriteAction(ctx, action);
      break;
    case 'translate':
      await handleTranslateAction(ctx, action);
      break;
    case 'auto':
      await handleAutomationAction(ctx, action);
      break;
    default:
      await sendTelegramText(ctx.botToken, ctx.chatId, 'Unknown action. Use /start for the menu.');
  }
}

/** Handle approval approve/reject. */
async function handleApprovalAction(ctx: TelegramBotContext, executionId: string, approved: boolean): Promise<void> {
  try {
    const { resumeAfterApproval } = await import('./chat.js');
    const result = await resumeAfterApproval(ctx.orgId, executionId, approved, null);
    await sendTelegramText(ctx.botToken, ctx.chatId,
      approved ? `✅ Approved: ${result.message}` : `❌ Rejected: ${result.message}`,
    );
    await handleApprovals(ctx);
  } catch (error) {
    await sendTelegramText(ctx.botToken, ctx.chatId, `Error: ${(error as Error).message}`);
  }
}

/** Handle OCR actions. */
async function handleOcrAction(ctx: TelegramBotContext, action: string): Promise<void> {
  switch (action) {
    case 'photo':
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '📸 Send a photo and I will extract the text using OCR.\n\nSupported: JPG, PNG, WEBP, TIFF');
      break;
    case 'document':
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '📄 Send a document (PDF, image) and I will extract the text.');
      break;
    case 'lang': {
      // Only languages whose traineddata is installed are offered. Afaan Oromoo
      // has no Tesseract model, so it is never shown as an OCR language.
      const installed = availableOcrLanguages();
      if (!installed.length) {
        await sendTelegramText(ctx.botToken, ctx.chatId, 'No OCR language model is installed on this server.');
        break;
      }
      const labels: Record<string, string> = { eng: 'English', amh: 'Amharic', tir: 'Tigrinya' };
      await sendTelegramMenu(ctx.botToken, ctx.chatId,
        '🌍 Select OCR language:',
        [
          [{ text: 'Auto Detect', callback_data: 'ocr:lang:auto' }],
          ...installed.map((code) => [{ text: labels[code] ?? code, callback_data: `ocr:lang:${code}` }]),
          [{ text: '🔙 Back', callback_data: 'menu:ocr' }],
        ],
      );
      break;
    }
    default:
      if (action.startsWith('lang:')) {
        const lang = action.split(':')[1];
        const installed = availableOcrLanguages();
        if (lang !== 'auto' && !installed.includes(lang as any)) {
          await sendTelegramText(ctx.botToken, ctx.chatId,
            `⚠️ No OCR model is installed for "${lang}". Available: ${installed.join(', ') || 'none'}.`);
          break;
        }
        await sendTelegramText(ctx.botToken, ctx.chatId, `Language set to: ${lang}. Send a photo or document to scan.`);
      } else {
        await sendTelegramText(ctx.botToken, ctx.chatId, 'Unknown OCR action.');
      }
  }
}

/** Handle document actions. */
async function handleDocsAction(ctx: TelegramBotContext, action: string): Promise<void> {
  switch (action) {
    case 'list':
      try {
        const docs = await withTenant({ orgId: ctx.orgId }, async (q) => {
          const { rows } = await q.query(
            `SELECT id, name, mime_type, created_at FROM documents WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`,
            [ctx.orgId],
          );
          return rows;
        });
        if (!docs.length) {
          await sendTelegramText(ctx.botToken, ctx.chatId, 'No documents found.');
        } else {
          const text = `📁 <b>Documents (${docs.length})</b>\n\n` +
            docs.map((d: any, i: number) => `${i + 1}. ${d.name} (${d.mime_type})`).join('\n');
          await sendTelegramMenu(ctx.botToken, ctx.chatId, text, buildBackKeyboard());
        }
      } catch (error) {
        await sendTelegramText(ctx.botToken, ctx.chatId, `Error: ${(error as Error).message}`);
      }
      break;
    case 'search':
      await sendTelegramText(ctx.botToken, ctx.chatId, '🔍 Type a search term to find documents:');
      break;
    case 'summary':
      await sendTelegramText(ctx.botToken, ctx.chatId, '📊 Send a document ID or name to get a summary:');
      break;
    default:
      await sendTelegramText(ctx.botToken, ctx.chatId, 'Unknown document action.');
  }
}

/** Handle document creation actions. */
async function handleCreateAction(ctx: TelegramBotContext, action: string): Promise<void> {
  const typeMap: Record<string, string> = {
    pdf: 'PDF report',
    docx: 'Word document',
    xlsx: 'Excel workbook',
    csv: 'CSV export',
  };
  const typeName = typeMap[action] ?? action;
  await sendTelegramText(ctx.botToken, ctx.chatId,
    `📝 <b>Create ${typeName}</b>\n\nDescribe what you want in natural language.\n\nExample: "Monthly sales report for January 2026"\n\nType your request:`);
}

/** Handle write/update actions. */
async function handleWriteAction(ctx: TelegramBotContext, action: string): Promise<void> {
  const prompts: Record<string, string> = {
    create_customer: '➕ <b>Create Customer</b>\n\nProvide: name, email, phone, address\n\nExample: "Create customer John Doe, email john@example.com, phone +1234567890"',
    update_customer: '✏️ <b>Update Customer</b>\n\nProvide: customer ID or name, and the fields to update.',
    complaint: '📋 <b>Register Complaint</b>\n\nDescribe the complaint with customer name/ID and details.',
    payment: '💳 <b>Add Payment</b>\n\nProvide: invoice ID, amount, payment method.',
    invoice: '✅ <b>Update Invoice</b>\n\nProvide: invoice ID and new status.',
  };
  await sendTelegramText(ctx.botToken, ctx.chatId, prompts[action] ?? 'Unknown write action.');
}

/** Handle translation actions. */
async function handleTranslateAction(ctx: TelegramBotContext, action: string): Promise<void> {
  const langs: Record<string, string> = { eng: 'English', amh: 'Amharic', orm: 'Afaan Oromoo', tir: 'Tigrinya' };
  await sendTelegramText(ctx.botToken, ctx.chatId,
    `🌐 Target language set to: ${langs[action] ?? action}\n\nNow send the text or document you want to translate.`);
}

/** Handle automation actions. */
async function handleAutomationAction(ctx: TelegramBotContext, action: string): Promise<void> {
  switch (action) {
    case 'list':
      try {
        const workflows = await withTenant({ orgId: ctx.orgId }, async (q) => {
          const { rows } = await q.query(
            `SELECT id, name, is_enabled, created_at FROM workflows WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`,
            [ctx.orgId],
          );
          return rows;
        });
        if (!workflows.length) {
          await sendTelegramText(ctx.botToken, ctx.chatId, 'No workflows found.');
        } else {
          const text = `⚙️ <b>Workflows (${workflows.length})</b>\n\n` +
            workflows.map((w: any) => `• ${w.name} ${w.is_enabled ? '✅' : '⏸️'}`).join('\n');
          await sendTelegramMenu(ctx.botToken, ctx.chatId, text, buildBackKeyboard());
        }
      } catch (error) {
        await sendTelegramText(ctx.botToken, ctx.chatId, `Error: ${(error as Error).message}`);
      }
      break;
    case 'trigger':
      await sendTelegramText(ctx.botToken, ctx.chatId, '▶️ Provide a workflow name or ID to trigger:');
      break;
    case 'status':
      await sendTelegramText(ctx.botToken, ctx.chatId, '📊 Provide a job ID to check status:');
      break;
    default:
      await sendTelegramText(ctx.botToken, ctx.chatId, 'Unknown automation action.');
  }
}

/** Process a text message through the agent (for natural language queries). */
export async function processTextThroughAgent(ctx: TelegramBotContext, text: string): Promise<void> {
  try {
    const conversationId = await resolveExternalConversation(ctx.orgId, ctx.agentId, 'telegram', ctx.chatId, 'Telegram chat');
    const { text: reply } = await runAgentTurn({
      orgId: ctx.orgId,
      agentId: ctx.agentId,
      conversationId,
      userId: ctx.userId,
      channel: 'telegram',
      userMessage: text,
    });
    await sendTelegramText(ctx.botToken, ctx.chatId, reply || 'I could not produce a reply.');
  } catch (error) {
    await sendTelegramText(ctx.botToken, ctx.chatId, `Error: ${(error as Error).message}`);
  }
}

/** Process a voice message. 
 *  STT Flow: Voice → Download → STT Transcription → Agent → Text Response
 *  No TTS is used. Voice answers are always text-only. */
export async function processVoiceMessage(ctx: TelegramBotContext, fileId: string, duration?: number): Promise<void> {
  try {
    // Effective limits come from the tested, active voice_processing configuration.
    const limits = await resolveVoiceProcessingLimits(ctx.orgId);
    if (duration && duration > limits.maxDurationSeconds) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        `❌ <b>Audio too long</b>\n\nThe voice message exceeds the configured limit of ${limits.maxDurationSeconds} seconds.\n\nPlease send a shorter recording.`);
      return;
    }

    // Step 1: Download the voice file from Telegram
    const fileInfo = await requestJson(`${telegramApiBase()}/bot${ctx.botToken}/getFile`, {
      method: 'POST',
      body: { file_id: fileId },
      timeoutMs: 15000,
    });
    if (!fileInfo.ok || !fileInfo.data?.ok) throw new Error(fileInfo.data?.description ?? 'Failed to get file info');

    const filePath = fileInfo.data?.result?.file_path;
    if (!filePath) throw new Error('File path not found');

    const response = await fetch(`${telegramApiBase()}/file/bot${ctx.botToken}/${filePath}`);
    if (!response.ok) throw new Error('Failed to download voice file');

    const arrayBuffer = await response.arrayBuffer();
    const audioBuffer = Buffer.from(arrayBuffer);
    const mimeType = response.headers.get('content-type') ?? 'audio/ogg';

    // Step 2: Validate audio format and size
    if (!validateAudioFormat(mimeType)) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '❌ <b>Unsupported audio format</b>\n\nThe audio format is not supported. Please send a voice message in OGG, MP3, WAV, or WebM format.');
      return;
    }

    if (audioBuffer.length > limits.maxAudioBytes) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        `❌ <b>Audio too large</b>\n\nThe voice message exceeds the configured limit of ${limits.maxAudioMb}MB. Please send a shorter recording.`);
      return;
    }

    // Step 3: Check for empty audio
    if (audioBuffer.length < 1000) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '❌ <b>Empty audio</b>\n\nThe voice message appears to be empty. Please try again.');
      return;
    }

    // Step 4: Check STT provider configuration (universal provider first, then legacy)
    const { resolveSttProvider, transcribeForOrg } = await import('./stt.js');
    const provider = await resolveSttProvider(ctx.orgId);

    if (!provider) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        '⚠️ <b>No STT provider configured</b>\n\nVoice transcription is not available.\n\nPlease configure a speech recognition provider in your organization settings.\n\nYour voice message has been received but not processed.\n\nYou can:\n- Send a text message instead\n- Configure an STT provider in organization settings\n- Use the menu option "Help & Settings" for guidance');
      return;
    }

    // Step 5: Use the resolved provider
    await sendTelegramText(ctx.botToken, ctx.chatId,
      '🎤 <b>Voice Message Received</b>\n\nProcessing your voice message...\n\nTranscribing your message...');

    // Step 6: Transcribe using STT
    const result = await transcribeForOrg(ctx.orgId, audioBuffer, mimeType, provider.id, undefined, duration);

    // Step 7: Send the transcription to the agent
    await sendTelegramText(ctx.botToken, ctx.chatId,
      '🎤 <b>Voice Message Received</b>\n\nPreparing your answer...\n\nAsking AI agent...');

    // Step 8: Process through the AI agent
    try {
      const conversationId = await resolveExternalConversation(ctx.orgId, ctx.agentId, 'telegram', ctx.chatId, 'Telegram chat');
      const { text: reply } = await runAgentTurn({
        orgId: ctx.orgId,
        agentId: ctx.agentId,
        conversationId,
        userId: ctx.userId,
        channel: 'telegram',
        userMessage: result.text,
      });

      await sendTelegramText(ctx.botToken, ctx.chatId, reply || 'I could not produce a reply.');
    } catch (agentError) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        `❌ <b>AI processing error</b>\n\nYour voice was transcribed, but there was an error processing your request.\n\n${(agentError as Error).message}\n\nPlease try again with a text message, or contact your organization administrator.`);
    }
  } catch (error) {
    logger.error('processVoiceMessage error:', { message: (error as Error).message });
    const errorMessage = (error as Error).message;
    // Don't send multiple status messages - just report the error
    if (ctx.chatId) {
      await sendTelegramText(ctx.botToken, ctx.chatId,
        `❌ <b>Voice processing error</b>\n\nAn error occurred while processing your voice message.\n\n${errorMessage}\n\nPlease try again with a text message, or contact your organization administrator.`);
    }
  }
}

/** Process status messages for voice processing - intermediate steps. */
export async function sendVoiceProcessingStatus(ctx: TelegramBotContext, step: 'receive' | 'transcribing' | 'agent'): Promise<void> {
  const statuses: Record<'receive' | 'transcribing' | 'agent', string> = {
    receive: '🎤 <b>Voice Message Received</b>\n\nProcessing your voice message...',
    transcribing: '🎤 <b>Transcribing</b>\n\nConverting audio to text...',
    agent: '🤖 <b>Processing</b>\n\nAsking AI agent...',
  };
  await sendTelegramText(ctx.botToken, ctx.chatId, statuses[step]);
}

// Telegram webhook integration - route voice updates
export async function handleTelegramVoiceUpdate(
  ctx: TelegramBotContext,
  update: any,
): Promise<void> {
  const message = update?.message ?? update?.edited_message;
  if (!message) return;

  const voice = message?.voice ?? message?.audio;
  if (!voice) return;

  await processVoiceMessage(ctx, voice.file_id, voice.duration);
}

/** Process a voice note (longer audio). */
export async function processVoiceNote(ctx: TelegramBotContext, fileId: string): Promise<void> {
  try {
    // Similar to voice but with different handling for voice notes
    await processVoiceMessage(ctx, fileId);
  } catch (error) {
    logger.error('processVoiceNote error:', { message: (error as Error).message });
  }
}

/** Helper to determine if an update contains a voice message. */
export function isVoiceUpdate(update: any): boolean {
  const message = update?.message ?? update?.edited_message;
  return !!(message?.voice || message?.audio);
}

/** Helper to determine if an update contains a text message. */
export function isTextUpdate(update: any): boolean {
  const message = update?.message ?? update?.edited_message;
  return !!(message?.text);
}
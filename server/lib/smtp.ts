import net from 'node:net';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  fromAddress: string;
  fromName?: string;
}

interface SmtpConnection {
  socket: net.Socket | tls.TLSSocket;
  buffer: string;
  waiters: { resolve: (line: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[];
  closed: boolean;
}

function attach(conn: SmtpConnection, socket: net.Socket | tls.TLSSocket) {
  conn.socket = socket;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    conn.buffer += chunk;
    let index = conn.buffer.indexOf('\n');
    while (index >= 0) {
      const raw = conn.buffer.slice(0, index).replace(/\r$/, '');
      conn.buffer = conn.buffer.slice(index + 1);
      // Multi-line replies have a dash after the code; the final line has a space.
      if (/^\d{3}-/.test(raw)) {
        index = conn.buffer.indexOf('\n');
        continue;
      }
      const waiter = conn.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(raw);
      }
      index = conn.buffer.indexOf('\n');
    }
  });
  const fail = (error: Error) => {
    conn.closed = true;
    while (conn.waiters.length) {
      const waiter = conn.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  socket.on('error', (error) => fail(error));
  socket.on('close', () => {
    if (!conn.closed) fail(new Error('SMTP server closed the connection'));
  });
}

function readReply(conn: SmtpConnection, timeoutMs = 15000): Promise<string> {
  if (conn.closed) return Promise.reject(new Error('SMTP connection is closed'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = conn.waiters.findIndex((item) => item.timer === timer);
      if (index >= 0) conn.waiters.splice(index, 1);
      reject(new Error(`SMTP server did not reply within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    conn.waiters.push({ resolve, reject, timer });
  });
}

async function command(conn: SmtpConnection, line: string, expect: number[], label = line.split(' ')[0]): Promise<string> {
  conn.socket.write(`${line}\r\n`);
  const reply = await readReply(conn);
  const code = Number(reply.slice(0, 3));
  if (!expect.includes(code)) {
    throw new Error(`SMTP ${label} failed (${reply.slice(0, 200)})`);
  }
  return reply;
}

function connectSocket(config: SmtpConfig): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('SMTP connection timed out'));
    }, 15000);
    const readyEvent = config.secure ? 'secureConnect' : 'connect';
    socket.once(readyEvent, () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`SMTP connection failed: ${error.message}`));
    });
  });
}

async function openAuthenticated(config: SmtpConfig): Promise<SmtpConnection> {
  if (!config.host) throw new Error('SMTP host is required');
  const initial = await connectSocket(config);
  const conn: SmtpConnection = { socket: initial, buffer: '', waiters: [], closed: false };
  attach(conn, initial);
  const greeting = await readReply(conn);
  if (!greeting.startsWith('220')) throw new Error(`SMTP greeting rejected: ${greeting.slice(0, 200)}`);
  const ehlo = await command(conn, 'EHLO lumo.local', [250]);
  const supportsStartTls = /STARTTLS/i.test(ehlo);
  let secure = config.secure;
  if (!secure && supportsStartTls) {
    await command(conn, 'STARTTLS', [220]);
    const current = conn.socket;
    await new Promise<void>((resolve, reject) => {
      const upgraded = tls.connect({ socket: current as net.Socket, servername: config.host }, () => resolve());
      upgraded.once('error', reject);
      attach(conn, upgraded);
    });
    secure = true;
    await command(conn, 'EHLO lumo.local', [250]);
  }
  if (config.user) {
    const authLine = await command(conn, 'AUTH LOGIN', [334]);
    if (!authLine.startsWith('334')) throw new Error('SMTP AUTH LOGIN was not accepted');
    await command(conn, Buffer.from(config.user, 'utf8').toString('base64'), [334], 'AUTH username');
    await command(conn, Buffer.from(config.password ?? '', 'utf8').toString('base64'), [235], 'AUTH password');
  }
  return conn;
}

function close(conn: SmtpConnection) {
  try {
    conn.socket.write('QUIT\r\n');
  } catch {
    /* already closed */
  }
  conn.closed = true;
  conn.socket.end();
  setTimeout(() => conn.socket.destroy(), 200).unref?.();
}

export async function testSmtpConnection(config: SmtpConfig): Promise<string> {
  const conn = await openAuthenticated(config);
  try {
    return `SMTP login succeeded at ${config.host}:${config.port}. No email was sent.`;
  } finally {
    close(conn);
  }
}

function dotStuff(body: string): string {
  return body
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

export async function sendSmtpMail(
  config: SmtpConfig,
  message: { to: string; subject: string; html: string; text?: string },
): Promise<{ messageId: string }> {
  const conn = await openAuthenticated(config);
  try {
    if (!config.fromAddress) throw new Error('A from address is required to send email');
    await command(conn, `MAIL FROM:<${config.fromAddress}>`, [250]);
    await command(conn, `RCPT TO:<${message.to}>`, [250, 251]);
    await command(conn, 'DATA', [354]);
    const messageId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@${config.fromAddress.split('@')[1] ?? 'lumo.local'}>`;
    const from = config.fromName ? `"${config.fromName.replace(/"/g, '')}" <${config.fromAddress}>` : `<${config.fromAddress}>`;
    const body = [
      `From: ${from}`,
      `To: <${message.to}>`,
      `Subject: ${message.subject.replace(/[\r\n]/g, ' ')}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      dotStuff(message.html),
    ].join('\r\n');
    await command(conn, `${body}\r\n.`, [250], 'DATA body');
    return { messageId };
  } finally {
    close(conn);
  }
}

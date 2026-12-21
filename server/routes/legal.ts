import { Router } from 'express';

const EFFECTIVE_DATE = 'December 20, 2026';
const CONTACT_EMAIL = 'amanfikadu7@gmail.com';
const SITE_URL = 'https://agents.creovatehq.com';

function legalShell(input: { title: string; description: string; path: string; body: string }): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="description" content="${input.description}" />
    <meta name="theme-color" content="#ffffff" />
    <link rel="canonical" href="${SITE_URL}${input.path}" />
    <title>${input.title} · Lumo</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8f8f6;
        --surface: #ffffff;
        --text: #171817;
        --muted: #5d625d;
        --line: #e3e5e1;
        --accent: #1d5c45;
        --accent-soft: #eef5f1;
        --code: #f1f2ef;
        --font: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0c0d0c;
          --surface: #141614;
          --text: #eef0ec;
          --muted: #a3aaa3;
          --line: #282c28;
          --accent: #8fd9b8;
          --accent-soft: #14251d;
          --code: #1c1f1c;
        }
      }
      * { box-sizing: border-box; }
      html { -webkit-text-size-adjust: 100%; }
      body {
        margin: 0;
        background: var(--bg);
        color: var(--text);
        font-family: var(--font);
        font-size: 16px;
        line-height: 1.65;
      }
      a { color: var(--accent); text-underline-offset: 2px; }
      a:hover { text-decoration-thickness: 2px; }
      .wrap { width: 100%; max-width: 980px; margin: 0 auto; padding: 0 22px; }
      header {
        border-bottom: 1px solid var(--line);
        background: var(--surface);
      }
      .header-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        min-height: 64px;
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 9px;
        color: var(--text);
        font-size: 18px;
        font-weight: 700;
        letter-spacing: -0.02em;
        text-decoration: none;
      }
      .brand-mark {
        display: inline-grid;
        place-items: center;
        width: 28px;
        height: 28px;
        border-radius: 8px;
        background: var(--accent);
        color: var(--surface);
        font-size: 14px;
        font-weight: 800;
      }
      nav { display: flex; flex-wrap: wrap; align-items: center; gap: 18px; font-size: 14px; }
      nav a { color: var(--muted); text-decoration: none; }
      nav a:hover, nav a[aria-current="page"] { color: var(--text); }
      main { padding: 44px 0 64px; }
      .eyebrow {
        margin: 0 0 8px;
        color: var(--accent);
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.12em;
        text-transform: uppercase;
      }
      h1 {
        margin: 0;
        font-size: clamp(32px, 5vw, 46px);
        font-weight: 700;
        letter-spacing: -0.035em;
        line-height: 1.1;
      }
      .effective { margin: 12px 0 0; color: var(--muted); font-size: 14px; }
      .lede { max-width: 760px; margin: 22px 0 0; color: var(--muted); font-size: 17px; }
      .toc {
        margin: 28px 0 0;
        padding: 18px 20px;
        border: 1px solid var(--line);
        border-radius: 14px;
        background: var(--surface);
      }
      .toc p { margin: 0 0 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
      .toc ol { margin: 0; padding-left: 20px; columns: 2; column-gap: 36px; font-size: 14px; }
      .toc li { break-inside: avoid; margin: 3px 0; }
      section { margin-top: 38px; }
      h2 {
        margin: 0 0 12px;
        font-size: 22px;
        letter-spacing: -0.02em;
        line-height: 1.25;
      }
      h3 { margin: 22px 0 8px; font-size: 16px; line-height: 1.35; }
      p { margin: 0 0 12px; }
      ul, ol { margin: 0 0 14px; padding-left: 22px; }
      li { margin: 5px 0; }
      .callout {
        margin: 16px 0;
        padding: 18px 20px;
        border: 1px solid var(--line);
        border-left: 4px solid var(--accent);
        border-radius: 12px;
        background: var(--accent-soft);
      }
      .callout h3 { margin-top: 0; }
      .callout p:last-child { margin-bottom: 0; }
      .table-wrap { overflow-x: auto; margin: 14px 0; }
      table { width: 100%; border-collapse: collapse; font-size: 14px; background: var(--surface); }
      th, td { padding: 10px 12px; border: 1px solid var(--line); text-align: left; vertical-align: top; }
      th { background: var(--accent-soft); font-weight: 600; }
      code {
        padding: 2px 6px;
        border-radius: 6px;
        background: var(--code);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.88em;
        overflow-wrap: anywhere;
      }
      .contact {
        padding: 18px 20px;
        border: 1px solid var(--line);
        border-radius: 12px;
        background: var(--surface);
      }
      footer {
        border-top: 1px solid var(--line);
        padding: 26px 0 38px;
        color: var(--muted);
        font-size: 13px;
      }
      .footer-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
      .footer-links { display: flex; flex-wrap: wrap; gap: 16px; }
      @media (max-width: 640px) {
        .toc ol { columns: 1; }
        main { padding-top: 30px; }
      }
    </style>
  </head>
  <body>
    <header>
      <div class="wrap header-row">
        <a class="brand" href="/"><span class="brand-mark" aria-hidden="true">L</span>Lumo</a>
        <nav aria-label="Legal pages">
          <a href="/">Home</a>
          <a href="/login">Sign in</a>
          <a href="/privacy"${input.path === '/privacy' ? ' aria-current="page"' : ''}>Privacy Policy</a>
          <a href="/terms"${input.path === '/terms' ? ' aria-current="page"' : ''}>Terms of Service</a>
        </nav>
      </div>
    </header>
    <main>
      <div class="wrap">
        ${input.body}
      </div>
    </main>
    <footer>
      <div class="wrap footer-row">
        <span>© ${new Date().getUTCFullYear()} Lumo. All rights reserved.</span>
        <span class="footer-links">
          <a href="/privacy">Privacy Policy</a>
          <a href="/terms">Terms of Service</a>
          <a href="/login">Sign in</a>
        </span>
      </div>
    </footer>
  </body>
</html>`;
}

const privacyBody = `
<p class="eyebrow">Legal</p>
<h1>Privacy Policy</h1>
<p class="effective">Effective date: ${EFFECTIVE_DATE}</p>
<p class="lede">This Privacy Policy explains how Lumo ("Lumo", "we", "us" or "our") collects, uses, stores and protects information when you use the Lumo service at <a href="${SITE_URL}">${SITE_URL}</a> and related features, including the Google Workspace integration for Google Sheets and Google Drive.</p>

<div class="toc">
  <p>On this page</p>
  <ol>
    <li><a href="#information-we-collect">Information we collect</a></li>
    <li><a href="#google-user-data">Google user data</a></li>
    <li><a href="#limited-use">Limited Use disclosure</a></li>
    <li><a href="#cookies">Cookies and local storage</a></li>
    <li><a href="#sharing">How we share information</a></li>
    <li><a href="#retention">Retention and deletion</a></li>
    <li><a href="#security">How we protect information</a></li>
    <li><a href="#your-choices">Your choices and rights</a></li>
    <li><a href="#third-parties">Third-party services</a></li>
    <li><a href="#changes">Changes to this policy</a></li>
    <li><a href="#contact">Contact us</a></li>
  </ol>
</div>

<section id="information-we-collect">
  <h2>1. Information we collect</h2>
  <p>We collect information you provide, information created when you use Lumo, and information you authorize us to receive from third-party services.</p>
  <ul>
    <li><strong>Account information:</strong> your name, email address, password (stored as a one-way hash), session and security tokens, multi-factor authentication details if you enable them, and workspace membership information.</li>
    <li><strong>Workspace content:</strong> agents, instructions, prompts, knowledge base documents, conversations, tool settings, integration configuration, uploaded files and other content you add to a workspace.</li>
    <li><strong>Google user data:</strong> the Google account information and Google Sheets and Drive data you authorize us to access when you connect a Google account. See section 2 below.</li>
    <li><strong>Usage and technical information:</strong> request logs, IP address, browser and device information, timestamps, feature usage, error diagnostics and security events needed to operate and protect the service.</li>
    <li><strong>Billing information:</strong> plan and subscription details. Payment card data is handled by our payment provider; we do not store full card numbers.</li>
    <li><strong>Communications:</strong> messages you send to us for support, feedback or legal requests.</li>
  </ul>
</section>

<section id="google-user-data">
  <h2>2. Google user data and the Google Workspace integration</h2>
  <p>Lumo lets a workspace connect its own Google account so its users and AI agents can work with Google Sheets and Google Drive. We receive Google user data only after a user signs in to Google and grants permission on Google's consent screen.</p>
  <h3>What Google user data we access</h3>
  <div class="table-wrap">
    <table>
      <thead>
        <tr><th>Google OAuth scope</th><th>Data we access</th><th>Why we access it</th></tr>
      </thead>
      <tbody>
        <tr>
          <td><code>openid</code>, <code>email</code></td>
          <td>Your Google account identifier, email address and basic profile information.</td>
          <td>To identify the connected Google account, show its email label in Lumo, and send it to Google when making API calls on your behalf.</td>
        </tr>
        <tr>
          <td><code>https://www.googleapis.com/auth/spreadsheets</code></td>
          <td>Google Sheets spreadsheets, worksheets, cell values and spreadsheet properties you can access.</td>
          <td>To let you and your agents list, search, create, read, update, append to, format, sort, copy, rename or delete spreadsheets and ranges that you request.</td>
        </tr>
        <tr>
          <td><code>https://www.googleapis.com/auth/drive</code></td>
          <td>Google Drive files, folders, file metadata, and sharing permissions you can access.</td>
          <td>To let you and your agents browse, search, upload, download, copy, create folders in, move, rename, share or delete Drive items that you request, and to locate Google Sheets files.</td>
        </tr>
      </tbody>
    </table>
  </div>
  <h3>How we use Google user data</h3>
  <p>We use Google user data only to provide, secure and support the features you request in Lumo. This includes:</p>
  <ul>
    <li>Showing the connected Google account and its connection status inside your workspace.</li>
    <li>Running Google Sheets and Google Drive actions that you or your agents request through Lumo's interface, tools, workflows or API.</li>
    <li>Refreshing OAuth access tokens so the connection keeps working, and recording connection tests, sync times and errors for your workspace.</li>
    <li>Protecting the service against abuse, investigating security incidents and meeting legal obligations.</li>
  </ul>
  <p>We do <strong>not</strong> sell Google user data. We do <strong>not</strong> use Google user data for advertising, behavioral profiling, or any purpose unrelated to the Lumo features you request. We do <strong>not</strong> use Google user data to train general AI models or share it with other customers or workspaces. Each workspace's Google connection is isolated to that workspace.</p>
  <h3>Your consent and control</h3>
  <ul>
    <li>You grant access through Google's OAuth consent screen. You can decline or cancel at any time.</li>
    <li>You can disconnect a Google account in Lumo at <strong>Integrations → Google Workspace → Disconnect</strong>. Disconnecting revokes the token at Google and removes the connection from Lumo.</li>
    <li>You can also review or revoke Lumo's access at any time in your <a href="https://myaccount.google.com/permissions" rel="noopener noreferrer" target="_blank">Google Account permissions</a>.</li>
    <li>You can choose which connected Google account an agent may use, or disable Google Workspace access for an agent, in Lumo's integration settings.</li>
  </ul>
  <h3>Storage, sharing and retention of Google user data</h3>
  <ul>
    <li><strong>Storage:</strong> OAuth access and refresh tokens are encrypted at rest with AES-256-GCM using a server-side master key and stored in our PostgreSQL database. The browser only receives a masked hint, never the raw tokens.</li>
    <li><strong>Use inside a request:</strong> Google user data is sent to Google's APIs to carry out your requested action. Results, logs and tool outputs are stored in your workspace as needed to show the result and keep an audit trail.</li>
    <li><strong>Sharing:</strong> We do not sell or rent Google user data. We share it only with service providers that host and operate Lumo (such as our cloud host and database provider) under confidentiality and security obligations, when you direct us to send it through an agent tool you enabled, or when required by law, regulation or valid legal process. We do not allow humans to read Google user data unless you give permission, it is necessary for security or abuse investigations, it is required by law, or the data is aggregated and anonymized.</li>
    <li><strong>Retention:</strong> Google OAuth tokens are kept while the connection is active. When you disconnect, we revoke the token at Google and delete or deactivate the stored connection. Workspace content and logs are kept until you delete them, close your account, or as needed for legal, security and backup purposes. Backup copies expire on our normal backup cycle.</li>
  </ul>
</section>

<section id="limited-use">
  <h2>3. Limited Use disclosure</h2>
  <div class="callout">
    <h3>Google API Services User Data Policy — Limited Use</h3>
    <p>Lumo's use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener noreferrer" target="_blank">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
  </div>
  <p>In line with the Limited Use requirements:</p>
  <ul>
    <li>We use Google user data only to provide or improve user-facing features that are visible and relevant to you in Lumo.</li>
    <li>We do not sell Google user data, and we do not transfer it to third parties except as needed to provide or improve those features, to comply with applicable law, or as part of a merger, acquisition or sale of assets with appropriate protections.</li>
    <li>We do not use or transfer Google user data for advertising, including personalized, retargeted or interest-based advertising.</li>
    <li>We do not use or transfer Google user data for purposes that are unrelated to the features you request, or in a way that would surprise a reasonable user.</li>
    <li>We do not allow humans to read Google user data unless you give your affirmative consent, it is necessary for security purposes such as investigating abuse or a security incident, it is required by law, or the data is aggregated and anonymized.</li>
    <li>We do not use or transfer Google user data to determine creditworthiness or for lending purposes.</li>
  </ul>
</section>

<section id="cookies">
  <h2>4. Cookies and local storage</h2>
  <p>Lumo uses cookies and browser local storage that are needed to keep you signed in, protect forms against cross-site request forgery, remember workspace and display preferences, and keep the service secure. We do not use third-party advertising cookies. You can clear cookies and local storage in your browser, but signing in and some features may stop working until you sign in again.</p>
</section>

<section id="sharing">
  <h2>5. How we share information</h2>
  <p>We share personal information only as described in this policy:</p>
  <ul>
    <li>With service providers that help us run Lumo, such as cloud hosting, database, email delivery and payment processing providers, under contracts or terms that protect the information.</li>
    <li>With AI, voice, messaging and other providers that you configure in your workspace, when you or your agents send data to them to perform a requested action.</li>
    <li>When you direct us to share data through an integration tool, for example sharing a Google Drive file or sending a Telegram message.</li>
    <li>When required by law, regulation, legal process or to protect the rights, safety and security of Lumo, our users or the public.</li>
    <li>As part of a merger, acquisition, financing or sale of all or part of our business, with appropriate confidentiality protections.</li>
  </ul>
  <p>We do not sell personal information, and we do not share Google user data for advertising.</p>
</section>

<section id="retention">
  <h2>6. Retention and deletion</h2>
  <p>We keep information for as long as needed to provide Lumo, comply with legal obligations, resolve disputes and enforce agreements. You can delete workspace content inside Lumo, disconnect integrations, and ask us to delete your account. When you ask us to delete data, we remove it from active systems and let backup copies expire on our normal backup cycle, unless we must keep specific records by law. Disconnecting Google Workspace revokes the Google token and removes the stored connection.</p>
</section>

<section id="security">
  <h2>7. How we protect information</h2>
  <p>We use technical and organizational safeguards designed to protect information, including HTTPS in transit, encryption of secrets and OAuth tokens at rest with AES-256-GCM, workspace isolation, role-based access controls and redaction of sensitive values in logs. No method of transmission or storage is completely secure, so we cannot promise absolute security.</p>
</section>

<section id="your-choices">
  <h2>8. Your choices and rights</h2>
  <ul>
    <li>Access, correct or delete your account and workspace information through Lumo or by contacting us.</li>
    <li>Disconnect Google Workspace at any time in Lumo, and revoke Lumo's access from your Google Account permissions page.</li>
    <li>Manage cookies and local storage in your browser.</li>
    <li>Depending on where you live, you may have additional rights to access, correct, delete, restrict or object to processing, or to request a copy of your information. You can contact us to exercise these rights. We may need to verify your identity before acting on a request.</li>
  </ul>
</section>

<section id="third-parties">
  <h2>9. Third-party services</h2>
  <p>Lumo lets you connect third-party services such as Google Workspace, AI model providers, messaging platforms and other integrations. When you use those services, their own privacy policies and terms apply to their handling of information. This Privacy Policy covers only how Lumo handles information; it does not cover Google's or any other third party's practices. Lumo does not control and is not responsible for the privacy practices of third-party services you choose to connect.</p>
</section>

<section id="changes">
  <h2>10. Changes to this policy</h2>
  <p>We may update this Privacy Policy from time to time. If we make a material change, we will update the effective date above and, where appropriate, give notice inside Lumo or by email. Continued use of Lumo after an update means you accept the updated policy. If a change affects how we use Google user data, we will keep the Limited Use commitments described in this policy.</p>
</section>

<section id="contact">
  <h2>11. Contact us</h2>
  <div class="contact">
    <p>If you have questions about this Privacy Policy, Google user data, or your choices, contact Lumo:</p>
    <p><strong>Email:</strong> <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
    <p><strong>Service:</strong> <a href="${SITE_URL}">${SITE_URL}</a></p>
  </div>
</section>`;

const termsBody = `
<p class="eyebrow">Legal</p>
<h1>Terms of Service</h1>
<p class="effective">Effective date: ${EFFECTIVE_DATE}</p>
<p class="lede">These Terms of Service ("Terms") govern your access to and use of Lumo at <a href="${SITE_URL}">${SITE_URL}</a> and related services, including AI agents, integrations, tools, workflows and APIs. Please read them carefully.</p>

<div class="toc">
  <p>On this page</p>
  <ol>
    <li><a href="#service">The service</a></li>
    <li><a href="#accounts">Accounts and workspaces</a></li>
    <li><a href="#acceptable-use">Acceptable use</a></li>
    <li><a href="#your-content">Your content and AI output</a></li>
    <li><a href="#google-workspace">Google Workspace and third-party integrations</a></li>
    <li><a href="#fees">Plans and fees</a></li>
    <li><a href="#privacy">Privacy</a></li>
    <li><a href="#availability">Security and availability</a></li>
    <li><a href="#termination">Suspension and termination</a></li>
    <li><a href="#disclaimers">Disclaimers</a></li>
    <li><a href="#liability">Limitation of liability</a></li>
    <li><a href="#changes">Changes to these Terms</a></li>
    <li><a href="#contact">Contact</a></li>
  </ol>
</div>

<section id="service">
  <h2>1. The service</h2>
  <p>Lumo is a multi-tenant platform for building, connecting and deploying AI agents. You can configure AI providers, prompts, knowledge, tools, integrations, automations and channels, and run agents through the Lumo interface, shareable links, widgets, messaging channels or APIs. Features depend on your plan and on the providers and integrations you configure and pay for separately.</p>
  <p>By creating an account, accessing a workspace, or using Lumo, you agree to these Terms and to our <a href="/privacy">Privacy Policy</a>. If you use Lumo on behalf of an organization, you agree on behalf of that organization and confirm you have authority to bind it.</p>
</section>

<section id="accounts">
  <h2>2. Accounts and workspaces</h2>
  <ul>
    <li>You must provide accurate account information, keep your login details secure, and tell us promptly if you suspect unauthorized access.</li>
    <li>You are responsible for activity in your account and workspaces, including actions taken by agents you configure and by people you invite.</li>
    <li>You must have the right to connect any third-party account, API key, Google account or data source you add to Lumo.</li>
    <li>We may set reasonable limits on workspaces, members, storage, API usage and other resources to protect the service and keep it reliable.</li>
  </ul>
</section>

<section id="acceptable-use">
  <h2>3. Acceptable use</h2>
  <p>You may not use Lumo to:</p>
  <ul>
    <li>Violate any law, regulation, third-party right, or the terms of a connected service.</li>
    <li>Access another person's or organization's account, workspace, credentials or data without permission, or interfere with the security or operation of Lumo.</li>
    <li>Send unlawful, deceptive, harassing, abusive, hateful or harmful content, or spam.</li>
    <li>Infringe intellectual property, privacy or confidentiality rights.</li>
    <li>Distribute malware, launch attacks, scrape or probe Lumo's systems, or bypass rate limits, permissions, approvals or billing controls.</li>
    <li>Reverse engineer, resell or copy Lumo except as expressly allowed by these Terms or applicable law.</li>
    <li>Use Lumo or Google user data for advertising, surveillance, creditworthiness or any purpose that breaks Google's API Services User Data Policy or the Limited Use requirements.</li>
  </ul>
  <p>We may investigate suspected abuse and suspend access where needed to protect Lumo, our users, third parties or the public.</p>
</section>

<section id="your-content">
  <h2>4. Your content and AI output</h2>
  <ul>
    <li>You keep ownership of the content you upload or create in Lumo, including prompts, documents, conversations, spreadsheets and other workspace data. You give us a limited license to host, store, process, transmit and display that content only as needed to provide and protect the service.</li>
    <li>You are responsible for having all rights and permissions needed to use your content, including Google Sheets and Google Drive data you connect.</li>
    <li>AI output can be inaccurate, incomplete or inappropriate. You must review and verify output before relying on it, especially for legal, medical, financial, safety or other high-impact decisions. Lumo does not provide professional advice.</li>
    <li>Tools marked as requiring approval may pause until a human approves an action. You are responsible for the approval settings and permissions you configure.</li>
  </ul>
</section>

<section id="google-workspace">
  <h2>5. Google Workspace and third-party integrations</h2>
  <p>Lumo can connect to Google Sheets and Google Drive, as well as other third-party services such as AI providers, messaging platforms, voice services and automation tools.</p>
  <ul>
    <li>When you connect a Google account, you authorize Lumo to access the Google user data described in our <a href="/privacy#google-user-data">Privacy Policy</a>, including your Google email address, Google Sheets and Google Drive files you can access, only to provide the features you request.</li>
    <li>Lumo's use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener noreferrer" target="_blank">Google API Services User Data Policy</a>, including the Limited Use requirements.</li>
    <li>You can disconnect a Google account at any time in Lumo or revoke access in your Google Account permissions. Disconnecting revokes the stored token and stops future Google API calls for that connection.</li>
    <li>Third-party services are governed by their own terms and privacy policies. We do not control their availability, output, pricing or practices, and we are not responsible for third-party services or for actions an agent takes when you grant it access.</li>
    <li>You must not use the Google Workspace integration to access data you are not authorized to use, to violate Google's terms, or to share Google user data in a way that breaks the Limited Use requirements.</li>
  </ul>
</section>

<section id="fees">
  <h2>6. Plans and fees</h2>
  <p>Some Lumo features or plans may be paid. Prices, limits and billing terms are shown at purchase or in your workspace plan details. You are responsible for applicable taxes and for fees charged by third-party providers you connect, such as AI model, voice, messaging or storage providers. You can cancel a paid plan as described at purchase; cancellation does not automatically refund prepaid periods unless required by law or stated at purchase.</p>
</section>

<section id="privacy">
  <h2>7. Privacy</h2>
  <p>Our <a href="/privacy">Privacy Policy</a> explains how we collect, use, store and share personal information, including Google user data, and how you can exercise your choices. It is part of these Terms. If these Terms conflict with the Privacy Policy about our handling of Google user data, the Privacy Policy's Limited Use commitments control.</p>
</section>

<section id="availability">
  <h2>8. Security and availability</h2>
  <p>We work to keep Lumo available, secure and accurate, but we do not promise uninterrupted, error-free or completely secure operation. We may perform maintenance, update features, or change integrations and providers. You are responsible for keeping your own copies of important content and for using appropriate safeguards for sensitive or regulated data.</p>
</section>

<section id="termination">
  <h2>9. Suspension and termination</h2>
  <p>You can stop using Lumo at any time. We may suspend or terminate access if you breach these Terms, if needed to prevent harm or comply with law, or if your account or workspace is misused. Where reasonable, we will give notice. After termination, your right to use Lumo ends, and we may delete workspace content in line with our Privacy Policy. Sections that by their nature should survive termination, including ownership, disclaimers, indemnities and limitation of liability, will survive.</p>
</section>

<section id="disclaimers">
  <h2>10. Disclaimers</h2>
  <p>To the maximum extent permitted by law, Lumo is provided "as is" and "as available". We disclaim all implied warranties, including merchantability, fitness for a particular purpose and non-infringement. We do not warrant that output from AI models or third-party services is accurate, complete or suitable for your purpose.</p>
</section>

<section id="liability">
  <h2>11. Limitation of liability</h2>
  <p>To the maximum extent permitted by law, Lumo will not be liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, revenue, data, goodwill or business opportunities, arising from your use of or inability to use the service. Our total liability for any claim relating to the service will not exceed the amount you paid to Lumo for the service in the 12 months before the event giving rise to the claim, or USD 100 if you have not paid Lumo, whichever is greater. Some jurisdictions do not allow certain limits, so these limits apply only to the extent allowed by law. Nothing in these Terms limits liability that cannot be limited by law.</p>
</section>

<section id="changes">
  <h2>12. Changes to these Terms</h2>
  <p>We may update these Terms from time to time. When we do, we will update the effective date above and, for material changes, give reasonable notice inside Lumo or by email. If you continue to use Lumo after the updated Terms take effect, you accept the updated Terms. If you do not agree, you must stop using Lumo and you may close your account.</p>
</section>

<section id="contact">
  <h2>13. Contact</h2>
  <div class="contact">
    <p>Questions about these Terms? Contact Lumo:</p>
    <p><strong>Email:</strong> <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
    <p><strong>Service:</strong> <a href="${SITE_URL}">${SITE_URL}</a></p>
  </div>
</section>`;

export const legalRouter = Router();

legalRouter.get('/privacy', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('html').send(
    legalShell({
      title: 'Privacy Policy',
      description: 'Lumo Privacy Policy, including how Lumo uses Google user data and the Google API Services User Data Policy Limited Use disclosure.',
      path: '/privacy',
      body: privacyBody,
    }),
  );
});

legalRouter.get('/terms', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('html').send(
    legalShell({
      title: 'Terms of Service',
      description: 'Lumo Terms of Service for the AI agent platform at agents.creovatehq.com.',
      path: '/terms',
      body: termsBody,
    }),
  );
});

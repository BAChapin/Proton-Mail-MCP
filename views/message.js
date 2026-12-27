/* Runs inside the sandboxed view, talking to the MCP host over postMessage (MCP Apps, 2026-01-26). */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const article = document.querySelector('article');
  /** Tallest an inline email gets before "Show full email". Hosts cut off anything beyond their own limit. */
  const INLINE_HEIGHT = 420;

  let nextId = 1;
  let context = {};
  let expanded = false;
  const waiting = new Map();

  const send = (message) => parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const notify = (method, params = {}) => send({ method, params });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      send({ id, method, params });
    });

  addEventListener('message', ({ source, data }) => {
    if (source !== parent || data?.jsonrpc !== '2.0') return;
    if (!data.method) {
      const pending = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) pending?.reject(new Error(data.error.message));
      else pending?.resolve(data.result);
    } else if (data.method === 'ui/notifications/tool-result') {
      show(data.params);
    } else if (data.method === 'ui/notifications/tool-cancelled') {
      $('status').textContent = 'Cancelled.';
    } else if (data.method === 'ui/notifications/host-context-changed') {
      applyContext(data.params);
    } else if (data.id !== undefined) {
      const known = data.method === 'ping' || data.method === 'ui/resource-teardown';
      send({ id: data.id, ...(known ? { result: {} } : { error: { code: -32601, message: 'Method not found' } }) });
    }
  });

  function applyContext(changes) {
    context = { ...context, ...changes };
    const root = document.documentElement.style;
    if (context.theme) root.colorScheme = context.theme;
    for (const [name, value] of Object.entries(context.styles?.variables ?? {})) if (value) root.setProperty(name, value);
    const { top = 0, right = 0, bottom = 0, left = 0 } = context.safeAreaInsets ?? {};
    document.body.style.padding = `${top}px ${right}px ${bottom}px ${left}px`;
    layout();
  }

  function show({ isError, content, structuredContent: message, _meta }) {
    if (isError || !message) {
      $('status').textContent = content?.find(({ type }) => type === 'text')?.text ?? 'This email could not be shown.';
      return;
    }
    $('subject').textContent = message.subject || '(no subject)';
    $('from').textContent = message.from ?? 'Unknown sender';
    $('date').textContent = message.date
      ? new Date(message.date).toLocaleString(context.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: context.timeZone })
      : 'Details';
    $('recipients').textContent = [['To', message.to], ['Cc', message.cc], ['Bcc', message.bcc], ['Reply to', message.reply_to]]
      .flatMap(([label, value]) => (value ? [`${label}: ${value}`] : []))
      .join(' · ');
    $('attachments').replaceChildren(
      ...message.attachments.map(({ filename, size }) => {
        const item = document.createElement('li');
        item.textContent = `${filename ?? 'Unnamed'} (${formatSize(size)})`;
        return item;
      }),
    );
    $('attachments').hidden = !message.attachments.length;

    const mail = $('mail');
    const email = _meta?.['proton-mail/email'];
    let notice = '';
    if (email) {
      mail.className = email.plain ? '' : 'html';
      const blocked = renderHtml(mail, email.html);
      if (blocked) notice = 'Remote images are not loaded, so senders cannot tell that you opened this.';
    } else {
      mail.className = 'plain';
      mail.textContent = message.body || 'This email has no text.';
      if (message.truncated) notice = 'This email is too long to show in full here.';
    }
    $('notice').textContent = notice;
    $('notice').hidden = !notice;
    $('status').hidden = true;
    article.hidden = false;
    layout();
  }

  /** Returns how many remote images were left out. */
  function renderHtml(host, html) {
    let blocked = 0;
    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.nodeName === 'IMG' && !/^data:image\//i.test(node.getAttribute('src') ?? '')) {
        if (node.hasAttribute('src') || node.hasAttribute('srcset')) blocked++;
        for (const name of ['src', 'srcset', 'width', 'height']) node.removeAttribute(name);
      }
      // Lets people see where a link really goes before following it.
      if (node.nodeName === 'A' && node.href) node.title = node.href;
    });
    const page = DOMPurify.sanitize(html, {
      WHOLE_DOCUMENT: true,
      RETURN_DOM: true,
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'option', 'dialog', 'audio', 'video'],
    });

    // The shadow root stops the email's styles from restyling the header around it.
    const shadow = host.attachShadow({ mode: 'open' });
    const body = document.createElement('div');
    const source = page.querySelector('body');
    body.style.cssText = source.style.cssText;
    body.append(...source.childNodes);
    shadow.append(...page.querySelectorAll('head style'), body);
    const base = document.createElement('style');
    base.textContent = 'img { max-width: 100%; height: auto }';
    shadow.prepend(base);
    return blocked;
  }

  document.addEventListener('click', (event) => {
    const link = event.composedPath().find((node) => node.nodeName === 'A' || node.nodeName === 'AREA');
    if (!link) return;
    event.preventDefault();
    if (/^(https?|mailto):/i.test(link.href)) request('ui/open-link', { url: link.href }).catch(() => {});
  });

  function layout() {
    if (article.hidden) return;
    const mail = $('mail');
    fitWidth(mail);
    const clip = context.displayMode !== 'fullscreen' && !expanded;
    $('body').classList.remove('clipped');
    let height = INLINE_HEIGHT;
    const limit = context.containerDimensions?.maxHeight;
    if (limit) height = Math.min(height, Math.max(120, limit - (document.documentElement.offsetHeight - mail.offsetHeight) - 80));
    // Some slack, so that nobody has to click to reveal one last line.
    const tooTall = clip && mail.scrollHeight > height + 60;
    $('body').style.setProperty('--clip', `${height}px`);
    $('body').classList.toggle('clipped', tooTall);
    $('expand').hidden = !tooTall;
  }

  /** Many emails have a fixed width of 600px or more. Shrinks those to fit, as phone mail apps do. */
  function fitWidth(mail) {
    const body = mail.shadowRoot?.lastElementChild;
    if (!body) return;
    body.style.zoom = 1;
    const { paddingLeft, paddingRight } = getComputedStyle(mail);
    const available = mail.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    if (body.scrollWidth > available) body.style.zoom = Math.max(0.5, available / body.scrollWidth);
  }

  $('expand').addEventListener('click', async () => {
    if (context.availableDisplayModes?.includes('fullscreen')) {
      const result = await request('ui/request-display-mode', { mode: 'fullscreen' }).catch(() => undefined);
      if (result?.mode === 'fullscreen') return applyContext({ displayMode: 'fullscreen' });
    }
    expanded = true;
    layout();
  });

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  let reported = 0;
  let width = innerWidth;
  new ResizeObserver(() => {
    if (innerWidth !== width) {
      width = innerWidth;
      layout();
    }
    const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (height === reported) return;
    reported = height;
    notify('ui/notifications/size-changed', { height });
  }).observe(document.documentElement);

  request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'proton-mail-message', version: '1' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
  }).then(({ hostContext }) => {
    applyContext(hostContext ?? {});
    notify('ui/notifications/initialized');
  });
})();

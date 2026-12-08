/**
 * 变现层：AdSense 展示位 + SaaS 联盟位。
 *
 * 设计约束（都是踩过坑总结的）：
 * 1. 没配 client id 就完全不加载任何脚本，页面零负担、零空位。
 * 2. 大陆访客不加载 AdSense —— Google 广告脚本在大陆加载不出来，
 *    只会卡到超时，把首屏拖慢（见 /cdn-cgi/trace 的 loc 字段）。
 * 3. 广告位先 hidden，脚本加载成功才显示；广告没填充（unfilled）再收起来，
 *    避免出现一块空白。
 * 4. 联盟链接一律 rel="sponsored nofollow noopener"，并在附近给披露文案。
 */
import { AFFILIATES, buildHref, pickText } from './affiliates';
import { onLangChange } from './i18n';

const CONFIG = {
  /** AdSense 发布商 ID：ca-pub-xxxxxxxxxxxxxxxx；留空 = 不加载广告 */
  adsenseClient: '',
  /** 广告单元 id，在 AdSense 后台「广告 > 按广告单元」里创建后填进来 */
  adSlots: {
    result: '',
    footer: '',
  } as Record<string, string>,
  /** 大陆访客跳过广告（脚本被墙，只会拖慢首屏） */
  skipMainland: true,
};

const params = new URLSearchParams(location.search);

function track(name: string, props: Record<string, string>) {
  const w = window as unknown as {
    plausible?: (n: string, o?: { props: Record<string, string> }) => void;
    umami?: { track?: (n: string, p?: Record<string, string>) => void };
  };
  try {
    if (typeof w.plausible === 'function') w.plausible(name, { props });
    else if (typeof w.umami?.track === 'function') w.umami.track(name, props);
  } catch {
    /* 统计脚本没装就算了 */
  }
}

/* ---------------- 联盟位 ---------------- */

function renderAffiliates() {
  const section = document.getElementById('affiliateSection');
  const list = document.getElementById('affiliateList');
  if (!section || !list) return;

  const items = AFFILIATES.filter((s) => s.enabled && s.url);
  if (!items.length) {
    section.hidden = true;
    return;
  }

  list.replaceChildren();
  for (const slot of items) {
    const a = document.createElement('a');
    a.className = 'aff-card';
    a.href = buildHref(slot, 'foot');
    a.rel = 'sponsored nofollow noopener';
    a.target = '_blank';
    a.dataset.affiliate = slot.id;

    const title = document.createElement('strong');
    title.textContent = pickText(slot.title);
    const desc = document.createElement('span');
    desc.textContent = pickText(slot.desc);
    const cta = document.createElement('em');
    cta.textContent = pickText(slot.cta);
    a.append(title, desc, cta);

    a.addEventListener('click', () => track('affiliate_click', { slot: slot.id, placement: 'foot' }));
    list.append(a);
  }
  section.hidden = false;
}

/* ---------------- AdSense ---------------- */

async function detectCountry(): Promise<string> {
  const cached = sessionStorage.getItem('cf-loc');
  if (cached !== null) return cached;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1500);
    const res = await fetch('/cdn-cgi/trace', { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(timer);
    const text = await res.text();
    const loc = /(?:^|\n)loc=([A-Z]{2})/.exec(text)?.[1] ?? '';
    if (loc) sessionStorage.setItem('cf-loc', loc);
    return loc;
  } catch {
    return ''; // 不是 Cloudflare 环境 / 超时：按非大陆处理
  }
}

function loadAdsense(client: string): Promise<boolean> {
  const w = window as unknown as { adsbygoogle?: { loaded?: boolean } };
  if (w.adsbygoogle?.loaded) return Promise.resolve(true);
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(client)}`;
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.head.append(s);
    // 被墙/被拦截时 onerror 有时不触发，兜个底
    setTimeout(() => resolve(false), 6000);
  });
}

function mountSlot(host: HTMLElement, client: string, slotId: string) {
  const ins = document.createElement('ins');
  ins.className = 'adsbygoogle';
  ins.style.display = 'block';
  ins.dataset.adClient = client;
  ins.dataset.adSlot = slotId;
  ins.dataset.adFormat = 'auto';
  ins.dataset.fullWidthResponsive = 'true';
  host.append(ins);
  host.hidden = false;

  const w = window as unknown as { adsbygoogle?: unknown[] };
  try {
    (w.adsbygoogle = w.adsbygoogle || []).push({});
  } catch {
    host.hidden = true;
    return;
  }

  // 没填充就把整块收掉，别留一块空白
  setTimeout(() => {
    if (ins.getAttribute('data-ad-status') === 'unfilled') host.hidden = true;
  }, 2500);
}

function mountDemo() {
  for (const id of ['adResult', 'adFooter']) {
    const host = document.getElementById(id);
    if (!host) continue;
    host.hidden = false;
    host.textContent = `AdSense 广告位 · ${id === 'adResult' ? 'result' : 'footer'}`;
    host.classList.add('is-demo');
  }
}

export async function initMonetize() {
  // ?aff=demo：塞两条假数据，用来在没拿到联盟链接前检查版式
  if (params.get('aff') === 'demo' && !AFFILIATES.length) {
    AFFILIATES.push(
      {
        id: 'demo-a',
        url: 'https://example.com/pricing?ref=demo',
        title: { zh: '示例联盟位 A', en: 'Demo affiliate A' },
        desc: {
          zh: '这里是推荐理由，一两句话说清对用户的好处。',
          en: 'One or two lines explaining why this is useful to the reader.',
        },
        cta: { zh: '看看详情', en: 'See details' },
        enabled: true,
      },
      {
        id: 'demo-b',
        url: 'https://example.com/pricing?ref=demo2',
        title: { zh: '示例联盟位 B', en: 'Demo affiliate B' },
        desc: { zh: '第二条用来检查两列布局。', en: 'Second card, checks the two-column layout.' },
        cta: { zh: '查看价格', en: 'See pricing' },
        enabled: true,
      },
    );
  }

  renderAffiliates();
  onLangChange(renderAffiliates);

  if (params.get('noads') === '1') return;

  const demo = params.get('ads') === 'demo';
  const client = CONFIG.adsenseClient || (demo ? 'ca-pub-0000000000000000' : '');
  if (!client) return;

  if (demo) {
    mountDemo();
    return;
  }

  if (CONFIG.skipMainland) {
    const loc = await detectCountry();
    if (loc === 'CN') return;
  }

  const ok = await loadAdsense(client);
  if (!ok) return;

  for (const [key, el] of Object.entries({
    result: document.getElementById('adResult'),
    footer: document.getElementById('adFooter'),
  })) {
    const slotId = CONFIG.adSlots[key];
    if (el && slotId) mountSlot(el, client, slotId);
  }
}

/**
 * SaaS 联盟位配置。
 *
 * 上线只要两步：把联盟给的原链接填进 url，enabled 改成 true。
 * 点击时会自动追加 subid=<placement>-<id>，方便在联盟后台对账。
 * 没填的条目不会渲染，页面不会有任何空位。
 */
import { getLang } from './i18n';

type LocaleText = { zh: string; en: string };

export interface AffiliateSlot {
  id: string;
  url: string;
  title: LocaleText;
  desc: LocaleText;
  cta: LocaleText;
  /** 备注佣金规则，方便以后判断值不值得继续推 */
  note?: string;
  enabled: boolean;
}

export const AFFILIATES: AffiliateSlot[] = [
  // 示例：填好链接把 enabled 改成 true 就生效
  // {
  //   id: 'pcloud',
  //   url: 'https://partner.pcloud.com/r/12345',
  //   title: { zh: 'pCloud 终身云存储', en: 'pCloud lifetime storage' },
  //   desc: {
  //     zh: '实况照片很占空间，1TB 终身套餐一次买断，不用月付。',
  //     en: 'Live Photos eat storage. 1TB lifetime, one payment, no monthly fee.',
  //   },
  //   cta: { zh: '看看套餐', en: 'See plans' },
  //   note: '20% 首单',
  //   enabled: false,
  // },
];

export const pickText = (v: LocaleText) => v[getLang()] ?? v.en;

export function buildHref(slot: AffiliateSlot, placement: string) {
  try {
    const u = new URL(slot.url);
    u.searchParams.set('subid', `${placement}-${slot.id}`);
    return u.toString();
  } catch {
    return slot.url;
  }
}

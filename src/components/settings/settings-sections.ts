import {
  Coins,
  FileSpreadsheet,
  FileText,
  Inbox,
  KeyRound,
  LayoutGrid,
  MessageCircle,
  PhoneCall,
  Palette,
  PlugZap,
  ShoppingBag,
  Shield,
  Store,
  Tags,
  User,
  UsersRound,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { BrandCategory } from '@/lib/auth/brand-category';
import { isEcommerceBrand, isLeadGenBrand } from '@/lib/auth/brand-category';
import {
  DEFAULT_ECOMMERCE_PLATFORM,
  type EcommercePlatform,
} from '@/lib/ecommerce/platform';

/**
 * Settings information architecture for the redesigned page.
 *
 * The flat tab strip became a grouped left rail with a new Overview
 * landing. The URL query param stays `?tab=` (deep-linkable, and it
 * keeps the existing links in sidebar.tsx / header.tsx working) — we
 * just map the old values onto the new sections.
 */
export const SETTINGS_SECTIONS = [
  'overview',
  'profile',
  'security',
  'appearance',
  'whatsapp',
  'instagram',
  'website_widget',
  'shopify',
  'woocommerce',
  'google_sheets',
  'cadences',
  'templates',
  'quick-replies',
  'fields',
  'inbox',
  'deals',
  'members',
  'api',
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const DEFAULT_SECTION: SettingsSection = 'overview';

/** Rail grouping. `adminOnly` items are hidden for non-admins. */
export interface SectionMeta {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
  group: 'top' | 'account' | 'workspace';
}

export const SECTION_META: Record<SettingsSection, SectionMeta> = {
  overview: { id: 'overview', label: 'Overview', icon: LayoutGrid, group: 'top' },
  profile: { id: 'profile', label: 'Your profile', icon: User, group: 'account' },
  security: { id: 'security', label: 'Login & security', icon: Shield, group: 'account' },
  appearance: { id: 'appearance', label: 'Appearance', icon: Palette, group: 'account' },
  whatsapp: { id: 'whatsapp', label: 'WhatsApp number', icon: PlugZap, group: 'workspace' },
  instagram: { id: 'instagram', label: 'Instagram', icon: MessageCircle, group: 'workspace' },
  website_widget: {
    id: 'website_widget',
    label: 'Website widget',
    icon: MessageCircle,
    group: 'workspace',
  },
  shopify: { id: 'shopify', label: 'Shopify', icon: ShoppingBag, group: 'workspace' },
  woocommerce: { id: 'woocommerce', label: 'WooCommerce', icon: Store, group: 'workspace' },
  google_sheets: {
    id: 'google_sheets',
    label: 'Google Sheets',
    icon: FileSpreadsheet,
    group: 'workspace',
  },
  cadences: {
    id: 'cadences',
    label: 'Lead cadences',
    icon: PhoneCall,
    group: 'workspace',
  },
  templates: { id: 'templates', label: 'Templates', icon: FileText, group: 'workspace' },
  'quick-replies': { id: 'quick-replies', label: 'Quick replies', icon: Zap, group: 'workspace' },
  fields: { id: 'fields', label: 'Fields & tags', icon: Tags, group: 'workspace' },
  inbox: { id: 'inbox', label: 'Inbox', icon: Inbox, group: 'workspace' },
  deals: { id: 'deals', label: 'Deals & currency', icon: Coins, group: 'workspace' },
  members: { id: 'members', label: 'Team members', icon: UsersRound, group: 'workspace' },
  api: { id: 'api', label: 'API keys', icon: KeyRound, group: 'workspace' },
};

export const RAIL_GROUPS: { label: string | null; group: SectionMeta['group'] }[] = [
  { label: null, group: 'top' },
  { label: 'Account', group: 'account' },
  { label: 'Workspace', group: 'workspace' },
];

function isSection(value: string | null): value is SettingsSection {
  return !!value && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * Resolve a raw `?tab=` value to a section. Legacy tabs from the old
 * flat layout collapse onto their new home (Tags + Custom fields → the
 * merged "Fields & tags" section). Anything unknown falls back to the
 * Overview landing.
 */
export function resolveSection(raw: string | null): SettingsSection {
  if (raw === 'tags' || raw === 'custom-fields') return 'fields';
  if (isSection(raw)) return raw;
  return DEFAULT_SECTION;
}

/** Super-admin feature gates that hide whole settings sections. */
export interface SettingsFeatureFlags {
  aiAgentsEnabled: boolean;
  instagramEnabled: boolean;
}

/** Workspace sections visible for the active brand category. */
export function isSettingsSectionVisible(
  section: SettingsSection,
  category: BrandCategory,
  ecommercePlatform: EcommercePlatform | null = DEFAULT_ECOMMERCE_PLATFORM,
  flags?: SettingsFeatureFlags,
): boolean {
  if (section === 'instagram') return flags?.instagramEnabled === true;
  if (section === 'website_widget') return flags?.aiAgentsEnabled === true;
  if (section === 'deals' || section === 'google_sheets' || section === 'cadences') {
    return isLeadGenBrand(category);
  }
  if (section === 'shopify') {
    return isEcommerceBrand(category) && (ecommercePlatform ?? DEFAULT_ECOMMERCE_PLATFORM) === 'shopify';
  }
  if (section === 'woocommerce') {
    return isEcommerceBrand(category) && ecommercePlatform === 'woocommerce';
  }
  return true;
}

export function filterSettingsSections(
  sections: readonly SettingsSection[],
  category: BrandCategory,
  ecommercePlatform: EcommercePlatform | null = DEFAULT_ECOMMERCE_PLATFORM,
  flags?: SettingsFeatureFlags,
): SettingsSection[] {
  return sections.filter((s) => isSettingsSectionVisible(s, category, ecommercePlatform, flags));
}

import type { Catalog } from './types'

/**
 * Catalog domain: the workspace sidebar's shell copy (SPEC-NEXT §5,
 * showcase `#sidebar/main`). Only the labels the rebuilt panel introduces live
 * here; everything reusable (`sidebar.*`, `chrome.drawer.*`, `chrome.age.*`,
 * `common.*`) is referenced at the render site instead of duplicated.
 *
 * Four locales are complete in this file; `{placeholders}` are preserved
 * verbatim. The i18n gate (scripts/test-i18n.ts) enforces both.
 */
export const shell: Catalog = {
  en: {
    'sidebar.chatsSection': 'Chats',
    'sidebar.chatAs': 'Chat as',
    'sidebar.toolsSection': 'Tools',
    'sidebar.collapseSidebar': 'Collapse sidebar',
  },
  ar: {
    'sidebar.chatsSection': 'المحادثات',
    'sidebar.chatAs': 'الدردشة باسم',
    'sidebar.toolsSection': 'الأدوات',
    'sidebar.collapseSidebar': 'طيّ الشريط الجانبي',
  },
  zh: {
    'sidebar.chatsSection': '对话',
    'sidebar.chatAs': '对话身份',
    'sidebar.toolsSection': '工具',
    'sidebar.collapseSidebar': '收起侧边栏',
  },
  fr: {
    'sidebar.chatsSection': 'Discussions',
    'sidebar.chatAs': 'Discuter en tant que',
    'sidebar.toolsSection': 'Outils',
    'sidebar.collapseSidebar': 'Réduire la barre latérale',
  },
}

import type { Catalog } from './types'

/**
 * Catalog domain: device themes (gallery, saved library and agent drafts).
 *
 * Covers the sidebar entry, the Themes screen (Published / Saved / Drafts
 * filters, cards, actions, empty states) and the live AI draft bar mounted by
 * ScreenShell. Four locales are complete; `{placeholders}` are preserved.
 */
export const themes: Catalog = {
  en: {
    'sidebar.themes': 'Themes',

    'themes.title': 'Themes',
    'themes.filter.published': 'Published',
    'themes.filter.saved': 'Saved',
    'themes.filter.drafts': 'Drafts',
    'themes.appearance.dark': 'Dark',
    'themes.appearance.light': 'Light',

    'themes.action.apply': 'Apply',
    'themes.action.active': 'Active',
    'themes.action.resume': 'Resume',
    'themes.action.delete': 'Delete',

    'themes.builtin': 'Built-in',
    'themes.byAuthor': 'by {author}',
    'themes.cardActiveA11y': '{name} theme, active',
    'themes.cardApplyA11y': 'Apply {name} theme',
    'themes.resumeA11y': 'Resume editing {name}',
    'themes.deleteA11y': 'Delete {name} theme',
    'themes.colorPreviewA11y': 'Color preview for {name}',

    'themes.saved.empty.title': 'No saved themes yet',
    'themes.saved.empty.body': 'Save a draft or ask Mochi to create a theme. Themes you save appear here.',
    'themes.drafts.empty.title': 'No theme drafts',
    'themes.drafts.empty.body':
      'Drafts you save or that the agent leaves unfinished appear here so you can resume them.',

    'themes.delete.title': 'Delete theme?',
    'themes.delete.body': '“{name}” will be permanently removed from your theme library.',

    'themes.draft.barA11y': 'AI theme draft',
    'themes.draft.label': 'AI theme draft: {name}',
    'themes.draft.live': 'Live',
    'themes.draft.revision': 'Rev {rev}',
    'themes.draft.undo': 'Undo',
    'themes.draft.save': 'Save',
    'themes.draft.draft': 'Draft',
    'themes.draft.publish': 'Publish',
    'themes.draft.cancel': 'Cancel',
    'themes.draft.undoA11y': 'Undo last theme change',
    'themes.draft.saveA11y': 'Save theme and make it active',
    'themes.draft.draftA11y': 'Save theme as a draft',
    'themes.draft.publishA11y': 'Publish theme to the gallery',
    'themes.draft.cancelA11y': 'Discard draft and restore previous theme',
  },
  ar: {
    'sidebar.themes': 'السمات',

    'themes.title': 'السمات',
    'themes.filter.published': 'المنشورة',
    'themes.filter.saved': 'المحفوظة',
    'themes.filter.drafts': 'المسودات',
    'themes.appearance.dark': 'داكن',
    'themes.appearance.light': 'فاتح',

    'themes.action.apply': 'تطبيق',
    'themes.action.active': 'نشطة',
    'themes.action.resume': 'متابعة',
    'themes.action.delete': 'حذف',

    'themes.builtin': 'مدمج',
    'themes.byAuthor': 'بواسطة {author}',
    'themes.cardActiveA11y': 'سمة {name}، نشطة',
    'themes.cardApplyA11y': 'تطبيق سمة {name}',
    'themes.resumeA11y': 'متابعة تحرير {name}',
    'themes.deleteA11y': 'حذف سمة {name}',
    'themes.colorPreviewA11y': 'معاينة ألوان {name}',

    'themes.saved.empty.title': 'لا توجد سمات محفوظة بعد',
    'themes.saved.empty.body':
      'احفظ مسودة أو اطلب من Mochi إنشاء سمة. ستظهر السمات التي تحفظها هنا.',
    'themes.drafts.empty.title': 'لا توجد مسودات سمات',
    'themes.drafts.empty.body':
      'المسودات التي تحفظها أو التي يتركها الوكيل غير مكتملة تظهر هنا لتتمكن من متابعتها.',

    'themes.delete.title': 'حذف السمة؟',
    'themes.delete.body': 'ستُحذف «{name}» نهائيًا من مكتبة السمات.',

    'themes.draft.barA11y': 'مسودة سمة بالذكاء الاصطناعي',
    'themes.draft.label': 'مسودة سمة بالذكاء الاصطناعي: {name}',
    'themes.draft.live': 'مباشر',
    'themes.draft.revision': 'المراجعة {rev}',
    'themes.draft.undo': 'تراجع',
    'themes.draft.save': 'حفظ',
    'themes.draft.draft': 'مسودة',
    'themes.draft.publish': 'نشر',
    'themes.draft.cancel': 'إلغاء',
    'themes.draft.undoA11y': 'التراجع عن آخر تغيير في السمة',
    'themes.draft.saveA11y': 'حفظ السمة وتفعيلها',
    'themes.draft.draftA11y': 'حفظ السمة كمسودة',
    'themes.draft.publishA11y': 'نشر السمة في المعرض',
    'themes.draft.cancelA11y': 'تجاهل المسودة واستعادة السمة السابقة',
  },
  zh: {
    'sidebar.themes': '主题',

    'themes.title': '主题',
    'themes.filter.published': '已发布',
    'themes.filter.saved': '已保存',
    'themes.filter.drafts': '草稿',
    'themes.appearance.dark': '深色',
    'themes.appearance.light': '浅色',

    'themes.action.apply': '应用',
    'themes.action.active': '已启用',
    'themes.action.resume': '继续',
    'themes.action.delete': '删除',

    'themes.builtin': '内置',
    'themes.byAuthor': '作者：{author}',
    'themes.cardActiveA11y': '{name} 主题，已启用',
    'themes.cardApplyA11y': '应用 {name} 主题',
    'themes.resumeA11y': '继续编辑 {name}',
    'themes.deleteA11y': '删除 {name} 主题',
    'themes.colorPreviewA11y': '{name} 的颜色预览',

    'themes.saved.empty.title': '还没有已保存的主题',
    'themes.saved.empty.body': '保存草稿或让 Mochi 创建主题。你保存的主题会显示在这里。',
    'themes.drafts.empty.title': '没有主题草稿',
    'themes.drafts.empty.body': '你保存的草稿或智能体未完成的主题会显示在这里，方便继续编辑。',

    'themes.delete.title': '删除主题？',
    'themes.delete.body': '“{name}”将从你的主题库中永久移除。',

    'themes.draft.barA11y': 'AI 主题草稿',
    'themes.draft.label': 'AI 主题草稿：{name}',
    'themes.draft.live': '实时',
    'themes.draft.revision': '版本 {rev}',
    'themes.draft.undo': '撤销',
    'themes.draft.save': '保存',
    'themes.draft.draft': '存草稿',
    'themes.draft.publish': '发布',
    'themes.draft.cancel': '取消',
    'themes.draft.undoA11y': '撤销上一步主题更改',
    'themes.draft.saveA11y': '保存主题并设为当前主题',
    'themes.draft.draftA11y': '将主题保存为草稿',
    'themes.draft.publishA11y': '将主题发布到图库',
    'themes.draft.cancelA11y': '放弃草稿并恢复上一个主题',
  },
  fr: {
    'sidebar.themes': 'Thèmes',

    'themes.title': 'Thèmes',
    'themes.filter.published': 'Publiés',
    'themes.filter.saved': 'Enregistrés',
    'themes.filter.drafts': 'Brouillons',
    'themes.appearance.dark': 'Sombre',
    'themes.appearance.light': 'Clair',

    'themes.action.apply': 'Appliquer',
    'themes.action.active': 'Actif',
    'themes.action.resume': 'Reprendre',
    'themes.action.delete': 'Supprimer',

    'themes.builtin': 'Intégré',
    'themes.byAuthor': 'par {author}',
    'themes.cardActiveA11y': 'Thème {name}, actif',
    'themes.cardApplyA11y': 'Appliquer le thème {name}',
    'themes.resumeA11y': 'Reprendre la modification de {name}',
    'themes.deleteA11y': 'Supprimer le thème {name}',
    'themes.colorPreviewA11y': 'Aperçu des couleurs de {name}',

    'themes.saved.empty.title': 'Aucun thème enregistré',
    'themes.saved.empty.body':
      'Enregistrez un brouillon ou demandez à Mochi de créer un thème. Vos thèmes enregistrés apparaissent ici.',
    'themes.drafts.empty.title': 'Aucun brouillon de thème',
    'themes.drafts.empty.body':
      'Les brouillons que vous enregistrez ou que l’agent laisse inachevés apparaissent ici pour que vous puissiez les reprendre.',

    'themes.delete.title': 'Supprimer le thème ?',
    'themes.delete.body': '« {name} » sera définitivement retiré de votre bibliothèque de thèmes.',

    'themes.draft.barA11y': 'Brouillon de thème IA',
    'themes.draft.label': 'Brouillon de thème IA : {name}',
    'themes.draft.live': 'En direct',
    'themes.draft.revision': 'Rév. {rev}',
    'themes.draft.undo': 'Défaire',
    'themes.draft.save': 'Enregistrer',
    'themes.draft.draft': 'Brouillon',
    'themes.draft.publish': 'Publier',
    'themes.draft.cancel': 'Annuler',
    'themes.draft.undoA11y': 'Défaire la dernière modification du thème',
    'themes.draft.saveA11y': 'Enregistrer le thème et l’activer',
    'themes.draft.draftA11y': 'Enregistrer le thème comme brouillon',
    'themes.draft.publishA11y': 'Publier le thème dans la galerie',
    'themes.draft.cancelA11y': 'Abandonner le brouillon et restaurer le thème précédent',
  },
}

import type { Catalog } from './types'

/**
 * Catalog domain: fleet (showcase #fleet/list — /(tabs)/fleet).
 *
 * Only the copy that changed with the redesign lives here; the screen keeps
 * reusing the legacy `fleet.*` keys (translated in all four locales) for the
 * title, empty state, error/offline banners, create RPC errors and a11y
 * labels. Keys in this file override nothing — no legacy key is duplicated.
 */
export const fleet: Catalog = {
  en: {
    // Bots section row.
    'fleet.section.bots': 'Bots',
    'fleet.newBot': 'New bot',

    // Runtime queue strip (real moch.fleet.status data).
    'fleet.runtime.slots': '{active} / {slots} active queue slots',
    'fleet.runtime.waiting': '{n} waiting',

    // Bot card status + actions.
    'fleet.frozen': 'Frozen',
    'fleet.chat.cta': 'Chat',
    'fleet.freeze.cta': 'Freeze',
    'fleet.unfreeze.cta': 'Unfreeze',

    // Create-bot card (BUG-139 checklist preserved).
    'fleet.create.title': 'Create new bot',
    'fleet.create.new': '+ New Bot',
    'fleet.create.copyUser': 'Copy USER.md memory',
    'fleet.create.copyMemory': 'Share workspace memory files',
    'fleet.create.skill': 'Attach launch skill',
    'fleet.create.submit': 'Create',

    // Starter job seeds (zero-typing path, §2.7).
    'fleet.starter.research': 'Research',
    'fleet.starter.research.job':
      'Research assistant: read my saved sources daily and brief me on what changed.',
    'fleet.starter.deals': 'Deals',
    'fleet.starter.deals.job':
      'Deal watcher: track product pages I name and notify me on price drops.',
    'fleet.starter.code': 'Code (PC)',
    'fleet.starter.code.job':
      'Code helper bound to my linked PC: work in my repos on request.',
    'fleet.starter.journal': 'Private journal',
    'fleet.starter.journal.job':
      'Private journal/finance watcher over my own local files only — never sends anything anywhere.',

    // Starter squads (#15 Midnight Hecklers, #13 Accountability Wolfpack).
    'fleet.squads.section': 'Starter squads',
    'fleet.squads.create': 'Create squad',
    'fleet.squads.addMissing': 'Add missing ({n})',
    'fleet.squads.ready': 'Added',
    'fleet.squads.created': 'Created {created} bots in {squad}.',
    'fleet.squads.createdWithSkipped': 'Created {created}, skipped {skipped} already added.',
    'fleet.squads.partial': 'Created {created}, failed {failed}: {why}',
    'fleet.squads.seedWarn': 'Some checklist files were skipped for: {names}.',
    'fleet.squads.allFailed': 'Could not create {squad}: {why}',
    'fleet.squads.hecklers.title': 'The Midnight Hecklers',
    'fleet.squads.hecklers.subtitle':
      'A two-bot comedy duo and rubber-duck salon with a strict 2-sentence banter cap.',
    'fleet.squads.hecklers.futurist.desc':
      'Hype Futurist: optimistic 2030s rubber-duck partner (2-sentence cap).',
    'fleet.squads.hecklers.sysadmin.desc':
      'Grumpy 90s Sysadmin: skeptical Unix veteran who favors boring reliability (2-sentence cap).',
    'fleet.squads.wolfpack.title': 'Accountability Wolfpack',
    'fleet.squads.wolfpack.subtitle':
      'Good cop, bad cop, and coach: encouragement, playful pushback, and your next step.',
    'fleet.squads.wolfpack.cheerleader.desc':
      'Cheerleader: celebrates small wins and keeps momentum steady.',
    'fleet.squads.wolfpack.roastbot.desc':
      'Roast-Bot: playful tough-love challenger capped at 2 sentences.',
    'fleet.squads.wolfpack.tactician.desc':
      'Tactician: turns goals into one concrete next 15-minute step.',

    // Wolfpack earned freeze shield.
    'fleet.wolfpack.title': 'Roast-Bot Freeze Shield',
    'fleet.wolfpack.progress': '{done} / {target} task check-ins',
    'fleet.wolfpack.ready': 'Shield ready',
    'fleet.wolfpack.active': 'Shield active ({h}h left)',
    'fleet.wolfpack.expired':
      'Previous shield ended. Check in {target} tasks to earn another.',
    'fleet.wolfpack.hint':
      'Check in {target} completed tasks to unlock a 24-hour freeze shield for @roastbot.',
    'fleet.wolfpack.checkin': 'Check in task',
    'fleet.wolfpack.activate': 'Activate shield',
    'fleet.wolfpack.missingBot':
      'Add the Accountability Wolfpack squad first to shield @roastbot.',
    'fleet.wolfpack.activated': 'Freeze shield activated for @roastbot (24h).',
    'fleet.wolfpack.failed': 'Could not activate freeze shield: {why}',
    'fleet.wolfpack.needsUnfreeze':
      'The 24h shield ended, but @roastbot is still frozen. Unfreeze to bring the bot back.',
    'fleet.wolfpack.needsUnfreezeTag': 'Shield ended — unfreeze @roastbot',
    'fleet.wolfpack.unfreeze': 'Unfreeze @roastbot',
    'fleet.wolfpack.unfrozen': '@roastbot is unfrozen and back online.',
    'fleet.wolfpack.unfreezeFailed': 'Could not unfreeze @roastbot: {why}',
    'fleet.wolfpack.storageFailed': 'Wolfpack shield state was not saved: {why}',
  },
  ar: {
    'fleet.section.bots': 'البوتات',
    'fleet.newBot': 'بوت جديد',

    'fleet.runtime.slots': '{active} / {slots} خانات انتظار نشطة',
    'fleet.runtime.waiting': '{n} في الانتظار',

    'fleet.frozen': 'مجمّد',
    'fleet.chat.cta': 'محادثة',
    'fleet.freeze.cta': 'تجميد',
    'fleet.unfreeze.cta': 'إلغاء التجميد',

    'fleet.create.title': 'إنشاء بوت جديد',
    'fleet.create.new': '+ بوت جديد',
    'fleet.create.copyUser': 'نسخ ذاكرة USER.md',
    'fleet.create.copyMemory': 'مشاركة ملفات ذاكرة مساحة العمل',
    'fleet.create.skill': 'إرفاق مهارة تشغيل',
    'fleet.create.submit': 'إنشاء',

    'fleet.starter.research': 'بحث',
    'fleet.starter.research.job':
      'مساعد بحث: اقرأ مصادري المحفوظة يوميًا ولخّص لي ما تغيّر.',
    'fleet.starter.deals': 'عروض',
    'fleet.starter.deals.job':
      'مراقب عروض: تابع صفحات المنتجات التي أحددها وأبلغني بانخفاض الأسعار.',
    'fleet.starter.code': 'برمجة (حاسوب)',
    'fleet.starter.code.job':
      'مساعد برمجة مرتبط بحاسوبي: اعمل في مستودعاتي عند الطلب.',
    'fleet.starter.journal': 'يوميّات خاصة',
    'fleet.starter.journal.job':
      'مراقب يوميّات/مالية خاص على ملفاتي المحلية فقط — لا يرسل أي شيء إلى أي مكان.',

    'fleet.squads.section': 'فرق البداية',
    'fleet.squads.create': 'إنشاء الفريق',
    'fleet.squads.addMissing': 'إضافة الناقص ({n})',
    'fleet.squads.ready': 'مضاف',
    'fleet.squads.created': 'تم إنشاء {created} بوتات في {squad}.',
    'fleet.squads.createdWithSkipped': 'تم إنشاء {created}، وتخطي {skipped} مضافين مسبقًا.',
    'fleet.squads.partial': 'تم إنشاء {created}، وفشل {failed}: {why}',
    'fleet.squads.seedWarn': 'تم تخطي بعض ملفات القائمة لـ: {names}.',
    'fleet.squads.allFailed': 'تعذّر إنشاء {squad}: {why}',
    'fleet.squads.hecklers.title': 'ثنائي سهرة منتصف الليل',
    'fleet.squads.hecklers.subtitle':
      'ثنائي كوميدي ومجلس لمراجعة الأفكار بحد صارم من جملتين لكل رد.',
    'fleet.squads.hecklers.futurist.desc':
      'المتفائل المستقبلي: شريك مراجعة متفائل بحد جملتين.',
    'fleet.squads.hecklers.sysadmin.desc':
      'مدير النظام العتيق: خبير حذر يفضّل الموثوقية البسيطة بحد جملتين.',
    'fleet.squads.wolfpack.title': 'فريق المساءلة',
    'fleet.squads.wolfpack.subtitle':
      'مشجّع ومنتقد ومدرّب: دعم ودفع لطيف وخطوتك التالية.',
    'fleet.squads.wolfpack.cheerleader.desc':
      'المشجّع: يحتفي بالإنجازات الصغيرة ويحافظ على الزخم.',
    'fleet.squads.wolfpack.roastbot.desc':
      'روست-بوت: ناقد ودود صارم بحد جملتين.',
    'fleet.squads.wolfpack.tactician.desc':
      'التكتيكي: يحوّل الأهداف إلى خطوة عملية مدتها 15 دقيقة.',

    'fleet.wolfpack.title': 'درع تجميد @roastbot',
    'fleet.wolfpack.progress': '{done} / {target} مهام مسجّلة',
    'fleet.wolfpack.ready': 'الدرع جاهز',
    'fleet.wolfpack.active': 'الدرع نشط (متبقّي {h} س)',
    'fleet.wolfpack.expired':
      'انتهى الدرع السابق. سجّل {target} مهام للحصول على درع جديد.',
    'fleet.wolfpack.hint':
      'سجّل {target} مهام مكتملة لفتح درع تجميد لمدة 24 ساعة لـ @roastbot.',
    'fleet.wolfpack.checkin': 'تسجيل مهمة',
    'fleet.wolfpack.activate': 'تفعيل الدرع',
    'fleet.wolfpack.missingBot':
      'أضف فريق المساءلة أولًا لتتمكن من تجميد @roastbot.',
    'fleet.wolfpack.activated': 'تم تفعيل درع التجميد لـ @roastbot لمدة 24 ساعة.',
    'fleet.wolfpack.failed': 'تعذّر تفعيل درع التجميد: {why}',
    'fleet.wolfpack.needsUnfreeze':
      'انتهى درع الـ24 ساعة، لكن @roastbot لا يزال مجمّدًا. ألغِ التجميد لإعادة البوت للعمل.',
    'fleet.wolfpack.needsUnfreezeTag': 'انتهى الدرع — ألغِ تجميد @roastbot',
    'fleet.wolfpack.unfreeze': 'إلغاء تجميد @roastbot',
    'fleet.wolfpack.unfrozen': 'تم إلغاء تجميد @roastbot وعاد متصلًا.',
    'fleet.wolfpack.unfreezeFailed': 'تعذّر إلغاء تجميد @roastbot: {why}',
    'fleet.wolfpack.storageFailed': 'لم يُحفَظ حالة درع الذئاب: {why}',
  },
  zh: {
    'fleet.section.bots': '机器人',
    'fleet.newBot': '新建机器人',

    'fleet.runtime.slots': '{active} / {slots} 个活跃队列槽位',
    'fleet.runtime.waiting': '{n} 个等待中',

    'fleet.frozen': '已冻结',
    'fleet.chat.cta': '对话',
    'fleet.freeze.cta': '冻结',
    'fleet.unfreeze.cta': '解冻',

    'fleet.create.title': '创建新机器人',
    'fleet.create.new': '+ 新建机器人',
    'fleet.create.copyUser': '复制 USER.md 记忆',
    'fleet.create.copyMemory': '共享工作区记忆文件',
    'fleet.create.skill': '附加启动技能',
    'fleet.create.submit': '创建',

    'fleet.starter.research': '调研',
    'fleet.starter.research.job': '研究助理：每天阅读我保存的资料，并向我汇报变化。',
    'fleet.starter.deals': '优惠',
    'fleet.starter.deals.job': '优惠监控：跟踪我指定的商品页面，在降价时通知我。',
    'fleet.starter.code': '代码（电脑）',
    'fleet.starter.code.job': '绑定我已连接电脑的代码助手：按需在我的仓库中工作。',
    'fleet.starter.journal': '私密日记',
    'fleet.starter.journal.job':
      '仅基于我本地文件的私密日记/财务监控 — 绝不会把任何内容发送到任何地方。',

    'fleet.squads.section': '入门小队',
    'fleet.squads.create': '创建小队',
    'fleet.squads.addMissing': '补齐缺失 ({n})',
    'fleet.squads.ready': '已添加',
    'fleet.squads.created': '已在 {squad} 中创建 {created} 个机器人。',
    'fleet.squads.createdWithSkipped': '已创建 {created} 个，跳过已存在的 {skipped} 个。',
    'fleet.squads.partial': '已创建 {created} 个，失败 {failed} 个：{why}',
    'fleet.squads.seedWarn': '部分清单文件已跳过：{names}。',
    'fleet.squads.allFailed': '无法创建 {squad}：{why}',
    'fleet.squads.hecklers.title': '午夜吐槽二人组',
    'fleet.squads.hecklers.subtitle':
      '双机器人喜剧搭档与思路沙龙，严格限制每次互怼不超过两句话。',
    'fleet.squads.hecklers.futurist.desc':
      '狂热未来派：乐观的思路搭档（限两句话）。',
    'fleet.squads.hecklers.sysadmin.desc':
      '暴躁九零运维：偏好稳妥可靠的怀疑派老兵（限两句话）。',
    'fleet.squads.wolfpack.title': '自律狼群小队',
    'fleet.squads.wolfpack.subtitle':
      '红脸、白脸与教练：鼓励肯定、适度督促和明确的下一步。',
    'fleet.squads.wolfpack.cheerleader.desc':
      '啦啦队长：肯定小进步，保持节奏稳定。',
    'fleet.squads.wolfpack.roastbot.desc':
      '吐槽监督：温和犀利的督促者（限两句话）。',
    'fleet.squads.wolfpack.tactician.desc':
      '战术教练：把目标拆成一个 15 分钟的具体下一步。',

    'fleet.wolfpack.title': 'Roast-Bot 冻结护盾',
    'fleet.wolfpack.progress': '{done} / {target} 次任务打卡',
    'fleet.wolfpack.ready': '护盾已就绪',
    'fleet.wolfpack.active': '护盾生效中（剩余 {h} 小时）',
    'fleet.wolfpack.expired':
      '上一枚护盾已过期。再打卡 {target} 项任务即可重新解锁。',
    'fleet.wolfpack.hint':
      '完成并打卡 {target} 项任务，即可解锁 @roastbot 的 24 小时冻结护盾。',
    'fleet.wolfpack.checkin': '任务打卡',
    'fleet.wolfpack.activate': '启用护盾',
    'fleet.wolfpack.missingBot':
      '请先添加自律狼群小队，再为 @roastbot 启用护盾。',
    'fleet.wolfpack.activated': '已为 @roastbot 启用 24 小时冻结护盾。',
    'fleet.wolfpack.failed': '无法启用冻结护盾：{why}',
    'fleet.wolfpack.needsUnfreeze':
      '24 小时护盾已结束，但 @roastbot 仍处于冻结状态。请解冻以恢复该机器人。',
    'fleet.wolfpack.needsUnfreezeTag': '护盾已结束 — 解冻 @roastbot',
    'fleet.wolfpack.unfreeze': '解冻 @roastbot',
    'fleet.wolfpack.unfrozen': '@roastbot 已解冻并恢复在线。',
    'fleet.wolfpack.unfreezeFailed': '无法解冻 @roastbot：{why}',
    'fleet.wolfpack.storageFailed': '狼群护盾状态未能保存：{why}',
  },
  fr: {
    'fleet.section.bots': 'Bots',
    'fleet.newBot': 'Nouveau bot',

    'fleet.runtime.slots': '{active} / {slots} créneaux de file actifs',
    'fleet.runtime.waiting': '{n} en attente',

    'fleet.frozen': 'Gelé',
    'fleet.chat.cta': 'Discussion',
    'fleet.freeze.cta': 'Geler',
    'fleet.unfreeze.cta': 'Dégeler',

    'fleet.create.title': 'Créer un bot',
    'fleet.create.new': '+ Nouveau bot',
    'fleet.create.copyUser': 'Copier la mémoire USER.md',
    'fleet.create.copyMemory': 'Partager les fichiers mémoire de l’espace de travail',
    'fleet.create.skill': 'Joindre une compétence de lancement',
    'fleet.create.submit': 'Créer',

    'fleet.starter.research': 'Recherche',
    'fleet.starter.research.job':
      'Assistant de recherche : lis mes sources enregistrées chaque jour et résume-moi les changements.',
    'fleet.starter.deals': 'Bons plans',
    'fleet.starter.deals.job':
      'Veille bons plans : suis les pages produits que je nomme et préviens-moi en cas de baisse de prix.',
    'fleet.starter.code': 'Code (PC)',
    'fleet.starter.code.job':
      'Assistant code lié à mon PC connecté : travaille dans mes dépôts sur demande.',
    'fleet.starter.journal': 'Journal privé',
    'fleet.starter.journal.job':
      'Journal/veille financière privé uniquement sur mes fichiers locaux — n’envoie jamais rien nulle part.',

    'fleet.squads.section': 'Équipes de départ',
    'fleet.squads.create': 'Créer l’équipe',
    'fleet.squads.addMissing': 'Ajouter les manquants ({n})',
    'fleet.squads.ready': 'Ajoutée',
    'fleet.squads.created': '{created} bots créés dans {squad}.',
    'fleet.squads.createdWithSkipped': '{created} créés, {skipped} déjà ajoutés ignorés.',
    'fleet.squads.partial': '{created} créés, {failed} en échec : {why}',
    'fleet.squads.seedWarn': 'Certains fichiers de liste ont été ignorés pour : {names}.',
    'fleet.squads.allFailed': 'Impossible de créer {squad} : {why}',
    'fleet.squads.hecklers.title': 'Les Railleurs de Minuit',
    'fleet.squads.hecklers.subtitle':
      'Un duo comique et salon de réflexion limité strictement à 2 phrases par réplique.',
    'fleet.squads.hecklers.futurist.desc':
      'Futuriste enthousiaste : partenaire optimiste (limite de 2 phrases).',
    'fleet.squads.hecklers.sysadmin.desc':
      'Sysadmin grognon des années 90 : vétéran sceptique qui préfère la fiabilité simple (2 phrases).',
    'fleet.squads.wolfpack.title': 'Meute de discipline',
    'fleet.squads.wolfpack.subtitle':
      'Soutien, franchise et méthode : encouragement, relance ludique et prochaine étape.',
    'fleet.squads.wolfpack.cheerleader.desc':
      'Encourageur : célèbre les petits progrès et garde l’élan.',
    'fleet.squads.wolfpack.roastbot.desc':
      'Roast-Bot : provocateur bienveillant limité à 2 phrases.',
    'fleet.squads.wolfpack.tactician.desc':
      'Tacticien : transforme un objectif en une étape concrète de 15 minutes.',

    'fleet.wolfpack.title': 'Bouclier de gel Roast-Bot',
    'fleet.wolfpack.progress': '{done} / {target} tâches validées',
    'fleet.wolfpack.ready': 'Bouclier prêt',
    'fleet.wolfpack.active': 'Bouclier actif ({h} h restantes)',
    'fleet.wolfpack.expired':
      'Le bouclier précédent a expiré. Validez {target} tâches pour en gagner un autre.',
    'fleet.wolfpack.hint':
      'Validez {target} tâches terminées pour débloquer un bouclier de gel de 24 h pour @roastbot.',
    'fleet.wolfpack.checkin': 'Valider une tâche',
    'fleet.wolfpack.activate': 'Activer le bouclier',
    'fleet.wolfpack.missingBot':
      'Ajoutez d’abord la Meute de discipline pour protéger @roastbot.',
    'fleet.wolfpack.activated': 'Bouclier de gel activé pour @roastbot (24 h).',
    'fleet.wolfpack.failed': 'Impossible d’activer le bouclier : {why}',
    'fleet.wolfpack.needsUnfreeze':
      'Le bouclier de 24 h est terminé, mais @roastbot est encore gelé. Dégelez-le pour le rallumer.',
    'fleet.wolfpack.needsUnfreezeTag': 'Bouclier terminé — dégeler @roastbot',
    'fleet.wolfpack.unfreeze': 'Dégeler @roastbot',
    'fleet.wolfpack.unfrozen': '@roastbot est dégelé et de nouveau en ligne.',
    'fleet.wolfpack.unfreezeFailed': 'Impossible de dégeler @roastbot : {why}',
    'fleet.wolfpack.storageFailed': 'L’état du bouclier de la meute n’a pas été enregistré : {why}',
  },
}

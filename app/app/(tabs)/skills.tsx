import React, { useEffect, useMemo, useState } from 'react'
import { View, FlatList, StyleSheet } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller'
import Animated, { useAnimatedStyle } from 'react-native-reanimated'
import { useRouter } from 'expo-router'
import { useStore } from '@nanostores/react'
import { ScreenShell } from '../../src/components/ScreenShell'
import {
  Accordion,
  Field,
  IconTile,
  NestedCard,
  Spinner,
  Tag,
  Txt,
} from '../../src/components/ui'
import { C, useStyles } from '../../src/lib/theme'
import { useDir, useT } from '../../src/lib/strings'
import { loadCatalog, loadSkillDescriptions, commandCatalog, commandDescriptions, skillCommands, skillDescriptions } from '../../src/lib/slash'
import { loadOcCommands, ocCommandListAtom } from '../../src/lib/ocCommands'
import { thinkerAtom } from '../../src/lib/thinker'
import { isConnected as isConnectedAtom } from '../../src/lib/gateway'

/**
 * Skills + slash commands — the Hermes equivalent of ChatGPT's "Plugins".
 * Everything is fetched from the gateway's own registry (`commands.catalog`),
 * so nothing is hardcoded and new server-side commands appear automatically.
 *
 * Redesign (showcase `#skills/all`): a filter field, then two accordion groups
 * — Commands (count) and Skills (count) — with nested cards inside. A command
 * shows its mono name and description; a skill its origin tag and usage line.
 * Tapping a row still just drops the command/skill into the chat composer.
 *
 * OpenCode mode: the same screen reads the OC command registry (`/api/command`,
 * which includes skill-backed commands) via lib/ocCommands — the registry the
 * chat palette already uses — and shows a single Commands group, because
 * OpenCode does not split commands from skills over HTTP.
 */

/** Known gateway origin tokens → localized labels; anything else reads raw. */
const ORIGIN_KEYS: Record<string, string> = {
  bundled: 'skills.origin.bundled',
  user: 'skills.origin.user',
  local: 'skills.origin.local',
}

/** Origin token → its tag colour (bundled green, user accent, else gray). */
const ORIGIN_KIND: Record<string, 'green' | 'accent' | 'gray'> = {
  bundled: 'green',
  user: 'accent',
}

type GroupKey = 'commands' | 'skills'

export default function Skills() {
  const s = useStyles(makeS)
  // BUG-133: chat-pad pattern on the LIST only — the filter field stays
  // top-anchored while the results viewport ends at the keyboard's top edge.
  const kb = useReanimatedKeyboardAnimation()
  const kbPad = useAnimatedStyle(() => ({ paddingBottom: -kb.height.value }))
  // Locale subscription: the open screen re-translates on a language switch.
  const t = useT()
  const dir = useDir()
  const router = useRouter()
  const online = useStore(isConnectedAtom)
  // Thinker-aware registry: Hermes' commands.catalog vs OpenCode's
  // /api/command list (the same one the chat "/" palette uses in oc mode).
  const ocMode = useStore(thinkerAtom) === 'opencode'
  const ocCommands = useStore(ocCommandListAtom)
  const skills = useStore(skillCommands)
  const commands = useStore(commandCatalog)
  const cmdDescs = useStore(commandDescriptions)
  const skillDescs = useStore(skillDescriptions)
  const [query, setQuery] = useState('')
  // Spinner only until the FIRST catalog lands — when the chat path already
  // loaded the registry the lists render on the very first paint.
  const [loading, setLoading] = useState(() => (ocMode ? ocCommands.length === 0 : Object.keys(commandCatalog.get()).length === 0))
  // Both groups stay reachable: one open at a time keeps either a single tap
  // away (Commands opens by default, mirroring the screen's old default tab).
  const [open, setOpen] = useState<Record<GroupKey, boolean>>({ commands: true, skills: false })

  useEffect(() => {
    if (!online) {
      setLoading(false)
      return
    }
    if (ocMode) {
      // OC commands (skills included) come from the OC server, never the
      // Hermes catalog. Reuse the chat palette's cache; force only when cold.
      const cached = ocCommands.length > 0
      void loadOcCommands(cached ? {} : { force: true })
        .catch(() => {})
        .finally(() => setLoading(false))
      return
    }
    // Serve the in-memory catalog instantly; only hit the wire when empty
    // (loadCatalog({}) is a no-op once loaded — same lifetime the chat path
    // and ScreenShell already assume).
    const cached = Object.keys(commandCatalog.get()).length > 0
    loadCatalog(cached ? {} : { force: true })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [online, ocMode, ocCommands.length])

  // Skill descriptions arrive via one complete.slash query per skill (the
  // catalog carries none) — progressive: rows render immediately and the
  // descriptions fill in as batches land. Loaded when the Skills group is
  // opened (the old tab's laziness, kept now that both groups are on screen).
  useEffect(() => {
    if (open.skills && online && !ocMode) void loadSkillDescriptions().catch(() => {})
  }, [open.skills, online, ocMode])

  const skillList = useMemo(() => {
    // OpenCode has no separate skill registry over HTTP — its skills ARE
    // slash commands, shown in the Commands group below.
    if (ocMode) return []
    const q = query.trim().toLowerCase().replace(/^\//, '')
    return Object.entries(skills)
      .map(([name, meta]) => ({ name, desc: skillDescs[name.replace(/^\//, '').toLowerCase()], ...meta }))
      .filter((sk) => !q || sk.name.toLowerCase().includes(q) || sk.desc?.toLowerCase().includes(q))
      .sort((a, b) => (b.usage ?? 0) - (a.usage ?? 0))
  }, [skills, skillDescs, query, ocMode])

  const commandList = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^\//, '')
    if (ocMode) {
      return ocCommands
        .map((c) => ({ name: c.name, desc: c.description ?? '' }))
        .filter((c) => !q || c.name.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q))
    }
    return Object.entries(commands)
      .map(([name, def]) => ({ name, desc: cmdDescs[name.replace(/^\//, '').toLowerCase()] ?? def.description }))
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.desc?.toLowerCase().includes(q))
  }, [commands, cmdDescs, query, ocMode, ocCommands])

  const run = (name: string) => {
    // Skill keys already carry a leading slash — normalise so the composer
    // never ends up with "//airtable".
    const bare = name.replace(/^\/+/, '')
    // navigate (not push): reuse the mounted tabs group instead of stacking
    // a fresh copy of every tab screen on each run.
    router.navigate({ pathname: '/(tabs)/chat', params: { draft: `/${bare} ` } } as never)
  }

  /** Origin token as the mockup's tag ("bundled" / "user" / …). */
  const originLabel = (raw?: string): string => {
    const token = (raw ?? 'local').trim().toLowerCase()
    const key = ORIGIN_KEYS[token]
    return key ? t(key) : token
  }

  // Command/skill ids are mono LTR data even in Arabic — writingDirection
  // stays ltr, but the text itself must sit on the row's start edge (right
  // when the UI is mirrored), so the alignment follows the UI direction.
  const idAlign = { textAlign: dir.textAlign } as const

  const noMatches = query.trim().length > 0

  return (
    <SafeAreaView style={s.safe} edges={['bottom']}>
      <ScreenShell title={t('skills.title')} showBrand>
        {/* app-scroll's padded top block: the filter. Kept OUTSIDE the
            keyboard-padded list wrap so the field stays put (BUG-133) while
            results rise above the keys. */}
        <View style={s.top}>
          <Field
            value={query}
            onChangeText={setQuery}
            placeholder={t('skills.filter.placeholder')}
            autoCorrect={false}
            accessibilityLabel={t('skills.filter.a11y')}
            wrapStyle={s.filter}
          />
        </View>

        {loading ? (
          <View style={s.loadWrap}>
            <Spinner />
          </View>
        ) : (
          <Animated.View style={[s.kbListWrap, kbPad]}>
            {!online ? (
              <Txt size={12} color={C.amber} style={s.banner}>{t('common.offline')}</Txt>
            ) : null}
            <FlatList
              data={(ocMode ? ['commands'] : ['commands', 'skills']) as GroupKey[]}
              keyExtractor={(k) => k}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={s.listContent}
              renderItem={({ item: group }) => {
                const list = group === 'commands' ? commandList : skillList
                const total = group === 'commands'
                  ? ocMode ? ocCommands.length : Object.keys(commands).length
                  : Object.keys(skills).length
                return (
                  <Accordion
                    lead={<IconTile name={group === 'commands' ? 'square-terminal' : 'sparkles'} size="sm" />}
                    title={group === 'commands' ? t('skills.group.commands') : t('skills.group.skills')}
                    count={total}
                    open={open[group]}
                    onToggle={() => setOpen((o) => ({ ...o, [group]: !o[group] }))}
                  >
                    {list.length === 0 ? (
                      <Txt size={11.5} color={C.textFaint} center style={s.groupEmpty}>
                        {noMatches
                          ? t('skills.empty.matches')
                          : group === 'commands'
                            ? t('skills.empty.commands')
                            : t('skills.empty.skills')}
                      </Txt>
                    ) : group === 'commands' ? (
                      commandList.map((item) => (
                        <NestedCard
                          key={item.name}
                          title={
                            <Txt
                              size={13}
                              weight="600"
                              color={C.accentText}
                              mono
                              ltr
                              numberOfLines={1}
                              style={idAlign}
                            >
                              {item.name}
                            </Txt>
                          }
                          subtitle={item.desc || undefined}
                          accessibilityLabel={group === 'commands' ? t('skills.a11y.command', { name: item.name }) : t('skills.a11y.skill', { name: item.name })}
                          onPress={() => run(item.name)}
                        />
                      ))
                    ) : (
                      skillList.map((item) => (
                        <NestedCard
                          key={item.name}
                          lead={<IconTile name="sparkles" size="sm" />}
                          title={
                            <View style={[s.skillTitle, { flexDirection: dir.row }]}>
                              <Txt
                                size={13}
                                weight="600"
                                mono
                                ltr
                                numberOfLines={1}
                                style={[s.skillName, idAlign]}
                              >
                                {item.name}
                              </Txt>
                              <Tag kind={ORIGIN_KIND[(item.origin ?? 'local').trim().toLowerCase()] ?? 'gray'}>
                                {originLabel(item.origin)}
                              </Tag>
                            </View>
                          }
                          subtitle={
                            item.usage != null
                              ? `${item.desc ? `${item.desc} · ` : ''}${t('skills.used', { n: item.usage })}`
                              : item.desc
                          }
                          onPress={() => run(item.name)}
                        />
                      ))
                    )}
                  </Accordion>
                )
              }}
            />
          </Animated.View>
        )}
      </ScreenShell>
    </SafeAreaView>
  )
}

const makeS = () => StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  kbListWrap: { flex: 1 },
  top: { paddingHorizontal: 14, paddingTop: 10 },
  filter: { marginBottom: 6 },
  loadWrap: { marginTop: 28, alignItems: 'center' },
  // app-scroll padding: 10 top / 14 horizontal / 18 bottom.
  listContent: { paddingHorizontal: 14, paddingBottom: 18 },
  groupEmpty: { paddingVertical: 10 },
  skillTitle: { alignItems: 'center', gap: 6, minWidth: 0 },
  skillName: { flexShrink: 1 },
  banner: { paddingHorizontal: 14, paddingTop: 2, marginBottom: 2 },
})
